// Reads and the one write of the day-five referral update reminder (DATA_MODEL R-LSRC-11), all in the job's own
// transaction as the system actor of one tenant.
//
// A referral is an inquiry of a lead source whose kind the Owner set to 'referral' (lead_sources.kind): no vendor
// label and no sender-domain list is read. "Since the referral arrived" is the team queue's ARRIVAL, and a person's
// text or call is the team queue's human attempt, word for word (accountability/repos/teamQueue.ts): an automated
// message is never one, and a text the provider reports as failed is not an update. A person's note is a note a
// member wrote or logged (source manual or logged_activity, never imported); a lead email's system note
// (source lead_email, R-LEM-13), a call summary and an imported note are not.
//
// Indexes: lead_inquiries_source_arrival_idx (one range per referral source), the contacts primary key,
// notes / messages / calls by their contact index, lead_inquiries_contact_idx, the tasks primary key, the
// tenant_settings primary key.
import type { Tx } from '@realty/db';
import { sql } from 'kysely';
import { ANSWERED_CALL, ARRIVAL, HUMAN_CALL, HUMAN_MESSAGE, SEND_FAILED } from '../../accountability/repos/teamQueue.js';

export interface DueReferralRow {
  contact_id: string;
  /** the person's newest referral inquiry */
  inquiry_id: string;
  arrived_at: Date;
  /** the same arrival as Postgres prints it, microseconds kept: what the keyset cursor carries (a Date holds milliseconds only) */
  arrived_at_exact: string;
  owner_user_id: string;
}

/** Where a page ended: (arrival, person), the arrival as the text Postgres printed in this same transaction. */
export interface DueReferralCursor {
  arrived_at_exact: string;
  contact_id: string;
}

/** The cursor that reads on after `last`. The arrival goes back exactly as it was read, never through a Date: a Date would drop the microseconds and the next page would start with `last` again. */
export const cursorAfter = (last: DueReferralRow): DueReferralCursor => ({ arrived_at_exact: last.arrived_at_exact, contact_id: last.contact_id });

/**
 * Owned persons (an active owner) whose NEWEST referral inquiry arrived in (from, to] and who have had no human
 * update at or after that arrival: a member's note, a logged activity, a person's text, email or chat reply that was
 * not reported failed, a person's call, or the lead's own call that a person answered. A fingerprint duplicate is
 * not an inquiry here. Keyset pages by (arrival, person); the cursor's arrival is text, exact to the microsecond.
 */
export async function dueReferrals(tx: Tx, from: Date, to: Date, after: DueReferralCursor | null, limit: number): Promise<DueReferralRow[]> {
  const page = after ? sql`AND (i.arrived_at, i.contact_id) > (${after.arrived_at_exact}::timestamptz, ${after.contact_id}::uuid)` : sql``;
  const r = await sql<DueReferralRow>`
    WITH newest AS (
      -- any referral inquiry newer than the window's start is in this set, so the first row per person IS their newest
      SELECT DISTINCT ON (i.contact_id) i.tenant_id, i.contact_id, i.id, ${ARRIVAL} AS arrived_at
        FROM lead_inquiries i
        JOIN lead_sources s ON s.tenant_id = i.tenant_id AND s.id = i.lead_source_id
       WHERE i.tenant_id = app.tenant_id() AND s.kind = 'referral' AND i.outcome <> 'duplicate_ignored'
         AND ${ARRIVAL} > ${from.toISOString()}::timestamptz
       ORDER BY i.contact_id, ${ARRIVAL} DESC, i.id DESC)
    SELECT i.contact_id, i.id AS inquiry_id, i.arrived_at, i.arrived_at::text AS arrived_at_exact, c.owner_user_id
      FROM newest i
      JOIN contacts c ON c.tenant_id = i.tenant_id AND c.id = i.contact_id
      JOIN memberships o ON o.tenant_id = c.tenant_id AND o.user_id = c.owner_user_id AND o.status = 'active'
     WHERE i.arrived_at <= ${to.toISOString()}::timestamptz
       AND c.deleted_at IS NULL AND c.merged_into_contact_id IS NULL AND c.ownership_state = 'owned'
       AND NOT EXISTS (SELECT 1 FROM notes n
                        WHERE n.tenant_id = i.tenant_id AND n.contact_id = i.contact_id AND NOT n.imported
                          AND n.source IN ('manual', 'logged_activity') AND n.author_user_id IS NOT NULL
                          AND COALESCE(n.activity_at, n.created_at) >= i.arrived_at)
       AND NOT EXISTS (SELECT 1 FROM messages m
                        WHERE m.tenant_id = i.tenant_id AND m.contact_id = i.contact_id AND ${HUMAN_MESSAGE} AND NOT ${SEND_FAILED}
                          AND m.dispatched_at >= i.arrived_at)
       AND NOT EXISTS (SELECT 1 FROM calls k
                        WHERE k.tenant_id = i.tenant_id AND k.contact_id = i.contact_id AND (${HUMAN_CALL} OR ${ANSWERED_CALL})
                          AND k.started_at >= i.arrived_at)
       ${page}
     ORDER BY i.arrived_at, i.contact_id
     LIMIT ${limit}`.execute(tx);
  return r.rows;
}

/** Every referral inquiry (never a duplicate) of these persons: the inquiries a reminder task may have been opened for. */
export async function referralInquiriesOf(tx: Tx, contactIds: readonly string[]): Promise<{ contact_id: string; id: string }[]> {
  if (contactIds.length === 0) return [];
  const r = await sql<{ contact_id: string; id: string }>`
    SELECT i.contact_id, i.id
      FROM lead_inquiries i
      JOIN lead_sources s ON s.tenant_id = i.tenant_id AND s.id = i.lead_source_id
     WHERE i.tenant_id = app.tenant_id() AND i.contact_id = ANY (${[...contactIds]}::uuid[])
       AND s.kind = 'referral' AND i.outcome <> 'duplicate_ignored'`.execute(tx);
  return r.rows;
}

/** Which of these (derived) task ids exist, and whether each is still open. */
export async function reminderTasks(tx: Tx, taskIds: readonly string[]): Promise<{ id: string; open: boolean }[]> {
  if (taskIds.length === 0) return [];
  const r = await sql<{ id: string; open: boolean }>`
    SELECT id, status = 'open' AS open FROM tasks WHERE tenant_id = app.tenant_id() AND id = ANY (${[...taskIds]}::uuid[])`.execute(tx);
  return r.rows;
}

/** The team's own time zone (tenant_settings.default_timezone), the zone of its all-day tasks. */
export async function teamTimezone(tx: Tx): Promise<string> {
  const r = await sql<{ tz: string }>`SELECT default_timezone AS tz FROM tenant_settings WHERE tenant_id = app.tenant_id()`.execute(tx);
  return r.rows[0]?.tz ?? 'UTC';
}

/**
 * The reminder task, all-day on the local date of `dueAt` in `dueTz` (due_all_day with due_tz, as every all-day
 * task is stored). Its derived id is the dedupe key (tasks have no dedupe column), so a rerun inserts nothing.
 */
export async function insertReminderTask(tx: Tx, t: { id: string; assigneeUserId: string; contactId: string; title: string; notes: string; dueAt: Date; dueTz: string }): Promise<boolean> {
  const r = await sql`
    INSERT INTO tasks (tenant_id, id, assignee_user_id, contact_id, kind, title, notes, due_at, due_all_day, due_tz, status, created_by_kind)
    VALUES (app.tenant_id(), ${t.id}::uuid, ${t.assigneeUserId}::uuid, ${t.contactId}::uuid, 'follow_up', ${t.title}, ${t.notes}, ${t.dueAt.toISOString()}::timestamptz, true, ${t.dueTz}, 'open', 'system')
    ON CONFLICT (tenant_id, id) DO NOTHING`.execute(tx);
  return Number(r.numAffectedRows ?? 0n) === 1;
}

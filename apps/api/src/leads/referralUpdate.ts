// The day-five referral update reminder (DATA_MODEL R-LSRC-11; job `leads.referral_update_due`).
//
// A referral is an inquiry of a lead source whose kind the Owner set to "referral" (lead_sources.kind, a field the
// source has always had). Nothing here reads a vendor label, a sender domain or the words of the inquiry, and nothing
// here says who a referral is from or what anybody expects of it: the task says only what was checked (no note,
// message or call by a member since the referral arrived), for how many whole days, and that IF the source has a
// rule of its own for updates the agent should check it.
//
// Once an hour, per team: a person with an active owner whose NEWEST referral inquiry arrived at least five days ago
// (and no more than REFERRAL_LOOK_BACK_DAYS before that), with no human update since it arrived, gets ONE open task
// for their owner: an all-day task due on the team-local calendar day AFTER the day of the run (the team's zone is
// tenant_settings.default_timezone, stored on the task as for every all-day task; UTC when the stored zone is one
// this runtime does not know), so the owner always has at least one whole day and is never past due on a task the
// system has just made. A human update is a member's note, a logged activity, a person's text, email or chat
// reply, a person's call, or the lead's own call that a person answered (repos/referralUpdate.ts). The automated
// first response and a lead email's system note are never one, and neither is anything else (an appointment, a
// stage change): the task's words name the three kinds that were checked and claim nothing wider.
//
//   - One open task per person, not per inquiry: while any reminder task of the person's referral inquiries is open,
//     a newer inquiry opens none. Once it is done or canceled, a newer inquiry that reaches day five gets its own.
//   - One task per inquiry, ever: the task id is derived from the inquiry id (tasks have no dedupe column, so the key
//     IS the primary key), and no route deletes a task. Renaming or reassigning the task changes nothing here.
//   - A person nobody owns (a pond, an offer) gets none until they have an owner; a closed, deleted or merged
//     record gets none.
//   - The job writes the task and nothing else: no message, no draft, no notification and no feed row (the feed
//     cards a task by itself). It never contacts the client or anyone outside the team.
import { DAY_MS, type IanaZone, type Instant, ianaZone, localDateOf, localTime, plusMs, resolveLocal, zone } from '@realty/core/foundation';
import { type Tx, derivedCommandId } from '@realty/db';
import { jobPayload } from '../worker/payload.js';
import type { TxJobHandler } from '../worker/types.js';
import * as repo from './repos/referralUpdate.js';

export const REFERRAL_UPDATE_JOB = { kind: 'leads.referral_update_due' as const, queue: 'default' as const, everyMs: 60 * 60_000 };
export const REFERRAL_REMIND_AFTER_DAYS = 5;
/**
 * How far past day five a referral is still reminded: long enough for an outage, for a person who gets an owner
 * late and for a newer inquiry that waited behind an open task; short enough that the first run after a deploy
 * does not open a task for every referral the team has ever had.
 */
export const REFERRAL_LOOK_BACK_DAYS = 14;
export const REFERRAL_TASK_TITLE = 'Update this referral';
/**
 * The task's words: exactly what was checked (repos/referralUpdate.ts: a member's note, a person's message that
 * did not fail, a call) over the whole days from the inquiry's arrival to the run. "Is dated", not "was logged":
 * a logged note or call counts at the time it says it happened, so one entered after the arrival but dated before
 * it does not stop the task, and the words are still true of it. No sentence says what a referral source expects,
 * or that it has a rule at all.
 */
export function referralTaskNotes(daysSinceArrival: number): string {
  const days = daysSinceArrival === 1 ? '1 day' : `${daysSinceArrival} days`;
  return `No note, message or call by a member of your team is dated in the ${days} after this referral arrived. Automatic replies and messages that failed to send are not counted. If this source has its own rule for updates, check it. Logging here does not notify anyone outside your team. This reminder sent nothing to the client.`;
}
const PAGE = 200;
/** At most this many tasks a run; the next hour continues (the rows a run did not reach are still due). */
const PER_RUN = 200;

/** The reminder task of one referral inquiry. Never change the namespace: a rerun would open a second task. */
export function referralUpdateTaskId(inquiryId: string): string {
  return derivedCommandId('leads.referral_update', inquiryId);
}

/**
 * The stored due instant of a reminder opened at `now`: 09:00 on the local calendar day after `now` in the team's
 * zone. The task is all-day, so its deadline is the END of that day (core taskDeadline), whatever the hour here;
 * 09:00 is the hour the other system-made all-day task uses (the annual reminder of R-PAR-20).
 */
export function referralTaskDueAt(now: Instant, z: IanaZone): Instant {
  // step a day from local noon: no DST change can skip or repeat a local date that way
  const noon = resolveLocal(localDateOf(now, z), localTime('12:00'), z, 'earlier');
  return resolveLocal(localDateOf(plusMs(noon, DAY_MS), z), localTime('09:00'), z, 'earlier');
}

/**
 * One pass for the tenant of `tx` (the system actor). `read` counts the due persons looked at, each once, `opened`
 * the tasks written. `pageSize` is for tests only (the job always reads PAGE).
 */
export async function remindReferralUpdates(tx: Tx, now: Instant, pageSize = PAGE): Promise<{ read: number; opened: number }> {
  const to = new Date(now - REFERRAL_REMIND_AFTER_DAYS * DAY_MS);
  const from = new Date(now - (REFERRAL_REMIND_AFTER_DAYS + REFERRAL_LOOK_BACK_DAYS) * DAY_MS);
  // A zone written outside the API can be one Postgres accepts and this runtime does not (an abbreviation, a POSIX
  // form). The team still gets its reminders: the task is then all-day in UTC, as isa/seller/watch.ts falls back
  const stored = await repo.teamTimezone(tx);
  const known = ianaZone(stored);
  const dueTz = known === null ? 'UTC' : stored;
  const dueAt = new Date(referralTaskDueAt(now, known ?? zone('UTC')));
  let read = 0;
  let opened = 0;
  let after: repo.DueReferralCursor | null = null;
  for (;;) {
    const rows: repo.DueReferralRow[] = await repo.dueReferrals(tx, from, to, after, pageSize);
    read += rows.length;
    // every reminder task these persons could already have: one derived id per referral inquiry of theirs
    const taskIdsOf = new Map<string, string[]>();
    for (const i of await repo.referralInquiriesOf(tx, rows.map((r) => r.contact_id))) {
      const list = taskIdsOf.get(i.contact_id) ?? [];
      list.push(referralUpdateTaskId(i.id));
      taskIdsOf.set(i.contact_id, list);
    }
    const existing = new Map((await repo.reminderTasks(tx, [...taskIdsOf.values()].flat())).map((t) => [t.id, t.open]));
    for (const row of rows) {
      const id = referralUpdateTaskId(row.inquiry_id);
      if (existing.has(id)) continue; // this inquiry has had its reminder
      if ((taskIdsOf.get(row.contact_id) ?? []).some((t) => existing.get(t) === true)) continue; // the person's earlier reminder is still open
      // whole days from the arrival to this run: 5 on day five, more when the job first sees the referral later
      const notes = referralTaskNotes(Math.floor((now - row.arrived_at.getTime()) / DAY_MS));
      const made = await repo.insertReminderTask(tx, { id, assigneeUserId: row.owner_user_id, contactId: row.contact_id, title: REFERRAL_TASK_TITLE, notes, dueAt, dueTz });
      if (made) opened++;
      if (opened >= PER_RUN) return { read, opened };
    }
    if (rows.length < pageSize) return { read, opened };
    after = repo.cursorAfter(rows[rows.length - 1]!);
  }
}

/** The periodic `leads.referral_update_due` job: one per team, once an hour (worker maintenance keeps it alive). */
export function referralUpdateHandler(): TxJobHandler<Record<string, never>> {
  return {
    kind: REFERRAL_UPDATE_JOB.kind,
    queue: REFERRAL_UPDATE_JOB.queue,
    via: 'worker',
    schema: jobPayload({}),
    every: { ms: REFERRAL_UPDATE_JOB.everyMs, offsetMs: 190_000 },
    periodicPayload: {},
    async run(ctx) {
      const r = await remindReferralUpdates(ctx.tx, ctx.now);
      if (r.opened > 0) ctx.log.info('referral update reminders opened', { opened: r.opened, read: r.read });
      return undefined;
    },
  };
}

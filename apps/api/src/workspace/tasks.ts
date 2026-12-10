// Tasks (BUILD_PLAN module 14; A5 promise tasks; R-AST-5).
//
//   GET   /tasks             the caller's tasks (or every visible one: scope=visible), narrowed
//                            by status, contactId, dealId, kind and assigneeUserId (R-DAY-8)     self (RLS)
//   POST  /tasks             create (assignee: self; Owner/Admin anyone; TL their team; a
//                            promise only for oneself, R-DAY-1); `id` makes a retry the same
//                            task (R-STG-6)                                                      self (RLS)
//   GET   /tasks/:id         one task, with the evidence of an assistant-made promise          self (RLS)
//   PATCH /tasks/:id         edit / complete / cancel / reassign (never a promise, R-DAY-1;
//                            the kind is not editable)                                          self (RLS)
//
// Visibility is the tasks policy (tenant-wide, assignee, contact detail visible, or deal visible). A task
// about a contact, deal or listing the caller cannot see is refused as NOT_FOUND before the insert, so a
// foreign-key check can never reveal that the row exists (R-PERM-5). The filters of GET /tasks only narrow
// what that policy shows: `kind=promise` is what /promises lists, and `assigneeUserId` is a lead narrowing
// the team's list to one member.
//
// R-DAY-1: a promise is what a person told someone themselves. One typed in here is recorded for the
// caller only: `kind: 'promise'` with another assignee is 422 PROMISE_FOR_SELF_ONLY for every role, before
// the assignment check. An assistant-made promise does not come through this route (the call pipeline and
// the voice handback insert their own rows, with the evidence). An edit keeps that true: PATCH refuses any
// change of a promise's assignee with the same code, whoever asks and whoever recorded it, and its body has
// no `kind`, so no other task can be turned into a promise.
//
// A task about a person is also one line on that person's timeline (the tasks branch of the
// `contact_timeline` view, migration 0124, R-DAY-6): at created_at while open or canceled, at completed_at
// once done. Nothing here writes a second row for it.
//
// R-AST-5: an assistant-made promise whose date the assistant could not pin (`needs_review`) has no due
// date. Setting one is the agent pinning it: the same update clears needs_review, so a date the agent did
// not choose never becomes a deadline.
import type { Instant, UserActor } from '@realty/core/foundation';
import type { IdGenerator } from '@realty/core/foundation';
import type { Tx } from '@realty/db';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { EnvelopeService } from '../crypto/envelope.js';
import { AppError } from '../errors.js';
import { assertAssignable, iso, isoOrNull } from './common.js';
import { taskFeedKey } from '@realty/core/priority';
import { closeFeedKey } from './feed.js';
import { evidenceForClaims } from './repos/evidence.js';
import type { CreateTaskBody, TaskSchema, TasksQuery, UpdateTaskBody } from './schemas.js';

export type TaskView = z.infer<typeof TaskSchema>;

interface TaskRow {
  id: string;
  kind: TaskView['kind'];
  title: string;
  notes: string | null;
  due_at: Date | null;
  due_all_day: boolean;
  due_tz: string | null;
  status: TaskView['status'];
  completed_at: Date | null;
  assignee_user_id: string;
  contact_id: string | null;
  contact_name: string | null;
  deal_id: string | null;
  listing_id: string | null;
  created_by_kind: TaskView['createdByKind'];
  needs_review: boolean;
  source_action_id: string | null;
  source_claim_id: string | null;
  claim_text: string | null;
  created_at: Date;
}

const SELECT = sql`
  SELECT t.id, t.kind, t.title, t.notes, t.due_at, t.due_all_day, t.due_tz, t.status, t.completed_at, t.assignee_user_id, t.contact_id,
         c.display_name AS contact_name, t.deal_id, t.listing_id, t.created_by_kind, t.needs_review, t.source_action_id, t.source_claim_id,
         cl.text AS claim_text, t.created_at
    FROM tasks t
    LEFT JOIN contacts c ON c.tenant_id = t.tenant_id AND c.id = t.contact_id
    LEFT JOIN assistant_claims cl ON cl.tenant_id = t.tenant_id AND cl.id = t.source_claim_id`;

async function views(tx: Tx, actor: UserActor, envelope: EnvelopeService, rows: TaskRow[]): Promise<TaskView[]> {
  const claimIds = rows.map((r) => r.source_claim_id).filter((x): x is string => x !== null);
  const ev = await evidenceForClaims(tx, actor, envelope, claimIds);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    notes: r.notes,
    dueAt: isoOrNull(r.due_at),
    dueAllDay: r.due_all_day,
    dueTz: r.due_tz,
    status: r.status,
    completedAt: isoOrNull(r.completed_at),
    assigneeUserId: r.assignee_user_id,
    // the task may be visible through its assignee while its contact is not: then no name (R-PERM-4)
    contact: r.contact_id && r.contact_name ? { id: r.contact_id, name: r.contact_name } : null,
    dealId: r.deal_id,
    listingId: r.listing_id,
    createdByKind: r.created_by_kind,
    needsReview: r.needs_review && r.status === 'open',
    source: r.created_by_kind === 'assistant' || r.source_claim_id ? { actionId: r.source_action_id, claimText: r.claim_text, evidence: r.source_claim_id ? (ev.get(r.source_claim_id) ?? []) : [] } : null,
    createdAt: iso(r.created_at),
  }));
}

export async function taskById(tx: Tx, actor: UserActor, envelope: EnvelopeService, id: string): Promise<TaskView> {
  const r = await sql<TaskRow>`${SELECT} WHERE t.tenant_id = app.tenant_id() AND t.id = ${id}`.execute(tx);
  if (!r.rows[0]) throw new AppError('NOT_FOUND');
  return (await views(tx, actor, envelope, r.rows))[0]!;
}

export async function listTasks(tx: Tx, actor: UserActor, envelope: EnvelopeService, q: z.infer<typeof TasksQuery>): Promise<TaskView[]> {
  const status = q.status ?? 'open';
  const mine = (q.scope ?? (q.contactId || q.dealId ? 'visible' : 'mine')) === 'mine';
  const r = await sql<TaskRow>`${SELECT}
     WHERE t.tenant_id = app.tenant_id()
       AND (${status} = 'all' OR t.status = ${status})
       AND (NOT ${mine} OR t.assignee_user_id = ${actor.userId})
       AND (${q.contactId ?? null}::uuid IS NULL OR t.contact_id = ${q.contactId ?? null}::uuid)
       AND (${q.dealId ?? null}::uuid IS NULL OR t.deal_id = ${q.dealId ?? null}::uuid)
       AND (${q.kind ?? null}::text IS NULL OR t.kind = ${q.kind ?? null})
       AND (${q.assigneeUserId ?? null}::uuid IS NULL OR t.assignee_user_id = ${q.assigneeUserId ?? null}::uuid)
     ORDER BY (t.status = 'open') DESC, t.due_at NULLS LAST, t.created_at DESC, t.id
     LIMIT ${q.limit ?? 100}`.execute(tx);
  return views(tx, actor, envelope, r.rows);
}

/** The referenced contact (detail), deal and listing must be visible to the caller, else NOT_FOUND. */
export async function assertRefsVisible(tx: Tx, refs: { contactId?: string | null; dealId?: string | null; listingId?: string | null }): Promise<void> {
  const r = await sql<{ c: boolean; d: boolean; l: boolean }>`
    SELECT (${refs.contactId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM contacts c WHERE c.tenant_id = app.tenant_id() AND c.id = ${refs.contactId ?? null}::uuid
                 AND c.deleted_at IS NULL AND app.contact_detail_visible(c.tenant_id, c.id))) AS c,
           (${refs.dealId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM deals d WHERE d.tenant_id = app.tenant_id() AND d.id = ${refs.dealId ?? null}::uuid)) AS d,
           (${refs.listingId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM listings l WHERE l.tenant_id = app.tenant_id() AND l.id = ${refs.listingId ?? null}::uuid)) AS l`.execute(tx);
  const x = r.rows[0]!;
  if (!x.c || !x.d || !x.l) throw new AppError('NOT_FOUND');
}

export async function createTask(tx: Tx, actor: UserActor, ids: IdGenerator, b: z.infer<typeof CreateTaskBody>): Promise<string> {
  return (await createTaskOnce(tx, actor, ids, b)).id;
}

/** The task a client id already names for this caller's RLS: who made it and for whom (null: none visible). */
async function taskOrigin(tx: Tx, id: string): Promise<{ kind: string; userId: string | null; contactId: string | null } | null> {
  const r = await sql<{ created_by_kind: string; created_by_user_id: string | null; contact_id: string | null }>`
    SELECT created_by_kind, created_by_user_id, contact_id FROM tasks WHERE tenant_id = app.tenant_id() AND id = ${id}`.execute(tx);
  const x = r.rows[0];
  return x ? { kind: x.created_by_kind, userId: x.created_by_user_id, contactId: x.contact_id } : null;
}

/**
 * Creates a task, once per client-generated id (R-STG-6; the noteId replay pattern of people/notes.ts). `b.id` is
 * optional: without it the server makes the id and every call is a new task. With it:
 *   - the same id again by the same person, for the same contact, is a replay: nothing is written and the stored task
 *     is the answer (the retried body is not compared and never rewrites it);
 *   - an id that already names a task this person did not make (another member's, the system's, an import's), or
 *     their own task for another contact, is refused COMMAND_ID_REUSED, whether or not they can see that task: the id
 *     never reads and never overwrites it;
 *   - another tenant's task with the same id is another row (the key is tenant_id + id) and is never seen.
 * The insert is ON CONFLICT DO NOTHING, so two identical requests at the same moment make one row and neither fails.
 */
export async function createTaskOnce(tx: Tx, actor: UserActor, ids: IdGenerator, b: z.infer<typeof CreateTaskBody>): Promise<{ id: string; replayed: boolean }> {
  const replay = (prior: { kind: string; userId: string | null; contactId: string | null }, id: string): { id: string; replayed: boolean } => {
    if (prior.kind !== 'user' || prior.userId !== actor.userId || prior.contactId !== (b.contactId ?? null)) throw new AppError('COMMAND_ID_REUSED');
    return { id, replayed: true };
  };
  if (b.id !== undefined) {
    const prior = await taskOrigin(tx, b.id);
    if (prior) return replay(prior, b.id);
  }
  await assertRefsVisible(tx, b);
  const assignee = b.assigneeUserId ?? actor.userId;
  // R-DAY-1: a promise is something its assignee told the person themselves ("You promised this" on their Today card,
  // "<member> made it" on the team queue). Nobody records one in another member's name, whatever their role; the
  // refusal comes before the assignment check, so it says nothing about who may be assigned to.
  if (b.kind === 'promise' && assignee !== actor.userId) throw new AppError('PROMISE_FOR_SELF_ONLY');
  await assertAssignable(tx, actor, assignee);
  const id = b.id ?? ids.next<'TaskId'>();
  const r = await sql`
    INSERT INTO tasks (tenant_id, id, assignee_user_id, contact_id, deal_id, listing_id, kind, title, notes, due_at, due_all_day, due_tz, created_by_kind, created_by_user_id)
    VALUES (app.tenant_id(), ${id}, ${assignee}, ${b.contactId ?? null}, ${b.dealId ?? null}, ${b.listingId ?? null}, ${b.kind ?? 'todo'}, ${b.title},
            ${b.notes ?? null}, ${b.dueAt ?? null}::timestamptz, ${b.dueAllDay ?? false}, ${b.dueTz ?? null}, 'user', ${actor.userId})
    ON CONFLICT (tenant_id, id) DO NOTHING`.execute(tx);
  if (Number(r.numAffectedRows ?? 0n) === 1) return { id, replayed: false };
  // the id is taken: by this caller's own identical request a moment ago (now committed and visible: a replay), or by
  // a task they cannot see or did not make (refused; nothing about it is read back)
  const prior = await taskOrigin(tx, id);
  if (prior) return replay(prior, id);
  throw new AppError('COMMAND_ID_REUSED');
}

export async function updateTask(tx: Tx, actor: UserActor, id: string, b: z.infer<typeof UpdateTaskBody>, now: Instant): Promise<void> {
  const r = await sql<{ status: string; kind: string; needs_review: boolean; due_at: Date | null; due_all_day: boolean; due_tz: string | null; assignee_user_id: string }>`
    SELECT status, kind, needs_review, due_at, due_all_day, due_tz, assignee_user_id FROM tasks WHERE tenant_id = app.tenant_id() AND id = ${id} FOR UPDATE`.execute(tx);
  const t = r.rows[0];
  if (!t) throw new AppError('NOT_FOUND');
  // the body accepts an id in either letter case and the stored one is lower case: the same id in upper case is the same member
  if (b.assigneeUserId !== undefined && b.assigneeUserId.toLowerCase() !== t.assignee_user_id.toLowerCase()) {
    // R-DAY-1: a promise stays with the person who made it. Handing it to anyone else (the caller included) would put
    // "You promised this" and "<member> made it" in the name of someone who did not say it; refused for every role,
    // before the assignment check, and nothing is written. Naming the current assignee again is not a change.
    if (t.kind === 'promise') throw new AppError('PROMISE_FOR_SELF_ONLY');
    await assertAssignable(tx, actor, b.assigneeUserId);
  }
  const allDay = b.dueAllDay ?? t.due_all_day;
  const dueAt = b.dueAt === undefined ? t.due_at : b.dueAt;
  const dueTz = b.dueTz === undefined ? t.due_tz : b.dueTz;
  if (allDay && (dueAt === null || dueTz === null)) throw new AppError('VALIDATION_FAILED', { reason: 'ALL_DAY_NEEDS_DATE_AND_ZONE' });
  // R-AST-5: the agent setting a promise's date pins it (needs_review clears in the same update)
  const pinned = b.dueAt !== undefined && b.dueAt !== null && t.kind === 'promise' && t.needs_review;
  const status = b.status ?? t.status;
  const nowIso = new Date(now).toISOString();
  await sql`
    UPDATE tasks SET
      title = COALESCE(${b.title ?? null}, title),
      notes = CASE WHEN ${b.notes !== undefined} THEN ${b.notes ?? null} ELSE notes END,
      due_at = ${dueAt === null ? null : new Date(dueAt).toISOString()}::timestamptz,
      due_all_day = ${allDay}, due_tz = ${dueTz},
      needs_review = CASE WHEN ${pinned} THEN false ELSE needs_review END,
      status = ${status},
      completed_at = CASE WHEN ${status} = 'done' THEN COALESCE(completed_at, ${nowIso}::timestamptz) ELSE NULL END,
      completed_by_user_id = CASE WHEN ${status} = 'done' THEN COALESCE(completed_by_user_id, ${actor.userId}::uuid) ELSE NULL END,
      assignee_user_id = COALESCE(${b.assigneeUserId ?? null}::uuid, assignee_user_id),
      updated_at = now()
    WHERE tenant_id = app.tenant_id() AND id = ${id}`.execute(tx);
  if (status !== 'open') await closeFeedKey(tx, t.assignee_user_id, taskFeedKey(id as never), now);
}

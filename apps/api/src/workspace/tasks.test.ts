// Tasks and appointments over real Postgres as app_user (BUILD_PLAN module 14: CRUD, promise tasks show
// evidence, outcome logging; R-AST-5, R-PERM-5).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { appointmentEnded, call, contactOf, feedOf, taskDueNow, type WorkspaceWorld, workspaceWorld } from './testing.js';

let h: ApiHarness;
let w: WorkspaceWorld;

beforeAll(async () => {
  h = await createApiHarness();
  // the two agents are on the Team Lead's team; others[0] is an agent on no team
  w = await workspaceWorld(h, { agents: 2, teamLead: true, others: ['agent'] });
});
afterAll(async () => {
  await h?.close();
});

/** An assistant call-summary action with one promise claim (+ evidence) and its promise task (api/assistant writes these). */
async function assistantPromise(contactId: string, ownerUserId: string, o: { needsReview: boolean; dueInMs: number | null }): Promise<{ taskId: string; claimId: string }> {
  const actionId = randomUUID();
  const claimId = randomUUID();
  const taskId = randomUUID();
  const msgId = randomUUID();
  const c = await h.su.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO assistant_actions (tenant_id, id, contact_id, kind, action_category, autonomy, status, owner_user_id, explanation, payload)
       VALUES ($1,$2,$3,'call_summary','internal','internal','proposed',$4,'What was said on the call, with where it was said.','{}')`,
      [w.tenantId, actionId, contactId, ownerUserId],
    );
    await c.query(
      `INSERT INTO assistant_claims (tenant_id, id, action_id, ordinal, claim_kind, text, needs_review) VALUES ($1,$2,$3,0,'commitment','You said you would send the comps.',$4)`,
      [w.tenantId, claimId, actionId, o.needsReview],
    );
    await c.query(
      `INSERT INTO evidence_refs (tenant_id, id, claim_id, source_type, source_id, locator, snippet, verbatim_verified)
       VALUES ($1, gen_random_uuid(), $2, 'message', $3, '{"kind":"message"}', 'I will send you the comps by Friday', $4)`,
      [w.tenantId, claimId, msgId, !o.needsReview],
    );
    await c.query(
      `INSERT INTO tasks (tenant_id, id, assignee_user_id, contact_id, kind, title, due_at, created_by_kind, source_action_id, source_claim_id, needs_review)
       VALUES ($1,$2,$3,$4,'promise','Send the comps', CASE WHEN $5::int IS NULL THEN NULL ELSE clock_timestamp() + ($5::int * interval '1 millisecond') END, 'assistant', $6, $7, $8)`,
      [w.tenantId, taskId, ownerUserId, contactId, o.dueInMs, actionId, claimId, o.needsReview],
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  return { taskId, claimId };
}

describe('tasks', () => {
  it('create, read, list, edit and complete a task about a contact', async () => {
    const a = w.agents[0]!;
    const c = await contactOf(a, { firstName: 'Tess' });
    const r = await call<{ task: { id: string; status: string; contact: { id: string; name: string }; source: unknown; needsReview: boolean } }>(a, 'POST', '/tasks', {
      title: 'Call back about financing',
      kind: 'callback',
      contactId: c.id,
      dueAt: new Date(Date.now() + 7_200_000).toISOString(),
    });
    expect(r.status).toBe(201);
    expect(r.body.task).toMatchObject({ status: 'open', contact: { id: c.id, name: 'Tess Doe' }, source: null, needsReview: false });
    const id = r.body.task.id;
    const list = await call<{ tasks: { id: string }[] }>(a, 'GET', '/tasks');
    expect(list.body.tasks.map((t) => t.id)).toContain(id);
    const byContact = await call<{ tasks: { id: string }[] }>(a, 'GET', `/tasks?contactId=${c.id}`);
    expect(byContact.body.tasks.map((t) => t.id)).toEqual([id]);
    const done = await call<{ task: { status: string; completedAt: string | null } }>(a, 'PATCH', `/tasks/${id}`, { status: 'done', notes: 'Talked to the lender' });
    expect(done.body.task.status).toBe('done');
    expect(done.body.task.completedAt).not.toBeNull();
    expect((await call<{ tasks: unknown[] }>(a, 'GET', `/tasks?contactId=${c.id}`)).body.tasks).toHaveLength(0);
    expect((await call<{ tasks: unknown[] }>(a, 'GET', `/tasks?contactId=${c.id}&status=all`)).body.tasks).toHaveLength(1);
  });

  it('R-PERM-5: a task about a contact, deal or listing the caller cannot see is NOT_FOUND (the FK never reveals it exists)', async () => {
    const [a, b] = w.agents as [(typeof w.agents)[number], (typeof w.agents)[number]];
    const theirs = await contactOf(b);
    for (const body of [{ contactId: theirs.id }, { contactId: randomUUID() }, { dealId: randomUUID() }, { listingId: randomUUID() }]) {
      const r = await call(a, 'POST', '/tasks', { title: 'Peek', ...body });
      expect([r.status, r.code]).toEqual([404, 'NOT_FOUND']);
    }
    const t = await call<{ task: { id: string } }>(b, 'POST', '/tasks', { title: 'Mine', contactId: theirs.id });
    expect((await call(a, 'GET', `/tasks/${t.body.task.id}`)).code).toBe('NOT_FOUND');
    expect((await call(a, 'PATCH', `/tasks/${t.body.task.id}`, { status: 'done' })).code).toBe('NOT_FOUND');
  });

  it('assignment: agents assign to themselves; a Team Lead to their team; the Owner to anyone active', async () => {
    const [a, b] = w.agents as [(typeof w.agents)[number], (typeof w.agents)[number]];
    expect((await call(a, 'POST', '/tasks', { title: 'For Ben', assigneeUserId: b.userId })).code).toBe('ASSIGNEE_NOT_ELIGIBLE');
    const c = await contactOf(b);
    const tl = await call<{ task: { assigneeUserId: string } }>(w.teamLead!, 'POST', '/tasks', { title: 'From your TL', assigneeUserId: b.userId, contactId: c.id });
    expect(tl.status).toBe(201);
    expect(tl.body.task.assigneeUserId).toBe(b.userId);
    // a member who is not on the lead's team is refused (the code the web's sheet says as "That person can't be
    // assigned this task."; e2e/day-screens/day.spec.ts signs in as a lead and reads that sentence)
    const outside = await call(w.teamLead!, 'POST', '/tasks', { title: 'Not on my team', assigneeUserId: w.others[0]!.userId, contactId: c.id });
    expect([outside.status, outside.code]).toEqual([422, 'ASSIGNEE_NOT_ELIGIBLE']);
    expect((await h.su.query("SELECT count(*) AS n FROM tasks WHERE tenant_id = $1 AND title = 'Not on my team'", [w.tenantId])).rows[0].n).toBe('0');
    const own = await call(w.owner, 'POST', '/tasks', { title: 'From the owner', assigneeUserId: a.userId });
    expect(own.status).toBe(201);
    expect((await call(w.owner, 'POST', '/tasks', { title: 'Nobody', assigneeUserId: randomUUID() })).code).toBe('ASSIGNEE_NOT_ELIGIBLE');
  });

  it('R-AST-5: an unpinned promise has no due date (DB CHECK), shows "Check this" with its evidence, and only the agent setting a date pins it', async () => {
    const a = w.agents[0]!;
    const c = await contactOf(a);
    const { taskId } = await assistantPromise(c.id, a.userId!, { needsReview: true, dueInMs: null });
    // the DB refuses a due date on an open needs-review promise
    await expect(h.su.query("UPDATE tasks SET due_at = now() + interval '1 day' WHERE id = $1", [taskId])).rejects.toThrow(/check constraint/);
    const t = await call<{ task: { needsReview: boolean; dueAt: string | null; source: { claimText: string; evidence: { snippet: string; verified: boolean; label: string }[] } } }>(a, 'GET', `/tasks/${taskId}`);
    expect(t.body.task.needsReview).toBe(true);
    expect(t.body.task.dueAt).toBeNull();
    expect(t.body.task.source.claimText).toBe('You said you would send the comps.');
    expect(t.body.task.source.evidence[0]).toMatchObject({ snippet: 'I will send you the comps by Friday', verified: false });
    expect(t.body.task.source.evidence[0]!.label).toMatch(/^Not found in the source: /);
    expect(JSON.stringify(t.body)).not.toMatch(/confidence/i);
    const card = (await feedOf(a)).all.find((x) => x.subjectId === taskId)!;
    expect(card.reasons[0]!.code).toBe('PROMISE_NEEDS_DATE');
    expect(card.primaryAction).toMatchObject({ kind: 'open_task', label: 'Set the date' });
    const pinned = await call<{ task: { needsReview: boolean; dueAt: string } }>(a, 'PATCH', `/tasks/${taskId}`, { dueAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(pinned.status).toBe(200);
    expect(pinned.body.task.needsReview).toBe(false);
    expect(pinned.body.task.dueAt).not.toBeNull();
  });

  it('a verified promise shows where it was promised (quote + source) on its feed card', async () => {
    const a = w.agents[1]!;
    const c = await contactOf(a);
    const { taskId } = await assistantPromise(c.id, a.userId!, { needsReview: false, dueInMs: 3_600_000 });
    await taskDueNow(h, taskId, 10 * 60_000);
    const card = (await feedOf(a)).all.find((x) => x.subjectId === taskId)!;
    expect(card.itemType).toBe('promise_due');
    const src = card.reasons.find((x) => x.code === 'PROMISE_SOURCE');
    expect(src?.label).toContain('I will send you the comps by Friday');
    const t = await call<{ task: { source: { evidence: { verified: boolean; label: string }[] } } }>(a, 'GET', `/tasks/${taskId}`);
    expect(t.body.task.source.evidence[0]).toMatchObject({ verified: true });
  });

  it('strict bodies: an all-day task needs a zone; unknown fields are refused', async () => {
    const a = w.agents[0]!;
    expect((await call(a, 'POST', '/tasks', { title: 'x', dueAllDay: true, dueAt: new Date().toISOString() })).code).toBe('VALIDATION_FAILED');
    expect((await call(a, 'POST', '/tasks', { title: 'x', kind: 'vow' })).code).toBe('VALIDATION_FAILED'); // a person may record a promise; an unknown kind is still refused
    expect((await call(a, 'POST', '/tasks', { title: 'x', tenant_id: w.tenantId })).code).toBe('VALIDATION_FAILED');
  });

  it('R-DAY-1 E1247: a promise is recorded only for oneself; a Team Lead, the Owner or an agent naming someone else is refused and nothing is written', async () => {
    const [a, b] = w.agents as [(typeof w.agents)[number], (typeof w.agents)[number]];
    const c = await contactOf(b, { firstName: 'Robin' });
    const count = async () => Number((await h.su.query("SELECT count(*) AS n FROM tasks WHERE tenant_id = $1 AND kind = 'promise'", [w.tenantId])).rows[0].n);
    const before = await count();
    // a Team Lead may assign a follow-up to their agent (the test above), but cannot record a promise in the agent's name
    const lead = await call(w.teamLead!, 'POST', '/tasks', { title: 'Send Robin the comps', kind: 'promise', contactId: c.id, assigneeUserId: b.userId });
    expect([lead.status, lead.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    const own = await call(w.owner, 'POST', '/tasks', { title: 'Send Robin the comps', kind: 'promise', assigneeUserId: a.userId });
    expect([own.status, own.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    // an agent naming a teammate learns the same thing, not whether that teammate can be assigned to
    const peer = await call(a, 'POST', '/tasks', { title: 'Send Robin the comps', kind: 'promise', assigneeUserId: b.userId });
    expect([peer.status, peer.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    expect(await count()).toBe(before);
    // the same body as a follow-up is still the lead's to give, and a promise naming oneself is one's own
    const followUp = await call<{ task: { kind: string; assigneeUserId: string } }>(w.teamLead!, 'POST', '/tasks', { title: 'Send Robin the comps', kind: 'follow_up', contactId: c.id, assigneeUserId: b.userId });
    expect(followUp.status).toBe(201);
    expect(followUp.body.task).toMatchObject({ kind: 'follow_up', assigneeUserId: b.userId });
    const mine = await call<{ task: { kind: string; assigneeUserId: string } }>(b, 'POST', '/tasks', { title: 'Send Robin the comps', kind: 'promise', contactId: c.id, assigneeUserId: b.userId });
    expect(mine.status).toBe(201);
    expect(mine.body.task).toMatchObject({ kind: 'promise', assigneeUserId: b.userId });
  });

  it('R-DAY-1 E1247: a promise keeps the person who made it: an edit that names someone else is refused for a Team Lead, the Owner and an agent, and nothing is written', async () => {
    const [a, b] = w.agents as [(typeof w.agents)[number], (typeof w.agents)[number]];
    type T = { task: { id: string; kind: string; title: string; assigneeUserId: string } };
    const stored = async (id: string) => (await h.su.query('SELECT assignee_user_id, title, kind, status, updated_at FROM tasks WHERE tenant_id = $1 AND id = $2', [w.tenantId, id])).rows[0];
    const promiseOf = async (who: (typeof w.agents)[number], contactId?: string) => {
      const r = await call<T>(who, 'POST', '/tasks', { title: 'Send the comps', kind: 'promise', ...(contactId ? { contactId } : {}) });
      expect(r.status).toBe(201);
      return r.body.task.id;
    };
    // a Team Lead records a promise for themselves on their agent's person, then names the agent: the agent's Today
    // card would say "You promised this" and the team queue "<agent> made it"
    const robin = await contactOf(b, { firstName: 'Robin' });
    const leads = await promiseOf(w.teamLead!, robin.id);
    const before = await stored(leads);
    const moved = await call(w.teamLead!, 'PATCH', `/tasks/${leads}`, { assigneeUserId: b.userId });
    expect([moved.status, moved.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    // the refusal is the whole request: the title sent with it is not saved either
    const both = await call(w.teamLead!, 'PATCH', `/tasks/${leads}`, { title: 'Renamed', assigneeUserId: b.userId });
    expect([both.status, both.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    expect(await stored(leads)).toEqual(before);
    // the Owner, on their own promise and on an agent's
    const owners = await promiseOf(w.owner);
    const own = await call(w.owner, 'PATCH', `/tasks/${owners}`, { assigneeUserId: a.userId });
    expect([own.status, own.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    const agents = await promiseOf(b);
    const taken = await call(w.owner, 'PATCH', `/tasks/${agents}`, { assigneeUserId: a.userId });
    expect([taken.status, taken.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    const toSelf = await call(w.owner, 'PATCH', `/tasks/${agents}`, { assigneeUserId: w.owner.userId });
    expect([toSelf.status, toSelf.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    // an agent naming a teammate learns the same thing, not whether that teammate can be assigned to
    const peer = await call(b, 'PATCH', `/tasks/${agents}`, { assigneeUserId: a.userId });
    expect([peer.status, peer.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    // a promise the assistant recorded is its assignee's too
    const c = await contactOf(a);
    const said = await assistantPromise(c.id, a.userId!, { needsReview: false, dueInMs: 3_600_000 });
    const given = await call(w.owner, 'PATCH', `/tasks/${said.taskId}`, { assigneeUserId: b.userId });
    expect([given.status, given.code]).toEqual([422, 'PROMISE_FOR_SELF_ONLY']);
    for (const [id, who] of [[owners, w.owner.userId], [agents, b.userId], [said.taskId, a.userId]] as const) expect((await stored(id)).assignee_user_id).toBe(who);
    // naming the current assignee again is not a change, and an edit that names nobody is the edit it was
    const same = await call<T>(w.owner, 'PATCH', `/tasks/${agents}`, { assigneeUserId: b.userId });
    expect(same.status).toBe(200);
    expect(same.body.task).toMatchObject({ kind: 'promise', assigneeUserId: b.userId, title: 'Send the comps' });
    // the same member's id in upper case is the same member (the body accepts either case): still not a change
    const upper = await call<T>(w.owner, 'PATCH', `/tasks/${agents}`, { assigneeUserId: b.userId!.toUpperCase() });
    expect(b.userId!.toUpperCase()).not.toBe(b.userId);
    expect([upper.status, upper.code]).toEqual([200, null]);
    expect(upper.body.task).toMatchObject({ kind: 'promise', assigneeUserId: b.userId, title: 'Send the comps' });
    expect((await stored(agents)).assignee_user_id).toBe(b.userId);
    const renamed = await call<T>(b, 'PATCH', `/tasks/${agents}`, { title: 'Send the comps today' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.task).toMatchObject({ kind: 'promise', assigneeUserId: b.userId, title: 'Send the comps today' });
    // only promises: a follow-up is still the Owner's and the lead's to hand on, by the assignment rule
    const todo = await call<T>(w.owner, 'POST', '/tasks', { title: 'Check the lockbox', kind: 'todo' });
    const handed = await call<T>(w.owner, 'PATCH', `/tasks/${todo.body.task.id}`, { assigneeUserId: a.userId });
    expect(handed.status).toBe(200);
    expect(handed.body.task).toMatchObject({ kind: 'todo', assigneeUserId: a.userId });
    const notMine = await call(a, 'PATCH', `/tasks/${todo.body.task.id}`, { assigneeUserId: b.userId });
    expect([notMine.status, notMine.code]).toEqual([422, 'ASSIGNEE_NOT_ELIGIBLE']);
  });
});

describe('appointments and outcomes', () => {
  it('schedule, move, then log the outcome in one tap: the feed card closes and nothing stays missing', async () => {
    const a = w.agents[0]!;
    const c = await contactOf(a);
    const start = Date.now() + 86_400_000;
    const r = await call<{ appointment: { id: string; awaitingOutcome: boolean } }>(a, 'POST', '/appointments', { kind: 'listing_appointment', contactId: c.id, startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString(), location: 'Their house' });
    expect(r.status).toBe(201);
    const id = r.body.appointment.id;
    expect(r.body.appointment.awaitingOutcome).toBe(false);
    // an outcome before it happened is refused
    expect((await call(a, 'POST', `/appointments/${id}/outcome`, { result: 'follow_up' })).code).toBe('VALIDATION_FAILED');
    const moved = await call<{ appointment: { startsAt: string } }>(a, 'PATCH', `/appointments/${id}`, { startsAt: new Date(start + 7_200_000).toISOString(), endsAt: new Date(start + 10_800_000).toISOString() });
    expect(moved.status).toBe(200);
    expect((await call(a, 'PATCH', `/appointments/${id}`, { endsAt: new Date(start).toISOString() })).code).toBe('VALIDATION_FAILED');
    await appointmentEnded(h, id, 3 * 3_600_000);
    const listed = await call<{ appointments: { id: string; awaitingOutcome: boolean }[] }>(a, 'GET', '/appointments?awaitingOutcome=true');
    expect(listed.body.appointments.find((x) => x.id === id)?.awaitingOutcome).toBe(true);
    expect((await feedOf(a)).all.some((x) => x.subjectId === id && x.itemType === 'appointment_outcome')).toBe(true);
    const o = await call<{ appointment: { status: string; outcome: string; outcomeLoggedAt: string; awaitingOutcome: boolean } }>(a, 'POST', `/appointments/${id}/outcome`, { result: 'agreement_signed', note: 'Signed the listing agreement' });
    expect(o.status).toBe(200);
    expect(o.body.appointment).toMatchObject({ status: 'held', outcome: 'agreement_signed', awaitingOutcome: false });
    const row = (await h.su.query('SELECT outcome_logged_by_user_id FROM appointments WHERE id = $1', [id])).rows[0];
    expect(row.outcome_logged_by_user_id).toBe(a.userId);
    expect((await feedOf(a)).all.some((x) => x.subjectId === id)).toBe(false);
  });

  it('R-DAY-6 R-DAY-8 E1254 E1256: a person records a promise: it lists by kind, shows on the timeline, and Done moves that line', async () => {
    const a = w.agents[0]!;
    const b = w.agents[1]!;
    const ca = await contactOf(a, { firstName: 'Sam' });
    const cb = await contactOf(b, { firstName: 'Blake' });
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const made = await call<{ task: { id: string; kind: string; status: string; notes: string | null } }>(a, 'POST', '/tasks', {
      title: 'Send Sam the comps',
      kind: 'promise',
      contactId: ca.id,
      dueAt: past,
      notes: 'Said it on the call',
    });
    expect(made.status).toBe(201);
    expect(made.body.task).toMatchObject({ kind: 'promise', status: 'open', notes: 'Said it on the call' });
    const blake = await call<{ task: { id: string } }>(b, 'POST', '/tasks', { title: 'Blake promise', kind: 'promise', contactId: cb.id, dueAt: past });
    expect(blake.status).toBe(201);
    const open = await call<{ tasks: { id: string }[] }>(a, 'GET', `/tasks?kind=promise&status=open&contactId=${ca.id}`);
    expect(open.body.tasks.map((t) => t.id)).toEqual([made.body.task.id]);
    expect((await call<{ tasks: unknown[] }>(a, 'GET', `/tasks?kind=todo&contactId=${ca.id}`)).body.tasks).toHaveLength(0);
    const mine = await call<{ tasks: { title: string; assigneeUserId: string }[] }>(a, 'GET', '/tasks?kind=promise&status=open&scope=mine');
    expect(mine.body.tasks.every((t) => t.assigneeUserId === a.userId)).toBe(true);
    expect(mine.body.tasks.some((t) => t.title === 'Blake promise')).toBe(false);
    const lead = await call<{ tasks: { title: string }[] }>(w.teamLead!, 'GET', '/tasks?kind=promise&status=open&scope=visible&limit=200');
    expect(lead.body.tasks.map((t) => t.title)).toEqual(expect.arrayContaining(['Send Sam the comps', 'Blake promise']));
    const onlyB = await call<{ tasks: { title: string; assigneeUserId: string }[] }>(w.teamLead!, 'GET', `/tasks?kind=promise&status=open&scope=visible&assigneeUserId=${b.userId}&limit=200`);
    expect(onlyB.body.tasks.every((t) => t.assigneeUserId === b.userId)).toBe(true);
    expect(onlyB.body.tasks.some((t) => t.title === 'Send Sam the comps')).toBe(false);
    const tl = await call<{ items: { id: string; type: string; detail: string; preview: string }[] }>(a, 'GET', `/contacts/${ca.id}/timeline`);
    expect(tl.body.items.find((i) => i.type === 'task' && i.id === made.body.task.id)).toMatchObject({ detail: 'promise:open', preview: 'Send Sam the comps' });
    const done = await call<{ task: { status: string } }>(a, 'PATCH', `/tasks/${made.body.task.id}`, { status: 'done' });
    expect(done.body.task.status).toBe('done');
    const tl2 = await call<{ items: { id: string; type: string; detail: string }[] }>(a, 'GET', `/contacts/${ca.id}/timeline`);
    expect(tl2.body.items.find((i) => i.type === 'task' && i.id === made.body.task.id)).toMatchObject({ detail: 'promise:done' });
    expect((await call<{ tasks: unknown[] }>(a, 'GET', `/tasks?kind=promise&status=open&contactId=${ca.id}`)).body.tasks).toHaveLength(0);
  });

  it('a no-show is an outcome too; a canceled appointment cannot get one', async () => {
    const a = w.agents[1]!;
    const c = await contactOf(a);
    const mk = async () => {
      const r = await call<{ appointment: { id: string } }>(a, 'POST', '/appointments', { kind: 'consult', contactId: c.id, startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() });
      await appointmentEnded(h, r.body.appointment.id, 60_000);
      return r.body.appointment.id;
    };
    const ns = await mk();
    const o = await call<{ appointment: { status: string; outcome: string | null; outcomeLoggedAt: string | null } }>(a, 'POST', `/appointments/${ns}/outcome`, { result: 'no_show' });
    expect(o.body.appointment).toMatchObject({ status: 'no_show', outcome: null });
    expect(o.body.appointment.outcomeLoggedAt).not.toBeNull();
    const cx = await mk();
    expect((await call(a, 'PATCH', `/appointments/${cx}`, { status: 'canceled' })).status).toBe(200);
    expect((await call(a, 'POST', `/appointments/${cx}/outcome`, { result: 'follow_up' })).code).toBe('VALIDATION_FAILED');
  });

  it('R-PERM-5: another agent’s appointment is NOT_FOUND, and so is an appointment on a contact the caller cannot see', async () => {
    const [a, b] = w.agents as [(typeof w.agents)[number], (typeof w.agents)[number]];
    const c = await contactOf(b);
    const r = await call<{ appointment: { id: string } }>(b, 'POST', '/appointments', { kind: 'consult', contactId: c.id, startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() });
    expect((await call(a, 'POST', `/appointments/${r.body.appointment.id}/outcome`, { result: 'follow_up' })).code).toBe('NOT_FOUND');
    expect((await call(a, 'PATCH', `/appointments/${r.body.appointment.id}`, { status: 'canceled' })).code).toBe('NOT_FOUND');
    expect((await call(a, 'POST', '/appointments', { kind: 'consult', contactId: c.id, startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() })).code).toBe('NOT_FOUND');
  });
});

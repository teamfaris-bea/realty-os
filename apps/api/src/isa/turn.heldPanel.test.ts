// What the person panel says about a turn held at a daily model-call budget, and what a pause or an end does to it
// (R-ISA-20, E905; docs/AI_ISA.md §4.2). A budget wait is not a scheduled message: no "next message" time, no
// "reply scheduled" chip; the panel says it waits for tomorrow's AI budget and that nothing has been written or sent.
// A pause or an end retires the held turn, so no screen says a paused conversation resumes tomorrow.
// Synthetic PostgreSQL, FakeIsaAi and the real worker; the next team-local day is modelled as in turn.hold.test.ts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { inboundSms } from '../comms/testing.js';
import { call } from '../workspace/testing.js';
import { BUDGET_WAIT_SENTENCES } from './sentences.js';
import { assignmentOf, type IsaLead, isaLead, isaWorld, type IsaWorld, runIsa, startCare } from './testing.js';

let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => { await h?.close(); });

interface Care { w: IsaWorld; lead: IsaLead; assignmentId: string; epoch: number }
interface Panel {
  assignment: { state: string; chip: { kind: string; sentence: string }; epoch: number } | null;
  nextAllowedSendAt: string | null;
  budgetHold: { code: string; sentence: string } | null;
  lastDecision: { status: string; sentence: string } | null;
}

/** One person under live AI care whose start turn has run, at the person's daily model-call limit, whose reply is then held. */
async function heldReply(body: string): Promise<Care> {
  const w = await isaWorld(h);
  const lead = await isaLead(h, w.agents[0]!);
  expect((await startCare(w.agents[0]!, lead.id)).status).toBe(200);
  await runIsa(h, w.tenantId);
  await h.su.query(`DELETE FROM ai_runs WHERE tenant_id = $1`, [w.tenantId]);
  await h.su.query(`SET session_replication_role = replica; UPDATE ai_isa_assignments SET started_at = started_at - interval '2 hours' WHERE contact_id = '${lead.id}' AND ended_at IS NULL; SET session_replication_role = origin`);
  const a = (await assignmentOf(h, lead.id))!;
  await h.su.query(`INSERT INTO ai_runs (tenant_id,id,purpose,model,prompt_template_key,prompt_version,input_refs,status,input_tokens,output_tokens)
    SELECT $1,gen_random_uuid(),'ai_isa_turn','fake-isa-1','synthetic','test',jsonb_build_object('assignmentId',$2::text),'succeeded',7,3 FROM generate_series(1,12)`, [w.tenantId, a.id]);
  expect((await inboundSms(h, lead.phone, w.mainNumber, body)).statusCode).toBe(200);
  await runIsa(h, w.tenantId, 2);
  return { w, lead, assignmentId: a.id, epoch: a.epoch };
}
const panelOf = async (c: Care): Promise<Panel> => {
  const r = await call<Panel>(c.w.agents[0]!, 'GET', `/contacts/${c.lead.id}/ai-isa`);
  expect(r.status).toBe(200);
  return r.body;
};
const inboundTurns = async (c: Care) => (await h.su.query<{ status: string; code: string | null; nb: Date | null }>(
  `SELECT status, decision->>'code' AS code, not_before AS nb FROM ai_isa_turns WHERE assignment_id = $1 AND trigger_kind = 'inbound' ORDER BY seq`, [c.assignmentId])).rows;
const rollover = (c: Care) => h.su.query(`UPDATE ai_runs SET created_at = created_at - interval '1 day' WHERE tenant_id = $1`, [c.w.tenantId]);

it('E905 R-ISA-20: while a reply is held at a daily budget the panel shows no next-message time and no "reply scheduled" chip; it carries the sentence that AI care waits for tomorrow\'s AI budget and nothing has been written or sent', async () => {
  const c = await heldReply('We want to buy a home near Larch Mews this spring.');
  const held = await inboundTurns(c);
  expect(held.map((t) => ({ status: t.status, code: t.code }))).toEqual([{ status: 'deferred', code: 'ISA_MODEL_PERSON_DAILY_LIMIT' }]);
  // the turn row keeps the rollover (the job that owns it resumes then); it is not a time a message is planned for
  expect(held[0]!.nb!.getTime()).toBeGreaterThan(Date.now());
  const p = await panelOf(c);
  expect(p.nextAllowedSendAt).toBeNull();
  expect(p.assignment!.chip.kind).not.toBe('reply_scheduled');
  expect(p.assignment!.chip.sentence).not.toMatch(/scheduled/i);
  expect(p.budgetHold).toEqual({ code: 'ISA_MODEL_PERSON_DAILY_LIMIT', sentence: BUDGET_WAIT_SENTENCES.ISA_MODEL_PERSON_DAILY_LIMIT });
  expect(p.budgetHold!.sentence).toMatch(/tomorrow's AI budget/);
  expect(p.budgetHold!.sentence).toMatch(/Nothing has been written or sent/);
  expect(p.budgetHold!.sentence).not.toMatch(/paused|scheduled|planned/i);
  expect(p.lastDecision).toMatchObject({ status: 'deferred', sentence: BUDGET_WAIT_SENTENCES.ISA_MODEL_PERSON_DAILY_LIMIT });
});

it('E905 R-ISA-15: a pause retires the turn held at a budget: the panel says paused, with no next-message time and no budget wait', async () => {
  const c = await heldReply('We want to buy a home near Maple Yard this spring.');
  expect((await call(c.w.agents[0]!, 'POST', `/contacts/${c.lead.id}/ai-isa/pause`, {})).status).toBe(200);
  expect(await inboundTurns(c)).toEqual([{ status: 'canceled_paused', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', nb: null }]);
  const p = await panelOf(c);
  expect(p.assignment).toMatchObject({ state: 'paused', chip: { kind: 'paused' } });
  expect(p.nextAllowedSendAt).toBeNull();
  expect(p.budgetHold).toBeNull();
  expect(p.lastDecision!.status).toBe('canceled_paused');
  expect(p.lastDecision!.sentence).not.toMatch(/budget|next team-local day|tomorrow/i);
});

it('E905 R-ISA-15: after a pause and a resume on the next day the retired turn is not resumed and no screen value says a message is scheduled', async () => {
  const c = await heldReply('We want to buy a home near Nettle Bank this spring.');
  const callsBefore = c.w.ai.calls.length;
  expect((await call(c.w.agents[0]!, 'POST', `/contacts/${c.lead.id}/ai-isa/pause`, {})).status).toBe(200);
  await rollover(c);
  const resumed = await call(c.w.agents[0]!, 'POST', `/contacts/${c.lead.id}/ai-isa/resume`, {});
  expect(resumed.status).toBe(200);
  // every pending job runs: the resume's control turn and the job that was parked for the held turn
  await runIsa(h, c.w.tenantId, 2);
  expect(await inboundTurns(c)).toEqual([{ status: 'canceled_paused', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', nb: null }]);
  expect(c.w.ai.calls.length).toBe(callsBefore);
  const p = await panelOf(c);
  expect(p.assignment!.epoch).toBe(c.epoch + 1);
  expect(p.assignment!.state).not.toBe('paused');
  expect(p.assignment!.chip.kind).not.toBe('reply_scheduled');
  expect(p.nextAllowedSendAt).toBeNull();
  expect(p.budgetHold).toBeNull();
  expect(p.lastDecision!.sentence).not.toMatch(/budget|next team-local day|tomorrow/i);
});

it('E905 R-ISA-15: an end retires the turn held at a budget the same way', async () => {
  const c = await heldReply('We want to buy a home near Orchard Rise this spring.');
  expect((await call(c.w.agents[0]!, 'POST', `/contacts/${c.lead.id}/ai-isa/end`, {})).status).toBe(200);
  expect(await inboundTurns(c)).toEqual([{ status: 'canceled_paused', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', nb: null }]);
  const p = await panelOf(c);
  expect(p.nextAllowedSendAt).toBeNull();
  expect(p.budgetHold).toBeNull();
});

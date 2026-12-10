// One provider error on a start or a follow-up (R-ISA-20; docs/AI_ISA.md §4.2; b19 second review, F8). The adapter
// makes one request per reservation and no retry of its own (E903), so a single transient error is the turn's whole
// answer: MODEL_FAILED. The machine used to stay waiting on that answer, and core ignores every follow-up while it
// waits, so the conversation went quiet for good. The wait now ends with the failed turn and the next follow-up is
// scheduled at the cadence; that follow-up is a turn of its own, reserved against the daily budget before its call.
// There is no retry outside a reservation. Real Postgres via the API harness; the fake ISA model, telephony and
// consent fixtures; nothing real.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { depsFromPlatform } from '../comms/runtime.js';
import { aiMessages, grantInitiated, initiatedDayNow, isaLead, isaWorld, type IsaLead, type IsaWorld, openZone, runIsa, startCare } from './testing.js';
import { runTurn, type TurnPayload, type TurnResult } from './turn.js';

let h: ApiHarness;
let w: IsaWorld;

beforeAll(async () => {
  h = await createApiHarness();
  w = await isaWorld(h);
});
afterEach(() => {
  w.ai.failing = false;
});
afterAll(async () => {
  await h?.close();
});

const careOf = async (contactId: string) => (await h.su.query<{ id: string; epoch: number; awaiting: boolean; failures: number; ended_at: Date | null; paused_at: Date | null }>(
  `SELECT id, epoch, COALESCE((machine->>'awaitingModel')::boolean, false) AS awaiting, (machine->'counters'->>'schemaFailures')::int AS failures, ended_at, paused_at
     FROM ai_isa_assignments WHERE contact_id = $1`, [contactId])).rows[0]!;
const turnsOf = async (assignmentId: string, kind: string) => (await h.su.query<{ status: string; code: string | null; message_id: string | null }>(
  `SELECT status, decision->>'code' AS code, message_id FROM ai_isa_turns WHERE assignment_id = $1 AND trigger_kind = $2 ORDER BY seq`, [assignmentId, kind])).rows;
const runsOf = async (assignmentId: string) => (await h.su.query<{ status: string }>(`SELECT status FROM ai_runs WHERE input_refs->>'assignmentId' = $1 ORDER BY created_at`, [assignmentId])).rows.map((r) => r.status);
const pendingFollowUps = async (assignmentId: string) => (await h.su.query<{ id: string; payload: TurnPayload }>(
  `SELECT id, payload FROM jobs WHERE kind = 'ai_isa.turn' AND status = 'pending' AND payload->>'assignmentId' = $1 AND payload->>'timer' = 'follow_up' ORDER BY run_at`, [assignmentId])).rows;
const turn = (p: TurnPayload): Promise<TurnResult> => runTurn(depsFromPlatform(h.app.platform) as never, w.tenantId, p);
const threeDaysPass = (l: IsaLead) => h.su.query(`UPDATE messages SET dispatched_at = dispatched_at - interval '3 days' WHERE contact_id = $1 AND direction = 'outbound' AND dispatched_at IS NOT NULL`, [l.id]);
/** A lead with the initiated-message consent on file, and no AI care job of an earlier case left pending. */
async function lead(): Promise<IsaLead> {
  await h.su.query(`DELETE FROM jobs WHERE tenant_id = $1 AND status = 'pending' AND kind LIKE 'ai_isa.%'`, [w.tenantId]);
  const l = await isaLead(h, w.agents[0]!);
  await grantInitiated(h, w.tenantId, l);
  return l;
}

it('R-ISA-20 R-ISA-4: one provider error on a follow-up does not leave the conversation waiting on the model: the turn is MODEL_FAILED with its one reserved call, the next follow-up is scheduled, and it runs (one more reserved call, one text)', () => initiatedDayNow(h, w.tenantId, openZone(), async () => {
  const l = await lead();
  expect((await startCare(w.agents[0]!, l.id)).status).toBe(200);
  await runIsa(h, w.tenantId, 1);
  expect((await aiMessages(h, l.id)).map((m) => m.status)).toEqual(['sent']);
  const care = await careOf(l.id);
  const [followUp] = await pendingFollowUps(care.id);
  await threeDaysPass(l);
  const calls = w.ai.calls.length;
  w.ai.failing = true;
  await h.su.query(`DELETE FROM jobs WHERE id = $1`, [followUp!.id]);
  expect(await turn(followUp!.payload)).toEqual({ kind: 'done', code: 'MODEL_FAILED' });
  w.ai.failing = false;
  // one provider request, reserved before it was made; no second request of any kind
  expect(w.ai.calls.length).toBe(calls + 1);
  expect(await runsOf(care.id)).toEqual(['succeeded', 'failed']);
  expect(await turnsOf(care.id, 'timer')).toEqual([{ status: 'no_reply', code: 'MODEL_FAILED', message_id: null }]);
  const after = await careOf(l.id);
  expect({ awaiting: after.awaiting, ended: after.ended_at, paused: after.paused_at }).toEqual({ awaiting: false, ended: null, paused: null });
  expect(after.failures).toBe(1);
  // the cadence goes on from the failure
  const [next, ...rest] = await pendingFollowUps(care.id);
  expect(rest).toEqual([]);
  expect(next!.payload.at).toBeGreaterThan(followUp!.payload.at!);
  // the next follow-up is not ignored: its own reservation, one request, one text
  await threeDaysPass(l);
  await h.su.query(`DELETE FROM jobs WHERE id = $1`, [next!.id]);
  expect(await turn(next!.payload)).toEqual({ kind: 'done', code: 'QUEUED' });
  await runIsa(h, w.tenantId, 1);
  expect(w.ai.calls.length).toBe(calls + 2);
  expect(await runsOf(care.id)).toEqual(['succeeded', 'failed', 'succeeded']);
  expect((await aiMessages(h, l.id)).map((m) => m.status)).toEqual(['sent', 'sent']);
  expect((await careOf(l.id)).failures).toBe(0);
}));

it('R-ISA-20: one provider error on the start does not leave the conversation waiting on the model: a follow-up is scheduled and writes the first text', () => initiatedDayNow(h, w.tenantId, openZone(), async () => {
  const l = await lead();
  const calls = w.ai.calls.length;
  w.ai.failing = true;
  expect((await startCare(w.agents[0]!, l.id)).status).toBe(200);
  await runIsa(h, w.tenantId, 1);
  w.ai.failing = false;
  const care = await careOf(l.id);
  expect(w.ai.calls.length).toBe(calls + 1);
  expect(await runsOf(care.id)).toEqual(['failed']);
  expect(await turnsOf(care.id, 'start')).toEqual([{ status: 'no_reply', code: 'MODEL_FAILED', message_id: null }]);
  expect(await aiMessages(h, l.id)).toEqual([]);
  expect({ awaiting: care.awaiting, ended: care.ended_at, paused: care.paused_at }).toEqual({ awaiting: false, ended: null, paused: null });
  const [next, ...rest] = await pendingFollowUps(care.id);
  expect(rest).toEqual([]);
  await h.su.query(`DELETE FROM jobs WHERE id = $1`, [next!.id]);
  expect(await turn(next!.payload)).toEqual({ kind: 'done', code: 'QUEUED' });
  await runIsa(h, w.tenantId, 1);
  expect(w.ai.calls.length).toBe(calls + 2);
  expect(await runsOf(care.id)).toEqual(['failed', 'succeeded']);
  expect((await aiMessages(h, l.id)).map((m) => m.status)).toEqual(['sent']);
}));

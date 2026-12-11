// A start or a follow-up for a person with no consent evidence for an initiated message (R-ISA-9, R-ISA-20;
// docs/AI_ISA.md §4.2, §5.2; b19 second review, F9). Dispatch refuses that message (ISA_CONSENT_EVIDENCE_MISSING), so
// the turn used to spend one model call of the daily budget on a text that could not go out, at every follow-up.
// The turn now asks the same consent facts dispatch reads before it reserves a call: when no bound channel has the
// evidence, the turn is recorded `blocked` with that code, no call is reserved and the provider is not asked. The
// conversation is not left waiting on the model, and the next follow-up is scheduled, so it sends once the consent
// is on file. Dispatch still checks at send time. Real Postgres via the API harness; the fake ISA model, telephony
// and consent fixtures; nothing real.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { depsFromPlatform } from '../comms/runtime.js';
import { inboundSms } from '../comms/testing.js';
import { aiMessages, grantInitiated, initiatedDayNow, isaLead, isaWorld, type IsaLead, type IsaWorld, openZone, runIsa, startCare } from './testing.js';
import { runTurn, type TurnPayload, type TurnResult } from './turn.js';
import { call } from '../workspace/testing.js';

let h: ApiHarness;
let w: IsaWorld;

beforeAll(async () => {
  h = await createApiHarness();
  w = await isaWorld(h);
});
afterAll(async () => {
  await h?.close();
});

interface TurnRow { trigger_kind: string; status: string; code: string | null; ai_run_id: string | null; message_id: string | null }
const turnsOf = async (assignmentId: string, kind: string) => (await h.su.query<TurnRow>(`SELECT trigger_kind, status, decision->>'code' AS code, ai_run_id, message_id
  FROM ai_isa_turns WHERE assignment_id = $1 AND trigger_kind = $2 ORDER BY seq`, [assignmentId, kind])).rows;
const careOf = async (contactId: string) => (await h.su.query<{ id: string; epoch: number; awaiting: boolean; ended_at: Date | null; paused_at: Date | null }>(
  `SELECT id, epoch, COALESCE((machine->>'awaitingModel')::boolean, false) AS awaiting, ended_at, paused_at FROM ai_isa_assignments WHERE contact_id = $1`, [contactId])).rows[0]!;
const runsOf = async (assignmentId: string) => (await h.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_runs WHERE input_refs->>'assignmentId' = $1`, [assignmentId])).rows[0]!.n;
const pendingFollowUps = async (assignmentId: string) => (await h.su.query<{ id: string; payload: TurnPayload }>(
  `SELECT id, payload FROM jobs WHERE kind = 'ai_isa.turn' AND status = 'pending' AND payload->>'assignmentId' = $1 AND payload->>'timer' = 'follow_up' ORDER BY run_at`, [assignmentId])).rows;
const turn = (p: TurnPayload): Promise<TurnResult> => runTurn(depsFromPlatform(h.app.platform) as never, w.tenantId, p);
/** The cadence passes: every message so far is three days old (no fake clock; the reply window and the caps read the database's now()). */
const threeDaysPass = async (l: IsaLead) => {
  await h.su.query(`UPDATE messages SET dispatched_at = dispatched_at - interval '3 days' WHERE contact_id = $1 AND direction = 'outbound' AND dispatched_at IS NOT NULL`, [l.id]);
  await h.su.query(`UPDATE messages SET created_at = created_at - interval '3 days' WHERE contact_id = $1 AND direction = 'inbound'`, [l.id]);
  await h.su.query(`UPDATE conversations SET last_inbound_at = last_inbound_at - interval '3 days' WHERE contact_id = $1`, [l.id]);
};
const fresh = () => h.su.query(`DELETE FROM jobs WHERE tenant_id = $1 AND status = 'pending' AND kind LIKE 'ai_isa.%'`, [w.tenantId]);

it('R-ISA-9 R-ISA-20: a follow-up for a person with no consent evidence for an initiated message reserves no model call and asks no provider: the turn is blocked ISA_CONSENT_EVIDENCE_MISSING, the conversation is not left waiting, and the next follow-up sends once the consent is on file', () => initiatedDayNow(h, w.tenantId, openZone(), async () => {
  await fresh();
  const l = await isaLead(h, w.agents[0]!);
  expect((await startCare(w.agents[0]!, l.id)).status).toBe(200);
  await runIsa(h, w.tenantId, 1);
  // the person writes; the answer is a reply (their own text, inside the reply window), which needs no grant
  expect((await inboundSms(h, l.phone, w.mainNumber, 'Hello, we are looking for a home with a garden.')).statusCode).toBe(200);
  await runIsa(h, w.tenantId, 2);
  expect((await aiMessages(h, l.id)).filter((m) => m.status === 'sent')).toHaveLength(1);
  const care = await careOf(l.id);
  expect(care.awaiting).toBe(false);
  // the blocked start scheduled a follow-up and so did the reply: the later one is the one the assignment names
  const followUp = (await pendingFollowUps(care.id)).at(-1);
  expect(followUp).toBeDefined();
  // three days on: the reply window is closed, so the follow-up is an initiated message, and no grant is on file
  await threeDaysPass(l);
  const before = { calls: w.ai.calls.length, runs: await runsOf(care.id), messages: (await aiMessages(h, l.id)).length };
  await h.su.query(`DELETE FROM jobs WHERE id = $1`, [followUp!.id]);
  expect(await turn(followUp!.payload)).toEqual({ kind: 'done', code: 'ISA_CONSENT_EVIDENCE_MISSING' });
  expect(w.ai.calls.length, 'no provider call').toBe(before.calls);
  expect(await runsOf(care.id), 'no ai_runs row: nothing reserved against the daily budget').toBe(before.runs);
  expect((await aiMessages(h, l.id)).length, 'no message was queued').toBe(before.messages);
  expect(await turnsOf(care.id, 'timer')).toEqual([{ trigger_kind: 'timer', status: 'blocked', code: 'ISA_CONSENT_EVIDENCE_MISSING', ai_run_id: null, message_id: null }]);
  const after = await careOf(l.id);
  expect({ awaiting: after.awaiting, ended: after.ended_at, paused: after.paused_at }).toEqual({ awaiting: false, ended: null, paused: null });
  // the cadence goes on: one later follow-up is pending
  const next = (await pendingFollowUps(care.id)).at(-1);
  expect(next).toBeDefined();
  expect(next!.payload.at).toBeGreaterThan(followUp!.payload.at!);
  // the consent arrives: the next follow-up asks the model once and its text goes out (dispatch checked it again)
  await grantInitiated(h, w.tenantId, l);
  await h.su.query(`DELETE FROM jobs WHERE id = $1`, [next!.id]);
  expect(await turn(next!.payload)).toEqual({ kind: 'done', code: 'QUEUED' });
  expect(w.ai.calls.length).toBe(before.calls + 1);
  await runIsa(h, w.tenantId, 1);
  expect((await aiMessages(h, l.id)).filter((m) => m.status === 'sent')).toHaveLength(2);
}));

it('R-ISA-9 R-ISA-20: a start for a person with no consent evidence and no message of their own reserves no model call and asks no provider; the turn is blocked ISA_CONSENT_EVIDENCE_MISSING and a follow-up is scheduled', () => initiatedDayNow(h, w.tenantId, openZone(), async () => {
  await fresh();
  const l = await isaLead(h, w.agents[0]!);
  const calls = w.ai.calls.length;
  expect((await startCare(w.agents[0]!, l.id)).status).toBe(200);
  await runIsa(h, w.tenantId, 1);
  const care = await careOf(l.id);
  expect(w.ai.calls.length, 'no provider call').toBe(calls);
  expect(await runsOf(care.id), 'no ai_runs row').toBe(0);
  expect(await aiMessages(h, l.id)).toEqual([]);
  expect(await turnsOf(care.id, 'start')).toEqual([{ trigger_kind: 'start', status: 'blocked', code: 'ISA_CONSENT_EVIDENCE_MISSING', ai_run_id: null, message_id: null }]);
  expect({ awaiting: care.awaiting, ended: care.ended_at, paused: care.paused_at }).toEqual({ awaiting: false, ended: null, paused: null });
  expect(await pendingFollowUps(care.id)).toHaveLength(1);
  // no message was written, so the thread shows nothing: the person's AI care panel must say why (the code the turn recorded)
  const panel = await call<{ lastDecision: { status: string; codes: string[] } | null }>(w.agents[0]!, 'GET', `/contacts/${l.id}/ai-isa`);
  expect(panel.status).toBe(200);
  expect(panel.body.lastDecision).toMatchObject({ status: 'blocked', codes: ['ISA_CONSENT_EVIDENCE_MISSING'] });
  // the person's own message is still answered: a reply needs no grant
  expect((await inboundSms(h, l.phone, w.mainNumber, 'Hi, is the house on Alder Row still for sale?')).statusCode).toBe(200);
  await runIsa(h, w.tenantId, 2);
  expect(w.ai.calls.length).toBe(calls + 1);
  expect((await aiMessages(h, l.id)).map((m) => m.status)).toEqual(['sent']);
}));

it('R-ISA-9: a start for a person with the consent on file is not held back: it asks the model once and its text goes out', () => initiatedDayNow(h, w.tenantId, openZone(), async () => {
  await fresh();
  const l = await isaLead(h, w.agents[0]!);
  await grantInitiated(h, w.tenantId, l);
  const calls = w.ai.calls.length;
  expect((await startCare(w.agents[0]!, l.id)).status).toBe(200);
  await runIsa(h, w.tenantId, 1);
  const care = await careOf(l.id);
  expect(w.ai.calls.length).toBe(calls + 1);
  expect(await runsOf(care.id)).toBe(1);
  expect((await aiMessages(h, l.id)).map((m) => m.status)).toEqual(['sent']);
  expect((await turnsOf(care.id, 'start')).map((t) => t.status)).toEqual(['sent']);
}));

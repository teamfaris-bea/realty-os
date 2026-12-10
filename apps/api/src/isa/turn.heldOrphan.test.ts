// A turn held at a daily model-call budget is never left without a job that resumes it (R-ISA-20, R-ISA-4; E904, E908;
// docs/AI_ISA.md §4.2 "Who resumes a held turn").
//   (a) the job that owns the held turn reads a newer inbound that needs no model call, sends the fixed line and
//       finishes: the held turn is handed to the resume job (the machine still awaits the model), or superseded (it no
//       longer does);
//   (b) the owner job finished or died some other way: the sweep hands the held turn to the resume job once its resume
//       time has passed; one resume job per care, and a second sweep adds nothing.
// Synthetic PostgreSQL, FakeIsaAi and the real worker; the next team-local day is modelled as in turn.hold.test.ts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withTenantTx } from '@realty/db';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { depsFromPlatform } from '../comms/runtime.js';
import { inboundSms } from '../comms/testing.js';
import { systemActor } from '../worker/systemActor.js';
import { sweepInTx } from './handlers.js';
import { budgetResumeSpreadMs } from './spend.js';
import { assignmentOf, type IsaLead, isaLead, isaWorld, type IsaWorld, runIsa, startCare } from './testing.js';
import { runTurn, STUCK_TURN_MS } from './turn.js';

let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => { await h?.close(); });

interface Care { w: IsaWorld; lead: IsaLead; assignmentId: string; epoch: number }

/** One person under live AI care whose start turn has run, with 12 model calls already recorded today (the person's limit). */
async function careAtLimit(): Promise<Care> {
  const w = await isaWorld(h);
  const lead = await isaLead(h, w.agents[0]!);
  expect((await startCare(w.agents[0]!, lead.id)).status).toBe(200);
  await runIsa(h, w.tenantId);
  await h.su.query(`DELETE FROM ai_runs WHERE tenant_id = $1`, [w.tenantId]);
  await h.su.query(`SET session_replication_role = replica; UPDATE ai_isa_assignments SET started_at = started_at - interval '2 hours' WHERE contact_id = '${lead.id}' AND ended_at IS NULL; SET session_replication_role = origin`);
  const a = (await assignmentOf(h, lead.id))!;
  await h.su.query(`INSERT INTO ai_runs (tenant_id,id,purpose,model,prompt_template_key,prompt_version,input_refs,status,input_tokens,output_tokens)
    SELECT $1,gen_random_uuid(),'ai_isa_turn','fake-isa-1','synthetic','test',jsonb_build_object('assignmentId',$2::text),'succeeded',7,3 FROM generate_series(1,12)`, [w.tenantId, a.id]);
  return { w, lead, assignmentId: a.id, epoch: a.epoch };
}
/** A text from the person, old enough to be past the debounce; no job is run. */
async function inbound(c: Care, body: string): Promise<void> {
  expect((await inboundSms(h, c.lead.phone, c.w.mainNumber, body)).statusCode).toBe(200);
  await h.su.query(`UPDATE conversations SET last_inbound_at = now() - interval '1 minute' WHERE contact_id = $1`, [c.lead.id]);
  await h.su.query(`UPDATE messages SET created_at = created_at - interval '15 minutes' WHERE contact_id = $1 AND direction = 'inbound'`, [c.lead.id]);
}
const rollover = (c: Care) => h.su.query(`UPDATE ai_runs SET created_at = created_at - interval '1 day' WHERE tenant_id = $1`, [c.w.tenantId]);
const inboundTurns = async (c: Care) => (await h.su.query<{ status: string; code: string | null; job: string | null }>(
  `SELECT status, decision->>'code' AS code, decision->>'job' AS job FROM ai_isa_turns WHERE assignment_id = $1 AND trigger_kind = 'inbound' ORDER BY seq`, [c.assignmentId])).rows;
const resumeJobs = async (c: Care) => (await h.su.query<{ status: string; run_at: Date; payload: Record<string, unknown> }>(
  `SELECT status, run_at, payload FROM jobs WHERE tenant_id = $1 AND dedupe_key = $2 AND status IN ('pending','running')`, [c.w.tenantId, `ai_isa.turn:${c.assignmentId}:${c.epoch}:budget`])).rows;
const awaitingModel = async (c: Care) => (await h.su.query<{ aw: boolean }>(`SELECT (machine->>'awaitingModel')::boolean AS aw FROM ai_isa_assignments WHERE id = $1`, [c.assignmentId])).rows[0]!.aw;
const outbound = async (c: Care) => (await h.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM messages WHERE contact_id = $1 AND direction = 'outbound'`, [c.lead.id])).rows[0]!.n;
const resetOf = async (c: Care) => (await h.su.query<{ at: Date }>(`SELECT (((now() AT TIME ZONE default_timezone)::date + 1)::timestamp AT TIME ZONE default_timezone) AS at FROM tenant_settings WHERE tenant_id = $1`, [c.w.tenantId])).rows[0]!.at;
/** The periodic sweep's body, once, without running anything it enqueues. */
async function sweepOnce(c: Care): Promise<void> {
  const actor = systemActor(c.w.tenantId as never, 'assistant');
  await withTenantTx(actor, (tx, now) => sweepInTx(tx, depsFromPlatform(h.app.platform), actor, now), { db: h.database });
}

it('E904 R-ISA-20: the job that owns a held turn reads a newer text that needs no model call (is this a real person?), sends the fixed line and finishes: the held turn is handed to one resume job, and the next day one model call answers', async () => {
  const c = await careAtLimit();
  const deps = depsFromPlatform(h.app.platform);
  const owner = () => runTurn(deps, c.w.tenantId, { assignmentId: c.assignmentId, trigger: 'inbound', epoch: c.epoch }, { jobId: 'job-owner' });
  await inbound(c, 'We want to buy a home near Sorrel Way this spring.');
  expect((await owner()).kind).toBe('retry');
  expect(await inboundTurns(c)).toEqual([{ status: 'deferred', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', job: 'job-owner' }]);
  const outBefore = await outbound(c);
  const callsBefore = c.w.ai.calls.length;
  // the owner runs again with the newer text: no model call is needed, the fixed line is queued and the job is done
  await inbound(c, 'Is this a real person?');
  expect(await owner()).toEqual({ kind: 'done', code: 'NO_MODEL' });
  expect(c.w.ai.calls.length).toBe(callsBefore);
  expect(await awaitingModel(c)).toBe(true);
  // the pending call is not left with a finished job: the resume job owns the held turn now, queued for the rollover
  expect((await inboundTurns(c))[0]).toEqual({ status: 'deferred', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', job: 'resume' });
  const jobs = await resumeJobs(c);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.payload).toMatchObject({ assignmentId: c.assignmentId, trigger: 'sweep', epoch: c.epoch, resume: true });
  expect(jobs[0]!.run_at.getTime()).toBe((await resetOf(c)).getTime() + budgetResumeSpreadMs(c.assignmentId));
  // the next day: every pending job runs once (the fixed line's dispatch, the texts' own jobs, the resume job)
  await rollover(c);
  await runIsa(h, c.w.tenantId, 1);
  expect(c.w.ai.calls.length).toBe(callsBefore + 1);
  expect(c.w.ai.calls.at(-1)!.user).toContain('Sorrel Way');
  expect(await awaitingModel(c)).toBe(false);
  expect((await inboundTurns(c)).map((t) => t.status)).not.toContain('deferred');
  // the fixed line and the model's reply
  expect(await outbound(c)).toBe(outBefore + 2);
  expect(await resumeJobs(c)).toEqual([]);
});

it('E904 R-ISA-20: a newer text that takes the conversation to a person (a pricing question: the holding line, no model call) supersedes the held turn: nothing waits for a call any more', async () => {
  const c = await careAtLimit();
  const deps = depsFromPlatform(h.app.platform);
  const owner = () => runTurn(deps, c.w.tenantId, { assignmentId: c.assignmentId, trigger: 'inbound', epoch: c.epoch }, { jobId: 'job-owner' });
  await inbound(c, 'We want to buy a home near Thistle Row this spring.');
  expect((await owner()).kind).toBe('retry');
  await inbound(c, 'What is my home worth?');
  expect(await owner()).toEqual({ kind: 'done', code: 'NO_MODEL' });
  expect(await awaitingModel(c)).toBe(false);
  expect((await inboundTurns(c))[0]).toMatchObject({ status: 'stale', code: 'ISA_SUPERSEDED_BY_NEWER_TURN' });
  expect((await inboundTurns(c)).map((t) => t.status)).not.toContain('deferred');
  expect(await resumeJobs(c)).toEqual([]);
});

/** A reply held today through the worker (its own job owns it and is parked), then the next day with that job gone. */
async function orphanedHold(body: string, job: 'dead' | 'succeeded'): Promise<Care & { ownerJob: string }> {
  const c = await careAtLimit();
  expect((await inboundSms(h, c.lead.phone, c.w.mainNumber, body)).statusCode).toBe(200);
  await runIsa(h, c.w.tenantId, 2);
  const held = await inboundTurns(c);
  expect(held).toEqual([{ status: 'deferred', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', job: expect.stringMatching(/^[0-9]+$/) }]);
  const ownerJob = held[0]!.job!;
  // the next team-local day, an hour after the turn's resume time; the job that owned it ran then and is gone
  await rollover(c);
  await h.su.query(`UPDATE ai_isa_turns SET not_before = now() - interval '1 hour' WHERE assignment_id = $1 AND status = 'deferred'`, [c.assignmentId]);
  await h.su.query(`UPDATE jobs SET status = $2, finished_at = now(), run_at = now() - interval '50 minutes' WHERE id = $1 AND status = 'pending'`, [ownerJob, job]);
  return { ...c, ownerJob };
}

it('E908 R-ISA-20: a held turn whose owner job died is handed to a resume job by the sweep once its resume time has passed, and that job makes the one model call', async () => {
  const c = await orphanedHold('We want to buy a home near Umber Close this spring.', 'dead');
  const callsBefore = c.w.ai.calls.length;
  const outBefore = await outbound(c);
  expect(await resumeJobs(c)).toEqual([]);
  await sweepOnce(c);
  expect(await inboundTurns(c)).toEqual([{ status: 'deferred', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', job: 'resume' }]);
  const jobs = await resumeJobs(c);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.payload).toMatchObject({ assignmentId: c.assignmentId, trigger: 'sweep', epoch: c.epoch, resume: true });
  await runIsa(h, c.w.tenantId, 1);
  expect(c.w.ai.calls.length).toBe(callsBefore + 1);
  expect(c.w.ai.calls.at(-1)!.user).toContain('Umber Close');
  expect(await outbound(c)).toBe(outBefore + 1);
  expect(await awaitingModel(c)).toBe(false);
  expect(await resumeJobs(c)).toEqual([]);
});

it('E908 R-ISA-20: one resume job per held turn: a second sweep adds nothing, and the day gets exactly one model call', async () => {
  const c = await orphanedHold('We want to buy a home near Vetch Lane this spring.', 'succeeded');
  const callsBefore = c.w.ai.calls.length;
  await sweepOnce(c);
  await sweepOnce(c);
  expect(await resumeJobs(c)).toHaveLength(1);
  expect((await h.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id = $1 AND kind = 'ai_isa.turn' AND payload->>'resume' = 'true'`, [c.w.tenantId])).rows[0]!.n).toBe(1);
  await runIsa(h, c.w.tenantId, 2);
  // a sweep after the turn was resumed has nothing to hand over
  await sweepOnce(c);
  expect(await resumeJobs(c)).toEqual([]);
  expect(c.w.ai.calls.length).toBe(callsBefore + 1);
  expect((await h.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id = $1 AND kind = 'ai_isa.turn' AND payload->>'resume' = 'true'`, [c.w.tenantId])).rows[0]!.n).toBe(1);
});

it('E908 R-ISA-20: the sweep leaves a held turn with its owner while the owner may still run: before the resume time, inside the 8 minutes after it, and while the owner job is scheduled for later', async () => {
  const c = await careAtLimit();
  expect((await inboundSms(h, c.lead.phone, c.w.mainNumber, 'We want to buy a home near Willow Fold this spring.')).statusCode).toBe(200);
  await runIsa(h, c.w.tenantId, 2);
  const ownerJob = (await inboundTurns(c))[0]!.job!;
  expect(ownerJob).toMatch(/^[0-9]+$/);
  const untouched = async () => {
    await sweepOnce(c);
    expect(await inboundTurns(c)).toEqual([{ status: 'deferred', code: 'ISA_MODEL_PERSON_DAILY_LIMIT', job: ownerJob }]);
    expect(await resumeJobs(c)).toEqual([]);
  };
  // held today: the resume time (tomorrow) has not come
  await untouched();
  // the resume time passed a minute ago: the owner job has 8 minutes (STUCK_TURN_MS) to run first
  expect(STUCK_TURN_MS).toBe(8 * 60_000);
  await h.su.query(`UPDATE ai_isa_turns SET not_before = now() - make_interval(secs => $2::int) WHERE assignment_id = $1 AND status = 'deferred'`, [c.assignmentId, Math.ceil(budgetResumeSpreadMs(c.assignmentId) / 1000) + 60]);
  await h.su.query(`UPDATE jobs SET run_at = now() - interval '1 minute' WHERE id = $1`, [ownerJob]);
  await untouched();
  // long past the resume time, but the owner job is pending for later (it was put off): it is still the one that resumes
  await h.su.query(`UPDATE ai_isa_turns SET not_before = now() - interval '2 hours' WHERE assignment_id = $1 AND status = 'deferred'`, [c.assignmentId]);
  await h.su.query(`UPDATE jobs SET run_at = now() + interval '10 minutes' WHERE id = $1`, [ownerJob]);
  await untouched();
});

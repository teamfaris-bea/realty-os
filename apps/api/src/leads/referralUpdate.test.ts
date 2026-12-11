// The day-five referral update reminder over real Postgres (DATA_MODEL R-LSRC-11, E1269 to E1273). A referral is an
// inquiry of a lead source whose kind the Owner set to "referral" (lead_sources.kind, a field main already stores):
// no vendor label, no sender-domain list. Leads arrive through the real intake and the real lead email path; notes,
// logged activity, texts and calls go through the real routes (fake providers); the automatic reply comes from the
// real first-response job. The superuser pool only reads state back, moves clocks (an inquiry that arrived five
// days ago) and writes the two rows with no short application path here (a provider failure, an answered inbound
// call). The job opens a task and nothing else: it never sends, drafts or notifies. Invented people and sources only.
import { DAY_MS, HOUR_MS, type Instant, addLocalDays, ianaZone, instant, localDate, localDateOf, localTime, resolveLocal, startOfLocalDay, zone } from '@realty/core/foundation';
import { TASK_LOOKAHEAD_MS, taskDeadline } from '@realty/core/priority';
import { withTenantTx } from '@realty/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TeamQueueView, teamQueue } from '../accountability/teamQueue.js';
import { freshReauth } from '../admin/testing.js';
import { type AssistantWorld, approvedPlaybook, assistantWorld, call, grantConsent, randomPhone, runJobs } from '../assistant/testing.js';
import { type ApiHarness, type TestClient, createApiHarness } from '../auth/testHarness.js';
import { sendText } from '../comms/testing.js';
import { contactsWith, enableInbox, labelledBody, leadAddress, outcomeOf, postLeadEmail } from '../leadEmail/testing.js';
import { systemActor } from '../worker/systemActor.js';
import { feedOf } from '../workspace/testing.js';
import { leadsHandlers } from './handlers.js';
import { REFERRAL_TASK_TITLE, REFERRAL_UPDATE_JOB, referralTaskDueAt, referralTaskNotes, referralUpdateTaskId, remindReferralUpdates } from './referralUpdate.js';
import * as referralRepo from './repos/referralUpdate.js';
import { command, contactState, leadsWorld, postIntake } from './testing.js';

let h: ApiHarness;
let w: AssistantWorld;
let referral: { id: string; token: string };
let inbox: string;
const FR = ['assistant.first_response', 'comms.dispatch'];

/** One run of the job for a team. `now` is the run's own instant (the transaction's clock, the one the job was given). */
const remind = (tenantId = w.tenantId) => withTenantTx(systemActor(tenantId, 'worker'), async (tx, now) => ({ now, ...(await remindReferralUpdates(tx, now)) }), { db: h.database });

interface TaskRow {
  id: string;
  title: string;
  notes: string | null;
  status: string;
  kind: string;
  assignee_user_id: string;
  created_by_kind: string;
  created_by_user_id: string | null;
  due_at: Date | null;
  due_all_day: boolean;
  due_tz: string | null;
}
/** The tasks the system opened for a person (nobody else opens a task in this file). */
const tasksOf = async (contactId: string) =>
  (await h.su.query<TaskRow>(`SELECT id, title, notes, status, kind, assignee_user_id, created_by_kind, created_by_user_id, due_at, due_all_day, due_tz FROM tasks WHERE contact_id = $1 AND created_by_kind = 'system' ORDER BY created_at, id`, [contactId])).rows;

/** The team queue's overdue follow-ups about one person: [row key, why]. */
const overdueOf = (q: TeamQueueView, contactId: string) =>
  q.groups.find((g) => g.key === 'overdue_follow_up')!.rows.filter((r) => r.contact.id === contactId).map((r) => [r.key, r.why]);
/** The team queue the Owner gets from the real route, now. */
async function queueNow(): Promise<TeamQueueView> {
  const r = await call<TeamQueueView>(w.owner, 'GET', '/team/queue');
  if (r.status !== 200) throw new Error(`team queue: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
/** Clock fixture: the same read-only team queue, as the Owner, at another moment (nothing here can wait a day). */
const queueAt = (now: Instant) => withTenantTx(w.owner.actor(), (tx) => teamQueue(tx, now), { db: h.database });

/** The agent the lead was offered to accepts it: the person now has an owner. */
async function accept(contactId: string, agents: TestClient[] = w.agents): Promise<TestClient> {
  const c = await contactState(h, contactId);
  const owner = agents.find((a) => a.userId === c.offered_to_user_id);
  if (!owner || !c.offer_id) throw new Error(`lead not offered: ${c.ownership_state}`);
  const r = await command(owner, contactId, 'accept', { offerId: c.offer_id });
  if (r.status !== 200) throw new Error(`accept: ${r.status} ${JSON.stringify(r.body)}`);
  return owner;
}

/** One inquiry through the real intake of a source. */
async function arrive(token: string, body: Record<string, unknown> = {}): Promise<{ contactId: string; inquiryId: string; outcome: string; phone: string }> {
  const phone = (body.phones as string[] | undefined)?.[0] ?? randomPhone();
  const r = await postIntake(h, token, { inquiryType: 'buy', fullName: 'Rae Fenn', phones: [phone], ...body });
  if (r.statusCode !== 201 && r.statusCode !== 200) throw new Error(`intake: ${r.statusCode} ${r.body}`);
  const b = JSON.parse(r.body) as { contactId: string; inquiryId: string; outcome: string };
  return { ...b, phone };
}

/** A referral somebody accepted: an owned person whose newest inquiry is of the referral source. */
async function referralLead(body: Record<string, unknown> = {}): Promise<{ contactId: string; inquiryId: string; owner: TestClient; phone: string }> {
  const a = await arrive(referral.token, body);
  return { ...a, owner: await accept(a.contactId) };
}

/** Clock fixture: this inquiry arrived that long ago (no application path ages a row). */
const arrivedAgo = (inquiryId: string, interval: string) =>
  h.su.query(`UPDATE lead_inquiries SET received_at = received_at - $2::interval, created_at = created_at - $2::interval WHERE id = $1`, [inquiryId, interval]);
const DAY_5 = '5 days 1 minute';

/** What the job must never write: a message, a draft, a notification, a feed row. */
const sideEffects = async (tenantId: string) =>
  (await h.su.query(
    `SELECT (SELECT count(*)::int FROM messages WHERE tenant_id = $1) AS messages, (SELECT count(*)::int FROM assistant_actions WHERE tenant_id = $1) AS drafts,
            (SELECT count(*)::int FROM notifications WHERE tenant_id = $1) AS notifications, (SELECT count(*)::int FROM priority_feed_items WHERE tenant_id = $1) AS feed,
            (SELECT count(*)::int FROM jobs WHERE tenant_id = $1) AS jobs, (SELECT count(*)::int FROM notes WHERE tenant_id = $1) AS notes`,
    [tenantId],
  )).rows[0];

beforeAll(async () => {
  h = await createApiHarness({ logLevel: 'error' });
  w = await assistantWorld(h, { agents: 2 });
  await approvedPlaybook(w.owner, { templateKey: 'new_lead_response' });
  // the two agents take every lead of this file, none contacted (the default cap of 5 would send later ones to the pond)
  const s = await call<{ settings: { version: number } }>(w.owner, 'GET', '/settings');
  const cap = await call(w.owner, 'PATCH', '/settings', { version: s.body.settings.version, uncontactedCapacityCap: 50 });
  if (cap.status !== 200) throw new Error(`settings: ${cap.status} ${JSON.stringify(cap.body)}`);
  // a call needs the agent's verified alert phone (the bridge)
  for (const agent of w.agents) {
    const ch = await agent.post('/api/me/alert-phone', { phone: randomPhone() });
    const code = h.providers.telephony.verificationCodes.at(-1)!.code;
    const v = await agent.post('/api/me/alert-phone/verify', { challenge: (ch.json() as { challenge: string }).challenge, code });
    if (v.statusCode !== 200) throw new Error(`alert phone: ${v.statusCode} ${v.body}`);
  }
  // the Owner's own label: a lead source of kind "referral", with a lead email address of its own
  await freshReauth(h, w.owner);
  const src = await call<{ source: { id: string }; ingestToken: string }>(w.owner, 'POST', '/lead-sources', { name: 'Relocation desk referrals', kind: 'referral' });
  if (src.status !== 201) throw new Error(`lead source: ${src.status} ${JSON.stringify(src.body)}`);
  referral = { id: src.body.source.id, token: src.body.ingestToken };
  inbox = (await enableInbox(h, w.owner, referral.id)).address!;
}, 240_000);
afterAll(async () => {
  await h?.close();
});

describe('R-LSRC-11 the day-five referral update reminder', () => {
  it('R-LSRC-11 E1269: nothing on day four; on day five ONE open task for the owner, in these words; a second run adds nothing; nothing is sent, drafted or notified and the job writes no feed row (the feed cards the task itself when its due day comes)', async () => {
    const lead = await referralLead({ fullName: 'Rae Fenn' });
    await arrivedAgo(lead.inquiryId, '4 days 23 hours');
    await remind();
    expect(await tasksOf(lead.contactId)).toEqual([]);

    await arrivedAgo(lead.inquiryId, '2 hours');
    const before = await sideEffects(w.tenantId);
    const first = await remind();
    expect(first.opened).toBeGreaterThanOrEqual(1);
    const tasks = await tasksOf(lead.contactId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: referralUpdateTaskId(lead.inquiryId), status: 'open', kind: 'follow_up', assignee_user_id: lead.owner.userId, created_by_kind: 'system', created_by_user_id: null });
    expect(tasks[0]!.title).toBe('Update this referral');
    // what was checked (a member's note, message or call since the arrival) and the whole days since the arrival;
    // no claim about what any referral source expects
    expect(tasks[0]!.notes).toBe(
      'No note, message or call by a member of your team is dated in the 5 days after this referral arrived. Automatic replies and messages that failed to send are not counted. If this source has its own rule for updates, check it. Logging here does not notify anyone outside your team. This reminder sent nothing to the client.',
    );
    expect([REFERRAL_TASK_TITLE, referralTaskNotes(5)]).toEqual([tasks[0]!.title, tasks[0]!.notes]);
    // never due at once: an all-day task of a later day (which day, and what the team queue says, is the next test)
    expect(tasks[0]!.due_all_day).toBe(true);
    expect(tasks[0]!.due_at!.getTime()).toBeGreaterThan(first.now); // the run's own instant, not this test's clock
    // the job wrote the task and nothing else
    expect(await sideEffects(w.tenantId)).toEqual(before);

    // run again (the next hour, a duplicate delivery): still one task
    await remind();
    await remind();
    expect(await tasksOf(lead.contactId)).toHaveLength(1);

    // the job needs no card of its own: the feed cards a task itself, from 24 hours before its deadline (core
    // TASK_LOOKAHEAD_MS). The deadline is the end of the next local day, so right after the run there is no card
    // yet. The one exception is a run in the last hour before a 23-hour local day, when that deadline is already
    // less than 24 hours off. So, at whatever hour this runs: no card, unless the deadline of the stored row was
    // within the look-ahead at an instant the feed's clock (the database's) had not yet passed when it read
    const cards = async () => (await feedOf(lead.owner)).all.filter((c) => c.contact?.id === lead.contactId && c.subjectId === tasks[0]!.id);
    const deadline = taskDeadline({ dueAt: instant(tasks[0]!.due_at!.getTime()), dueAllDay: tasks[0]!.due_all_day, dueTz: zone(tasks[0]!.due_tz!) })!;
    const shown = await cards();
    const afterRead = (await h.su.query<{ t: Date }>('SELECT clock_timestamp() AS t')).rows[0]!.t.getTime();
    expect(shown).toEqual(deadline - afterRead > TASK_LOOKAHEAD_MS ? [] : expect.any(Array));
    // clock fixture: the due day has come. The same all-day task, moved to the local day that holds the moment 12
    // hours ago: today, or the day that has just ended. Either way its deadline is at most 13 hours off (or just
    // past), inside the look-ahead at any hour of any day. One card, with the task's own title
    await h.su.query(`UPDATE tasks SET due_at = clock_timestamp() - interval '12 hours' WHERE id = $1`, [tasks[0]!.id]);
    expect((await cards()).map((c) => [c.itemType, c.task?.title])).toEqual([['task_due', 'Update this referral']]);

    // it is a registered periodic job of the team's worker, once an hour
    expect(leadsHandlers.find((x) => x.kind === REFERRAL_UPDATE_JOB.kind)).toMatchObject({ queue: 'default', every: { ms: 60 * 60_000 }, periodicPayload: {} });
  });

  it('R-LSRC-11 E1269: the task is an all-day task due on the team-local day after the run, so the team queue does not list it as past due right after the run or at any time on its due day; it does once that day has ended', async () => {
    const lead = await referralLead({ fullName: 'Ida Marsh' });
    await arrivedAgo(lead.inquiryId, DAY_5);
    const run = await remind();
    const [task] = await tasksOf(lead.contactId);
    expect(task).toMatchObject({ id: referralUpdateTaskId(lead.inquiryId), status: 'open', title: 'Update this referral' });

    // a manager opening the team queue right after the run does not see the owner as late (true at any hour: the
    // deadline is at least 23 hours after the run, see below)
    expect(overdueOf(await queueNow(), lead.contactId)).toEqual([]);

    // Everything from here is derived from the run's own instant (run.now, the clock the job was given) and from
    // the stored row, never from this test's wall clock: a local midnight between two reads cannot change it.
    // All-day, in the team's own zone
    const tzName = (await h.su.query<{ z: string }>('SELECT default_timezone AS z FROM tenant_settings WHERE tenant_id = $1', [w.tenantId])).rows[0]!.z;
    const z = zone(tzName);
    expect([task!.due_all_day, task!.due_tz]).toEqual([true, tzName]);
    const dueAt = instant(task!.due_at!.getTime());
    // the stored due instant is the pure function of the run's instant (the next test covers that function with a
    // fixed clock: 23:30, just after midnight, a 23-hour and a 25-hour day) ...
    expect(dueAt).toBe(referralTaskDueAt(run.now, z));
    // ... which is on the calendar day after the day of the run
    expect(localDateOf(dueAt, z)).toBe(localDateOf(addLocalDays(startOfLocalDay(run.now, z), 1, z), z));
    // the due day of the stored row: its start, and its end as the feed and the team queue read it (the deadline)
    const dueDayStart = startOfLocalDay(dueAt, z);
    const dueDayEnd = taskDeadline({ dueAt, dueAllDay: task!.due_all_day, dueTz: zone(task!.due_tz!) })!;
    expect(localDateOf(instant(dueDayEnd - 1), z)).toBe(localDateOf(dueAt, z));
    // the owner has the whole due day: it starts after the run, so the deadline is at least 23 hours after the run.
    // 23, not 24: the due day is 23 hours long when the clocks go forward on it, and a run can be in the last
    // minute before it
    expect(dueDayStart).toBeGreaterThan(run.now);
    expect(dueDayEnd - run.now).toBeGreaterThanOrEqual(23 * HOUR_MS);

    // not past due at the run's own instant, at the start of its due day, at the stored due instant, or in that day's last moment
    for (const at of [run.now, dueDayStart, dueAt, instant(dueDayEnd - 1)]) expect(overdueOf(await queueAt(at), lead.contactId)).toEqual([]);
    // past due once that day has ended in the team's zone
    const name = (await h.su.query<{ display_name: string }>('SELECT display_name FROM users WHERE id = $1', [lead.owner.userId])).rows[0]!.display_name;
    expect(overdueOf(await queueAt(dueDayEnd), lead.contactId).map((r) => r[0])).toEqual([`task:${task!.id}`]);
    expect(overdueOf(await queueAt(instant(dueDayEnd + 2 * 3600_000)), lead.contactId)).toEqual([[`task:${task!.id}`, `Follow-up “Update this referral” was due 2 h ago. Assigned to ${name}.`]]);
  });

  it('R-LSRC-11 E1269: the due day is the team-local calendar day after the run: at 23:30 on a Tuesday it is Wednesday, past due only once Wednesday has ended; the same just after midnight and across a clock change', () => {
    // [team zone, local day and time of the run, the due day, the day whose start is the deadline]
    const cases: [string, string, string, string, string][] = [
      ['America/Chicago', '2026-03-03', '23:30', '2026-03-04', '2026-03-05'], // a Tuesday night
      ['America/Chicago', '2026-03-04', '00:05', '2026-03-05', '2026-03-06'], // just after midnight
      ['America/Chicago', '2026-03-07', '23:30', '2026-03-08', '2026-03-09'], // the due day has 23 hours
      ['America/Chicago', '2026-10-31', '12:00', '2026-11-01', '2026-11-02'], // the due day has 25 hours
      ['Pacific/Auckland', '2026-06-30', '08:00', '2026-07-01', '2026-07-02'], // a day ahead of UTC
      ['UTC', '2026-12-31', '23:59', '2027-01-01', '2027-01-02'],
    ];
    for (const [tz, day, time, due, after] of cases) {
      const z = zone(tz);
      const now = resolveLocal(localDate(day), localTime(time), z, 'earlier');
      const dueAt = referralTaskDueAt(now, z);
      expect([tz, day, localDateOf(dueAt, z)]).toEqual([tz, day, due]);
      // the deadline the feed and the team queue read for an all-day task: the end of that local day
      const deadline = taskDeadline({ dueAt, dueAllDay: true, dueTz: z })!;
      expect([tz, day, deadline]).toEqual([tz, day, resolveLocal(localDate(after), localTime('00:00'), z, 'earlier')]);
      // not past due a minute after the run, nor in the last moment of the due day
      expect(deadline).toBeGreaterThan(now + 60_000);
      expect(localDateOf(instant(deadline - 1), z)).toBe(due);
    }
  });

  it('R-LSRC-11 E1269: a team whose stored time zone is one Postgres accepts and the JavaScript runtime does not (an abbreviation, a POSIX form, written outside the API) still gets its reminder: all-day in UTC, due the next UTC calendar day; the job still writes only the task, and a team with a zone of its own keeps it', async () => {
    const team = await leadsWorld(h, { agents: 1 });
    const src = await call<{ source: { id: string }; ingestToken: string }>(team.owner, 'POST', '/lead-sources', { name: 'Odd zone referrals', kind: 'referral' });
    expect(src.status).toBe(201);
    // both leads arrive and are accepted while the team's zone is still an ordinary one
    const leads: { contactId: string; inquiryId: string; owner: TestClient }[] = [];
    for (const fullName of ['Ona Brandt', 'Pim Calder']) {
      const a = await arrive(src.body.ingestToken, { fullName });
      leads.push({ contactId: a.contactId, inquiryId: a.inquiryId, owner: await accept(a.contactId, team.agents) });
    }
    const utc = zone('UTC');
    for (const [i, stored] of ['AKST', '<+03>-3'].entries()) {
      const lead = leads[i]!;
      await arrivedAgo(lead.inquiryId, DAY_5);
      // fixture: a plain UPDATE on the superuser pool, as a script outside the API would write it. The table's zone
      // trigger (tenant_settings_guard) runs and lets the value through, because Postgres itself can use it
      await h.su.query('UPDATE tenant_settings SET default_timezone = $2 WHERE tenant_id = $1', [team.tenantId, stored]);
      expect((await h.su.query('SELECT default_timezone AS z, (now() AT TIME ZONE default_timezone) IS NOT NULL AS usable FROM tenant_settings WHERE tenant_id = $1', [team.tenantId])).rows).toEqual([{ z: stored, usable: true }]);
      // ... and the JavaScript runtime cannot
      expect(ianaZone(stored)).toBeNull();

      const before = await sideEffects(team.tenantId);
      const run = await remind(team.tenantId);
      expect([stored, run.opened]).toEqual([stored, 1]);
      const tasks = await tasksOf(lead.contactId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ id: referralUpdateTaskId(lead.inquiryId), status: 'open', title: 'Update this referral', assignee_user_id: lead.owner.userId, due_all_day: true, due_tz: 'UTC' });
      expect(lead.owner.userId).toEqual(expect.any(String));
      // due the UTC calendar day after the run's own instant (nothing here reads the wall clock)
      expect(tasks[0]!.due_at!.getTime()).toBe(referralTaskDueAt(run.now, utc));
      expect(localDateOf(instant(tasks[0]!.due_at!.getTime()), utc)).toBe(new Date(Math.floor(run.now / DAY_MS) * DAY_MS + DAY_MS).toISOString().slice(0, 10));
      // the job wrote the task and nothing else
      expect(await sideEffects(team.tenantId)).toEqual(before);
    }

    // a team whose zone the runtime knows is not moved to UTC by any of this: its task carries its own zone
    const own = await referralLead({ fullName: 'Quin Darrow' });
    await arrivedAgo(own.inquiryId, DAY_5);
    await remind();
    const ownZone = (await h.su.query<{ z: string }>('SELECT default_timezone AS z FROM tenant_settings WHERE tenant_id = $1', [w.tenantId])).rows[0]!.z;
    expect(ianaZone(ownZone)).not.toBeNull();
    expect((await tasksOf(own.contactId)).map((t) => [t.due_all_day, t.due_tz])).toEqual([[true, ownZone]]);
  });

  it('R-LSRC-11 E1270: a human update since the referral arrived means no task: a person\'s note, a logged call, a person\'s text, a person\'s call, or the lead\'s own call that a person answered', async () => {
    const noted = await referralLead({ fullName: 'Sol Ibarra' });
    const logged = await referralLead({ fullName: 'Tam Okoro' });
    const texted = await referralLead({ fullName: 'Uma Vance' });
    const called = await referralLead({ fullName: 'Vic Arroyo' });
    const answered = await referralLead({ fullName: 'Wren Castel' });
    const silent = await referralLead({ fullName: 'Xan Delmar' });
    for (const lead of [noted, logged, texted, called, answered, silent]) await arrivedAgo(lead.inquiryId, DAY_5);

    expect((await call(noted.owner, 'POST', `/contacts/${noted.contactId}/notes`, { body: 'Spoke with the relocation desk; touring Saturday.' })).status).toBe(201);
    expect((await call(logged.owner, 'POST', `/contacts/${logged.contactId}/activities`, { kind: 'call', direction: 'outbound', at: new Date(Date.now() - 3600_000).toISOString(), outcome: 'connected', body: 'Called from my own phone.' })).status).toBe(201);
    await grantConsent(texted.owner, texted.contactId, 'sms');
    expect((await sendText(texted.owner, texted.contactId, 'Hi, this is your agent. When is a good time to talk?')).body.result).toBe('sent');
    const dial = await call<{ result: string }>(called.owner, 'POST', `/contacts/${called.contactId}/calls`, {});
    expect([dial.status, dial.body.result]).toEqual([200, 'dialing']);
    // the lead rang the team and a person picked up. Fixture: the row a tracked-number call writes, made here from a
    // dialed call of the same person (an inbound call of the client, answered, handled by a person)
    const dial2 = await call<{ result: string }>(answered.owner, 'POST', `/contacts/${answered.contactId}/calls`, {});
    expect([dial2.status, dial2.body.result]).toEqual([200, 'dialing']);
    await h.su.query(`UPDATE calls SET direction = 'inbound', initiator = 'client', handled_by = 'human', answered_at = started_at + interval '5 seconds' WHERE contact_id = $1`, [answered.contactId]);
    expect((await h.su.query(`SELECT direction, initiator, handled_by, answered_at IS NOT NULL AS answered FROM calls WHERE contact_id = $1`, [answered.contactId])).rows).toEqual([
      { direction: 'inbound', initiator: 'client', handled_by: 'human', answered: true },
    ]);

    await remind();
    for (const lead of [noted, logged, texted, called, answered]) expect(await tasksOf(lead.contactId)).toEqual([]);
    // the one nobody updated has its task
    expect((await tasksOf(silent.contactId)).map((t) => t.title)).toEqual(['Update this referral']);
  });

  it('R-LSRC-11 R-LEM-13 E1271: what is NOT an update: the automated first reply, the lead email\'s own system note, a person\'s text the provider reports as failed, and an update older than the newest referral inquiry', async () => {
    // (a) the automatic reply went out; nobody did anything
    const auto = await referralLead({ fullName: 'Yara Blume' });
    await runJobs(h, w.tenantId, FR);
    expect((await h.su.query(`SELECT initiator, status FROM messages WHERE contact_id = $1 AND direction = 'outbound'`, [auto.contactId])).rows).toEqual([{ initiator: 'assistant', status: 'sent' }]);
    await arrivedAgo(auto.inquiryId, DAY_5);

    // (b) the referral came by lead email: the person carries the system note of that email, which nobody wrote
    const email = leadAddress();
    const mail = { to: inbox, from: 'Zillow Leads <leads@zillow.com>', dkim: [{ domain: 'zillow.com', result: 'pass' }], text: labelledBody({ name: 'Zed Morrow', email, phone: randomPhone(), property: '4 Alder Way', message: 'Moving in June.' }) };
    expect(outcomeOf(await postLeadEmail(h, mail))).toBe('lead_created');
    const [mailed] = await contactsWith(h, w.tenantId, email);
    const mailedOwner = await accept(mailed!);
    const mailedInquiry = (await h.su.query<{ id: string; lead_source_id: string }>('SELECT id, lead_source_id FROM lead_inquiries WHERE contact_id = $1', [mailed])).rows;
    expect(mailedInquiry).toEqual([{ id: expect.any(String), lead_source_id: referral.id }]);
    expect((await h.su.query(`SELECT source, author_user_id FROM notes WHERE contact_id = $1`, [mailed])).rows).toEqual([{ source: 'lead_email', author_user_id: null }]);
    await arrivedAgo(mailedInquiry[0]!.id, DAY_5);

    // (c) a person's text that did not reach the client (provider fixture: the status a failure report leaves)
    const failed = await referralLead({ fullName: 'Abe Linden' });
    await arrivedAgo(failed.inquiryId, DAY_5);
    await grantConsent(failed.owner, failed.contactId, 'sms');
    expect((await sendText(failed.owner, failed.contactId, 'Hello, are you still looking?')).body.result).toBe('sent');
    await h.su.query(`UPDATE messages SET status = 'failed' WHERE contact_id = $1 AND initiator = 'human'`, [failed.contactId]);

    // (d) the agent logged a call six days ago, after the first referral; the program then sent the person again
    const again = await referralLead({ fullName: 'Bea Corwin' });
    await arrivedAgo(again.inquiryId, '12 days');
    expect((await call(again.owner, 'POST', `/contacts/${again.contactId}/activities`, { kind: 'call', direction: 'outbound', at: new Date(Date.now() - 6 * 86_400_000).toISOString(), outcome: 'connected' })).status).toBe(201);
    const second = await arrive(referral.token, { fullName: 'Bea Corwin', phones: [again.phone] });
    expect([second.contactId, second.outcome]).toEqual([again.contactId, 'reinquiry']); // an owned person keeps their owner (R-OWN-20)
    await arrivedAgo(second.inquiryId, DAY_5);

    await remind();
    expect((await tasksOf(auto.contactId)).map((t) => [t.id, t.assignee_user_id])).toEqual([[referralUpdateTaskId(auto.inquiryId), auto.owner.userId]]);
    expect((await tasksOf(mailed!)).map((t) => [t.id, t.assignee_user_id])).toEqual([[referralUpdateTaskId(mailedInquiry[0]!.id), mailedOwner.userId]]);
    expect((await tasksOf(failed.contactId)).map((t) => t.id)).toEqual([referralUpdateTaskId(failed.inquiryId)]);
    // the task is for the NEWEST referral inquiry
    expect((await tasksOf(again.contactId)).map((t) => t.id)).toEqual([referralUpdateTaskId(second.inquiryId)]);
  });

  it('R-LSRC-11 E1271: the words say what was checked and the real time since the referral arrived: 12 days for a referral the job first sees on day 12, not 5; an appointment booked on day 2 is not a note, message or call, so the task is opened and its words are true; a call entered after the arrival but dated before it does not stop the task, and the words (none "is dated" in those days) are true of it; no sentence says what a referral source expects', async () => {
    // (a) the job first sees this referral 12 days after it arrived (the first run after a release, an owner given late)
    const late = await referralLead({ fullName: 'Jo Carrick' });
    await arrivedAgo(late.inquiryId, '12 days 3 hours');

    // (b) the agent booked an appointment on day 2 and wrote nothing down
    const booked = await referralLead({ fullName: 'Kit Marlowe' });
    await arrivedAgo(booked.inquiryId, '6 days 23 hours');
    const appt = await call<{ appointment: { id: string } }>(booked.owner, 'POST', '/appointments', { kind: 'consult', startsAt: new Date(Date.now() + 86_400_000).toISOString(), endsAt: new Date(Date.now() + 90_000_000).toISOString(), contactId: booked.contactId });
    expect(appt.status).toBe(201);
    await h.su.query(`UPDATE appointments SET created_at = created_at - interval '4 days 23 hours' WHERE id = $1`, [appt.body.appointment.id]); // clock fixture: booked on day 2
    // booking wrote no note, message or call of a person, so the words below are true of this person
    expect((await h.su.query(
      `SELECT (SELECT count(*)::int FROM notes WHERE contact_id = $1 AND author_user_id IS NOT NULL) AS notes,
              (SELECT count(*)::int FROM messages WHERE contact_id = $1 AND initiator = 'human') AS messages, (SELECT count(*)::int FROM calls WHERE contact_id = $1) AS calls`,
      [booked.contactId],
    )).rows).toEqual([{ notes: 0, messages: 0, calls: 0 }]);

    // (c) after the referral arrived, the agent enters a call that happened eight days ago, before it. The job counts
    // a logged activity by the time it is dated, so the task is opened: the words must not say nothing "was logged"
    const backdated = await referralLead({ fullName: 'Lia Soren' });
    await arrivedAgo(backdated.inquiryId, '6 days 23 hours');
    expect((await call(backdated.owner, 'POST', `/contacts/${backdated.contactId}/activities`, { kind: 'call', direction: 'outbound', at: new Date(Date.now() - 8 * DAY_MS).toISOString(), outcome: 'connected' })).status).toBe(201);
    // entered after the arrival, dated before it
    expect((await h.su.query(
      `SELECT n.source, n.created_at >= i.received_at AS entered_after, n.activity_at < i.received_at AS dated_before
         FROM notes n JOIN lead_inquiries i ON i.id = $2 WHERE n.contact_id = $1 AND n.author_user_id IS NOT NULL`,
      [backdated.contactId, backdated.inquiryId],
    )).rows).toEqual([{ source: 'logged_activity', entered_after: true, dated_before: true }]);

    await remind();
    expect((await tasksOf(backdated.contactId)).map((t) => [t.id, t.title, t.notes])).toEqual([[
      referralUpdateTaskId(backdated.inquiryId),
      'Update this referral',
      'No note, message or call by a member of your team is dated in the 6 days after this referral arrived. Automatic replies and messages that failed to send are not counted. If this source has its own rule for updates, check it. Logging here does not notify anyone outside your team. This reminder sent nothing to the client.',
    ]]);
    expect((await tasksOf(late.contactId)).map((t) => [t.id, t.title, t.notes])).toEqual([[
      referralUpdateTaskId(late.inquiryId),
      'Update this referral',
      'No note, message or call by a member of your team is dated in the 12 days after this referral arrived. Automatic replies and messages that failed to send are not counted. If this source has its own rule for updates, check it. Logging here does not notify anyone outside your team. This reminder sent nothing to the client.',
    ]]);
    expect((await tasksOf(booked.contactId)).map((t) => [t.id, t.title, t.notes])).toEqual([[
      referralUpdateTaskId(booked.inquiryId),
      'Update this referral',
      'No note, message or call by a member of your team is dated in the 6 days after this referral arrived. Automatic replies and messages that failed to send are not counted. If this source has its own rule for updates, check it. Logging here does not notify anyone outside your team. This reminder sent nothing to the client.',
    ]]);
    // the words of every day count: whole days, never a claim about what a referral source or a program expects or does
    for (const days of [1, 5, 19]) {
      const words = referralTaskNotes(days);
      expect(words).toContain(days === 1 ? 'is dated in the 1 day after this referral arrived' : `is dated in the ${days} days after this referral arrived`);
      expect(words).not.toContain('was logged');
      expect(words).not.toMatch(/program|expect|regular updates|in 5 days/i);
    }
  });

  it('R-LSRC-11 E1272: one open task per person, not per inquiry: a second referral inquiry adds none while the first task is open (even renamed); once it is done the newer inquiry gets its own; one inquiry never gets a second task', async () => {
    const lead = await referralLead({ fullName: 'Cal Dorsey' });
    await arrivedAgo(lead.inquiryId, '9 days');
    await remind();
    const [t1] = await tasksOf(lead.contactId);
    expect(t1).toMatchObject({ id: referralUpdateTaskId(lead.inquiryId), status: 'open' });

    // the program sends the same person again; five days pass with no update
    const second = await arrive(referral.token, { fullName: 'Cal Dorsey', phones: [lead.phone] });
    expect([second.contactId, second.outcome]).toEqual([lead.contactId, 'reinquiry']);
    await arrivedAgo(second.inquiryId, DAY_5);
    await remind();
    expect((await tasksOf(lead.contactId)).map((t) => t.id)).toEqual([t1!.id]);
    // the agent renames the open task: it is still the person's open referral task
    expect((await call(lead.owner, 'PATCH', `/tasks/${t1!.id}`, { title: 'Send the program its update' })).status).toBe(200);
    await remind();
    expect((await tasksOf(lead.contactId)).map((t) => t.id)).toEqual([t1!.id]);

    // the agent finishes it without logging anything: the newer inquiry is still without an update, and gets its own task
    expect((await call(lead.owner, 'PATCH', `/tasks/${t1!.id}`, { status: 'done' })).status).toBe(200);
    await remind();
    expect((await tasksOf(lead.contactId)).map((t) => [t.id, t.status])).toEqual([[t1!.id, 'done'], [referralUpdateTaskId(second.inquiryId), 'open']]);

    // finished too: neither inquiry is ever reminded twice
    expect((await call(lead.owner, 'PATCH', `/tasks/${referralUpdateTaskId(second.inquiryId)}`, { status: 'done' })).status).toBe(200);
    await remind();
    await remind();
    expect((await tasksOf(lead.contactId)).map((t) => t.status)).toEqual(['done', 'done']);
  });

  it('R-LSRC-11 E1273: the pages of a run never read a row twice: with a page size of 1, page 2 does not return page 1\'s row, although the arrival carries microseconds a JavaScript date cannot hold', async () => {
    // a team of its own, so the pages hold exactly these three referrals
    const team = await leadsWorld(h, { agents: 1 });
    const src = await call<{ source: { id: string }; ingestToken: string }>(team.owner, 'POST', '/lead-sources', { name: 'Paged referrals', kind: 'referral' });
    expect(src.status).toBe(201);
    const ids: string[] = [];
    for (const [i, fullName] of ['Lou Abbot', 'Mo Barlow', 'Ned Corby'].entries()) {
      const a = await arrive(src.body.ingestToken, { fullName });
      await accept(a.contactId, team.agents);
      // clock fixture: arrived six days ago, a minute apart, each at a moment with microseconds (as every real arrival has)
      await h.su.query(
        `UPDATE lead_inquiries SET received_at = date_trunc('second', received_at) - interval '6 days' + $2::int * interval '1 minute' + interval '0.000457 seconds',
                                   created_at = date_trunc('second', created_at) - interval '6 days' + $2::int * interval '1 minute' + interval '0.000457 seconds' WHERE id = $1`,
        [a.inquiryId, i],
      );
      ids.push(a.contactId);
    }
    const pages = await withTenantTx(systemActor(team.tenantId, 'worker'), async (tx, now) => {
      const [from, to] = [new Date(now - 19 * DAY_MS), new Date(now - 5 * DAY_MS)];
      const whole = await referralRepo.dueReferrals(tx, from, to, null, 50);
      const one: referralRepo.DueReferralRow[][] = [];
      let after: Parameters<typeof referralRepo.dueReferrals>[3] = null;
      for (let i = 0; i < 5; i++) {
        const page = await referralRepo.dueReferrals(tx, from, to, after, 1);
        one.push(page);
        if (page.length === 0) break;
        after = referralRepo.cursorAfter(page[0]!);
      }
      return { whole: whole.map((r) => r.contact_id), one: one.map((p) => p.map((r) => r.contact_id)) };
    }, { db: h.database });
    expect(pages.whole).toEqual(ids);
    // page 2 is the second person, never page 1's row again; three pages of one, then an empty page
    expect(pages.one[1]).toEqual([ids[1]]);
    expect(pages.one).toEqual([[ids[0]], [ids[1]], [ids[2]], []]);

    // the job itself, reading one row a page: each person is read once and gets one task
    const run = await withTenantTx(systemActor(team.tenantId, 'worker'), (tx, now) => remindReferralUpdates(tx, now as Instant, 1), { db: h.database });
    expect(run).toEqual({ read: 3, opened: 3 });
    for (const id of ids) expect((await tasksOf(id)).map((t) => t.title)).toEqual(['Update this referral']);
  });

  it('R-LSRC-11 E1273: only a source the Owner marked "referral"; a fingerprint duplicate does not restart the five days; a person nobody owns waits for an owner; an inquiry older than the look-back gets nothing; another team is never touched', async () => {
    // a portal lead (the world's own source, kind "portal"): never
    const portal = await arrive(w.token, { fullName: 'Dee Hartwell' });
    await accept(portal.contactId);
    await arrivedAgo(portal.inquiryId, DAY_5);

    // the same referral sent twice in one minute: the second row is a duplicate and is not "the newest inquiry"
    const twice = await referralLead({ fullName: 'Eli Navarro' });
    const dup = await arrive(referral.token, { fullName: 'Eli Navarro', phones: [twice.phone] });
    expect(dup.outcome).toBe('duplicate_ignored');
    await arrivedAgo(twice.inquiryId, DAY_5);

    // released to the pond: nobody answers for it
    const pond = await referralLead({ fullName: 'Fay Ostrand' });
    expect((await command(pond.owner, pond.contactId, 'release', { reason: 'not_a_fit' })).status).toBe(200);
    expect((await contactState(h, pond.contactId)).ownership_state).toBe('in_pond');
    await arrivedAgo(pond.inquiryId, DAY_5);

    // arrived three weeks ago: outside the look-back
    const old = await referralLead({ fullName: 'Gus Penhale' });
    await arrivedAgo(old.inquiryId, '21 days');

    // another team with a due referral of its own
    const other = await leadsWorld(h, { agents: 1 });
    const theirs = await call<{ source: { id: string }; ingestToken: string }>(other.owner, 'POST', '/lead-sources', { name: 'Their referrals', kind: 'referral' });
    expect(theirs.status).toBe(201);
    const far = await arrive(theirs.body.ingestToken, { fullName: 'Hal Quimby' });
    const farOwner = await accept(far.contactId, other.agents);
    await arrivedAgo(far.inquiryId, DAY_5);

    await remind();
    expect(await tasksOf(portal.contactId)).toEqual([]);
    expect((await tasksOf(twice.contactId)).map((t) => t.id)).toEqual([referralUpdateTaskId(twice.inquiryId)]);
    expect(await tasksOf(pond.contactId)).toEqual([]);
    expect(await tasksOf(old.contactId)).toEqual([]);
    expect(await tasksOf(far.contactId)).toEqual([]);

    // the Owner hands the pond lead to an agent: the next run gives that agent the task
    expect((await command(w.owner, pond.contactId, 'reassign', { toUserId: w.agents[1]!.userId })).status).toBe(200);
    await remind();
    expect((await tasksOf(pond.contactId)).map((t) => [t.id, t.assignee_user_id])).toEqual([[referralUpdateTaskId(pond.inquiryId), w.agents[1]!.userId]]);

    // the other team's own run opens its own task, for its own agent
    await remind(other.tenantId);
    expect((await tasksOf(far.contactId)).map((t) => [t.title, t.assignee_user_id])).toEqual([['Update this referral', farOwner.userId]]);
  });
});

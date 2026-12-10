// R-LEM-13 (migration 0128): the timeline note a lead email leaves on a person. What the database itself holds,
// whatever the API does:
//   - `lead_email` is a note source: a note with no author, on a person, written by the system of the team only;
//   - a member (an Owner included) cannot write one, and an authorless note of any other source is still refused;
//   - nobody edits its words or changes its source; an Owner may pin it (pinning is not an edit).
// Names here are made up.
import type { ContactId } from '@realty/core/foundation';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTx } from '../src/tenantTx.js';
import { BUY, createHarness, createWorld, intakeLead, suRows, uuid, type Harness, type World } from './world.js';

let h: Harness;
let w: World;
let lead: ContactId;

type Actor = Parameters<typeof withTenantTx>[0];
const as = <T>(actor: Actor, fn: Parameters<typeof withTenantTx<T>>[1]) => withTenantTx(actor, fn, { db: h.app });

/** One note row, as the actor. `author` null: no author. */
const note = (actor: Actor, o: { source: string; author?: string | null; contactId?: string | null; body?: string }) =>
  as(actor, async (tx) => {
    const id = uuid();
    await sql`INSERT INTO notes (tenant_id, id, contact_id, author_user_id, body, source)
              VALUES (app.tenant_id(), ${id}, ${o.contactId === undefined ? lead : o.contactId}, ${o.author ?? null}, ${o.body ?? 'Lead email · Website\nIs the house still available?'}, ${o.source})`.execute(tx);
    return id;
  });

beforeAll(async () => {
  h = await createHarness();
  w = await createWorld(h.app, { agents: 2, rule: 'round_robin' });
  lead = (await intakeLead(h.app, w, BUY, 'Nora Quill')).contactId;
});
afterAll(async () => {
  await h?.close();
});

describe('R-LEM-13 (0128): the note a lead email leaves on a person', () => {
  it('R-LEM-13: the system of the team writes a lead_email note with no author on a person; with an author, or on no person, it is refused', async () => {
    const id = await note(w.system('provider'), { source: 'lead_email' });
    expect(await suRows(h.su, 'SELECT source, author_user_id, imported, contact_id FROM notes WHERE id = $1', [id])).toEqual([{ source: 'lead_email', author_user_id: null, imported: false, contact_id: lead }]);
    await expect(note(w.system('provider'), { source: 'lead_email', author: w.owner.id })).rejects.toThrow(/notes_lead_email_shape/);
    // on no person (a deal's note): refused by the shape itself, read past row-level security
    await expect(h.su.query(`INSERT INTO notes (tenant_id, id, deal_id, body, source) VALUES ($1, $2, $3, 'Lead email', 'lead_email')`, [w.tenantId, uuid(), uuid()])).rejects.toThrow(/notes_lead_email_shape/);
  });

  it('R-LEM-13: a member cannot write one (an Owner included), and an authorless note of any other source is still refused', async () => {
    for (const m of [w.owner, w.agents[0]!]) await expect(note(m.actor, { source: 'lead_email' })).rejects.toThrow(/row-level security/);
    for (const source of ['manual', 'call_summary']) await expect(note(w.system('provider'), { source })).rejects.toThrow(/notes_author_required/);
    await expect(note(w.owner.actor, { source: 'made_up', author: w.owner.id })).rejects.toThrow(/notes_source_check/);
    // a member's own note is written as before
    const mine = await note(w.owner.actor, { source: 'manual', author: w.owner.id, body: 'Called, left a voicemail.' });
    expect(await suRows(h.su, 'SELECT source FROM notes WHERE id = $1', [mine])).toEqual([{ source: 'manual' }]);
  });

  it('R-LEM-13: nobody edits its words or changes its source (NOTE_READ_ONLY, NOTE_IMMUTABLE); an Owner may pin it', async () => {
    const id = await note(w.system('provider'), { source: 'lead_email' });
    for (const actor of [w.owner.actor, w.system('worker')]) {
      await expect(as(actor, (tx) => sql`UPDATE notes SET body = 'Rewritten' WHERE tenant_id = app.tenant_id() AND id = ${id}`.execute(tx))).rejects.toThrow(/NOTE_READ_ONLY/);
    }
    await expect(as(w.owner.actor, (tx) => sql`UPDATE notes SET source = 'manual', author_user_id = ${w.owner.id} WHERE tenant_id = app.tenant_id() AND id = ${id}`.execute(tx))).rejects.toThrow(/NOTE_IMMUTABLE/);
    await as(w.owner.actor, (tx) => sql`UPDATE notes SET pinned = true WHERE tenant_id = app.tenant_id() AND id = ${id}`.execute(tx));
    expect(await suRows(h.su, 'SELECT body, pinned, source, edited_at FROM notes WHERE id = $1', [id])).toEqual([{ body: 'Lead email · Website\nIs the house still available?', pinned: true, source: 'lead_email', edited_at: null }]);
    // the guard's older refusals are unchanged: a member's own note is still theirs alone to edit
    const mine = await note(w.owner.actor, { source: 'manual', author: w.owner.id, body: 'Met at the open house.' });
    await expect(as(w.system('worker'), (tx) => sql`UPDATE notes SET body = 'Rewritten' WHERE tenant_id = app.tenant_id() AND id = ${mine}`.execute(tx))).rejects.toThrow(/NOTE_AUTHOR_ONLY/);
    await as(w.owner.actor, (tx) => sql`UPDATE notes SET body = 'Met at the open house on Elm.' WHERE tenant_id = app.tenant_id() AND id = ${mine}`.execute(tx));
    expect(await suRows<{ edited: boolean }>(h.su, 'SELECT edited_at IS NOT NULL AS edited FROM notes WHERE id = $1', [mine])).toEqual([{ edited: true }]);
  });
});

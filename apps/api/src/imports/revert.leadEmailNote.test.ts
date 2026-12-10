// R-LEM-13 (with R-IMPORT-10): what an import's revert counts as "activity since the import" on a person, where a lead
// email's system note is concerned. The note is the lead's words relayed by a system, not something a member did, so
// by itself it is not activity; a member's own note is; and the lead's new inquiry (which every lead email also
// writes) still keeps the person, as before. Names and addresses here are made up.
import { randomUUID } from 'node:crypto';
import { withTenantTx } from '@realty/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { type LeadsWorld, call, importedUnassigned, intake, leadsWorld } from '../leads/testing.js';
import { systemActor } from '../worker/systemActor.js';
import { touchedContacts } from './repos/revert.js';

let h: ApiHarness;
let w: LeadsWorld;

beforeAll(async () => {
  h = await createApiHarness();
  w = await leadsWorld(h, { agents: 1 });
}, 180_000);
afterAll(async () => {
  await h?.close();
});

/** An imported person, the moment after the import wrote them, and the revert's own read of who was touched since. */
async function imported(firstName: string, email: string) {
  const id = await importedUnassigned(h, w.tenantId, { firstName, lastName: 'Imported', emails: [email] });
  const seq = Number((await h.su.query<{ ownership_seq: string }>('SELECT ownership_seq FROM contacts WHERE id = $1', [id])).rows[0]!.ownership_seq);
  const since = (await h.su.query<{ t: Date }>('SELECT clock_timestamp() AS t')).rows[0]!.t;
  const touched = async () =>
    [...(await withTenantTx(systemActor(w.tenantId, 'worker'), (tx) => touchedContacts(tx, randomUUID(), new Map([[id, { fp: null, seq }]]), since), { db: h.database }))];
  return { id, touched };
}
const leadEmailNote = (contactId: string) =>
  h.su.query(`INSERT INTO notes (tenant_id, id, contact_id, body, source) VALUES ($1, $2, $3, 'Lead email · Portal\nIs it still for sale?', 'lead_email')`, [w.tenantId, randomUUID(), contactId]);

describe('R-LEM-13: a lead email’s system note and an import’s revert', () => {
  it('R-LEM-13 E1266 R-IMPORT-10: the system note alone is not activity since the import; a member’s own note is', async () => {
    const p = await imported('Uma', 'uma.imported@example.test');
    expect(await p.touched()).toEqual([]);
    await leadEmailNote(p.id);
    expect(await p.touched()).toEqual([]);
    const n = await call(w.owner, 'POST', `/contacts/${p.id}/notes`, { body: 'Called, wants to wait until spring.' });
    expect(n.status, JSON.stringify(n.body)).toBe(201);
    expect(await p.touched()).toEqual([p.id]);
  });

  it('R-LEM-13 E1266 R-IMPORT-10: the lead’s new inquiry since the import still keeps the person (live demand), with or without the note', async () => {
    const p = await imported('Vik', 'vik.imported@example.test');
    const again = await intake(h, w, { fullName: 'Vik Imported', phones: [], emails: ['vik.imported@example.test'] });
    expect(again.contactId).toBe(p.id);
    await leadEmailNote(p.id);
    expect(await p.touched()).toEqual([p.id]);
  });
});

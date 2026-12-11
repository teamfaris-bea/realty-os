// R-LEM-13: the assistant's prompt presents a person's notes under "AGENT NOTES", each as an agent's note. A lead
// email's system note (notes.source lead_email, no author) is the lead's own words relayed by a system, so it is never
// loaded into that block; the lead's latest words still reach the prompt as the INQUIRY they are. Through the real
// lead-email path, the real context reader and the real prompt builder. Names, addresses and numbers are made up.
import { buildPrompt } from '@realty/core/assistant';
import { withTenantTx } from '@realty/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { contactsWith, enableInbox, labelledBody, leadAddress, outcomeOf, postLeadEmail } from '../leadEmail/testing.js';
import { systemActor } from '../worker/systemActor.js';
import { contactBundle, contactCore, identityFacts } from './repos/context.js';
import { type AssistantWorld, assistantWorld, call, randomPhone } from './testing.js';

let h: ApiHarness;
let w: AssistantWorld;
let address: string;

beforeAll(async () => {
  h = await createApiHarness();
  w = await assistantWorld(h, { agents: 1 });
  address = (await enableInbox(h, w.owner, w.sourceId)).address!;
}, 180_000);
afterAll(async () => {
  await h?.close();
});

describe('R-LEM-13: a lead email’s system note is never presented to the assistant as an agent’s note', () => {
  it('R-LEM-13 E1268: the note is not in the bundle’s notes, not under AGENT NOTES and not a note source; the member’s own note is; the lead’s words are in the prompt once, as the inquiry', async () => {
    const email = leadAddress();
    const words = 'Could we see the house on Saturday morning?';
    const r = await postLeadEmail(h, { to: address, from: 'Zillow Leads <leads@zillow.com>', dkim: [{ domain: 'zillow.com', result: 'pass' }], text: labelledBody({ name: 'Xavi Moreau', email, phone: randomPhone(), property: '8 Pine Rd', message: words }) });
    expect(outcomeOf(r)).toBe('lead_created');
    const [contactId] = await contactsWith(h, w.tenantId, email);
    const relayed = (await h.su.query<{ id: string; body: string }>("SELECT id, body FROM notes WHERE contact_id = $1 AND source = 'lead_email'", [contactId])).rows;
    expect(relayed).toHaveLength(1);
    expect(relayed[0]!.body).toContain(words);
    const own = await call<{ note: { id: string } }>(w.owner, 'POST', `/contacts/${contactId}/notes`, { body: 'Prefers a call after six.' });
    expect(own.status, JSON.stringify(own.body)).toBe(201);

    const { bundle, prompt } = await withTenantTx(
      systemActor(w.tenantId, 'assistant'),
      async (tx) => {
        const b = await contactBundle(tx, (await contactCore(tx, contactId!))!);
        return { bundle: b, prompt: buildPrompt({ purpose: 'lead_summary', contact: b, identity: await identityFacts(tx, { scope: 'team', agentUserId: null }), voiceSamples: [] }) };
      },
      { db: h.database },
    );
    expect(bundle.notes.map((n) => n.id)).toEqual([own.body.note.id]);
    expect(prompt.inputRefs.noteIds).toEqual([own.body.note.id]);
    expect(prompt.sources.filter((s) => s.sourceType === 'note').map((s) => s.sourceId)).toEqual([own.body.note.id]);
    const notesBlock = prompt.user.slice(prompt.user.indexOf('AGENT NOTES'));
    expect(prompt.user).toContain('AGENT NOTES');
    expect(notesBlock).toContain('Prefers a call after six.');
    expect(notesBlock).not.toContain(words);
    expect(prompt.user).not.toContain('Lead email ·');
    // the lead's words are not lost to the assistant: they are the inquiry, said once
    expect(bundle.contact.inquiry?.message).toBe(words);
    expect(prompt.user.split(words)).toHaveLength(2);
  });
});

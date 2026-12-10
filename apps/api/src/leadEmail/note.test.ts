// R-LEM-13 (migration 0128): the timeline note a lead email leaves on the person, end to end through the real server.
// One system note per inquiry the email made (a new person or an attach), built from what the intake STORED (so a
// quoted client-portal sign-in token is never in it), none for a fingerprint duplicate, a replay or a held email, and
// read-only to every member. Every name, address and number here is made up.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshReauth } from '../admin/testing.js';
import { type AssistantWorld, assistantWorld, call, randomPhone } from '../assistant/testing.js';
import { type ApiHarness, createApiHarness } from '../auth/testHarness.js';
import { contactsWith, enableInbox, labelledBody, leadAddress, messageRows, outcomeOf, postLeadEmail } from './testing.js';

let h: ApiHarness;
let w: AssistantWorld;
let address: string;
let sourceName: string;

beforeAll(async () => {
  h = await createApiHarness();
  w = await assistantWorld(h, { agents: 2, teamLead: true });
  address = (await enableInbox(h, w.owner, w.sourceId)).address!;
  sourceName = (await h.su.query<{ name: string }>('SELECT name FROM lead_sources WHERE id = $1', [w.sourceId])).rows[0]!.name;
}, 180_000);
afterAll(async () => {
  await h?.close();
});

type Fields = { name?: string; email?: string; phone?: string; message?: string; property?: string };
const verified = (o: Fields) => ({ to: address, from: 'Zillow Leads <leads@zillow.com>', dkim: [{ domain: 'zillow.com', result: 'pass' }], text: labelledBody(o) });
const unaligned = (o: Fields) => ({ to: address, from: 'Zillow Leads <leads@zillow.com>', dkim: [{ domain: 'mailer.example.test', result: 'pass' }], text: labelledBody(o) });
const notesOf = async (contactId: string) =>
  (await h.su.query<{ id: string; source: string; author_user_id: string | null; body: string; imported: boolean; pinned: boolean }>('SELECT id, source, author_user_id, body, imported, pinned FROM notes WHERE contact_id = $1 ORDER BY created_at, id', [contactId])).rows;
const inquiriesOf = async (contactId: string) => (await h.su.query<{ outcome: string }>('SELECT outcome FROM lead_inquiries WHERE contact_id = $1 ORDER BY created_at, id', [contactId])).rows.map((r) => r.outcome);
/** The fingerprint window is ten minutes: the person's earlier inquiries are moved out of it (no application path ages a row). */
const ageInquiries = (contactId: string) =>
  h.su.query(`UPDATE lead_inquiries SET received_at = received_at - interval '11 minutes', created_at = created_at - interval '11 minutes' WHERE contact_id = $1`, [contactId]);

const TOKEN = 'abc123';
const LINK = `https://portal.example.test/p#token=${TOKEN}`;

describe('R-LEM-13 the timeline note of a lead email', () => {
  it('R-LEM-13 E1260: a trusted lead email that creates a person leaves ONE system note: no author, the lead source as stored on the first line, then the property and the message', async () => {
    const email = leadAddress();
    expect(outcomeOf(await postLeadEmail(h, verified({ name: 'Nora Quill', email, phone: randomPhone(), property: '12 Elm St, Springfield, IL 62701', message: 'Is the house still available?' })))).toBe('lead_created');
    const [contactId] = await contactsWith(h, w.tenantId, email);
    const notes = await notesOf(contactId!);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: 'lead_email', author_user_id: null, imported: false, pinned: false });
    expect(notes[0]!.body).toBe(`Lead email · ${sourceName}\nProperty: 12 Elm St, Springfield, IL 62701\nIs the house still available?`);
    // it is on the person's timeline, as a note of source lead_email that no member wrote
    const tl = await call<{ items: { type: string; id: string; detail: string | null; preview: string | null; actor: unknown }[] }>(w.owner, 'GET', `/contacts/${contactId}/timeline`);
    expect(tl.status).toBe(200);
    const shown = tl.body.items.filter((i) => i.type === 'note');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ id: notes[0]!.id, detail: 'lead_email', preview: notes[0]!.body, actor: null });
  });

  it('R-LEM-13 E1261: a sign-in token quoted in the message or the property line is never in the note: it is built from what the intake stored after redaction', async () => {
    const email = leadAddress();
    expect(outcomeOf(await postLeadEmail(h, verified({ name: 'Omar Reyes', email, property: `7 Birch Ln ${LINK}`, message: `I got this link, is it yours? ${LINK} Thanks` })))).toBe('lead_created');
    const [contactId] = await contactsWith(h, w.tenantId, email);
    const notes = await notesOf(contactId!);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('[sign-in token removed]');
    expect(notes[0]!.body).not.toContain(TOKEN);
    expect(notes[0]!.body.match(/\[sign-in token removed\]/g)).toHaveLength(2); // the property line and the message
    // the note and the inquiry say the same words
    const inq = (await h.su.query<{ message: string; property_text: string; content_redacted: string | null }>('SELECT message, property_text, content_redacted FROM lead_inquiries WHERE contact_id = $1', [contactId])).rows[0]!;
    expect(inq.content_redacted).toBe('portal_signin_token');
    expect(notes[0]!.body).toBe(`Lead email · ${sourceName}\nProperty: ${inq.property_text}\n${inq.message}`);
  });

  it('R-LEM-13 E1262: the same person writing again later attaches and gets a second note; the same lead sent twice inside the window (a fingerprint duplicate) and a replayed message get none', async () => {
    const email = leadAddress();
    expect(outcomeOf(await postLeadEmail(h, verified({ name: 'Pia Solis', email, property: '1 A St', message: 'First question' })))).toBe('lead_created');
    const [contactId] = await contactsWith(h, w.tenantId, email);
    // the portal sends the same lead again at once under a new message id: one more inquiry row, marked duplicate, no note
    expect(outcomeOf(await postLeadEmail(h, verified({ name: 'Pia Solis', email, property: '1 A St', message: 'First question' })))).toBe('lead_created');
    expect(await inquiriesOf(contactId!)).toEqual(['new_contact', 'duplicate_ignored']);
    expect(await notesOf(contactId!)).toHaveLength(1);
    // a replay of one message id is refused before the intake
    const replay = { ...verified({ name: 'Pia Solis', email, property: '9 Z St', message: 'Replayed' }), messageId: '<replayed-once@mail.example.test>' };
    await ageInquiries(contactId!);
    expect(outcomeOf(await postLeadEmail(h, replay))).toBe('lead_created');
    expect(outcomeOf(await postLeadEmail(h, replay))).toBe('duplicate');
    // (the first delivery of that message was a later inquiry of the same person: it attached, with its own note)
    const notes = await notesOf(contactId!);
    expect(notes.map((n) => n.body)).toEqual([`Lead email · ${sourceName}\nProperty: 1 A St\nFirst question`, `Lead email · ${sourceName}\nProperty: 9 Z St\nReplayed`]);
    expect((await inquiriesOf(contactId!)).filter((o) => o !== 'duplicate_ignored')).toHaveLength(2);
    expect(await contactsWith(h, w.tenantId, email)).toEqual([contactId]);
  });

  it('R-LEM-13 E1263: a held email leaves no note; once a reviewer accepts it the note is written from the stored inquiry (no token); a discarded one never has a note', async () => {
    const email = leadAddress();
    expect(outcomeOf(await postLeadEmail(h, unaligned({ name: 'Quinn Abara', email, property: '3 Cedar Ct', message: `Please call me. ${LINK}` })))).toBe('needs_review');
    expect(await contactsWith(h, w.tenantId, email)).toEqual([]);
    const held = (await messageRows(h, w.tenantId)).at(-1)!;
    const before = (await h.su.query<{ n: number }>("SELECT count(*)::int AS n FROM notes WHERE tenant_id = $1 AND source = 'lead_email'", [w.tenantId])).rows[0]!.n;
    const r = await call<{ contactId: string }>(w.teamLead!, 'POST', `/lead-email/reviews/${held.id}/accept`, {});
    expect(r.status).toBe(200);
    const notes = await notesOf(r.body.contactId);
    expect(notes).toHaveLength(1);
    // no member wrote it, the reviewer included
    expect(notes[0]).toMatchObject({ source: 'lead_email', author_user_id: null });
    expect(notes[0]!.body).toBe(`Lead email · ${sourceName}\nProperty: 3 Cedar Ct\nPlease call me. https://portal.example.test/p#token=[sign-in token removed]`);
    expect((await h.su.query<{ n: number }>("SELECT count(*)::int AS n FROM notes WHERE tenant_id = $1 AND source = 'lead_email'", [w.tenantId])).rows[0]!.n).toBe(before + 1);
    // discarded: nothing is created, so nothing is noted
    const other = leadAddress();
    expect(outcomeOf(await postLeadEmail(h, unaligned({ name: 'Rae Tolan', email: other, message: 'Hello' })))).toBe('needs_review');
    const dropped = (await messageRows(h, w.tenantId)).at(-1)!;
    expect((await call(w.owner, 'POST', `/lead-email/reviews/${dropped.id}/discard`)).status).toBe(200);
    expect((await h.su.query<{ n: number }>("SELECT count(*)::int AS n FROM notes WHERE tenant_id = $1 AND source = 'lead_email'", [w.tenantId])).rows[0]!.n).toBe(before + 1);
  });

  it('R-LEM-13 E1264: the note is read-only to members: shown with no author and no Edit, an edit is refused NOTE_READ_ONLY for every role, and its words stay as written', async () => {
    const email = leadAddress();
    expect(outcomeOf(await postLeadEmail(h, verified({ name: 'Sol Ueda', email, message: 'Looking to buy this spring.' })))).toBe('lead_created');
    const [contactId] = await contactsWith(h, w.tenantId, email);
    const [note] = await notesOf(contactId!);
    const list = await call<{ notes: { id: string; source: string; author: unknown; body: string; canEdit: boolean; loggedActivity: unknown }[] }>(w.owner, 'GET', `/contacts/${contactId}/notes`);
    expect(list.status).toBe(200);
    expect(list.body.notes).toHaveLength(1);
    expect(list.body.notes[0]).toMatchObject({ id: note!.id, source: 'lead_email', author: null, canEdit: false, loggedActivity: null, body: `Lead email · ${sourceName}\nLooking to buy this spring.` });
    for (const who of [w.owner, w.teamLead!]) {
      await freshReauth(h, who);
      const edit = await call(who, 'PATCH', `/notes/${note!.id}`, { body: 'Rewritten by a member' });
      expect([edit.status, edit.code]).toEqual([409, 'NOTE_READ_ONLY']);
    }
    expect((await notesOf(contactId!))[0]!.body).toBe(note!.body);
  });
});

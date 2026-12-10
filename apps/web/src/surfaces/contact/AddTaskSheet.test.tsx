// Add a task, in jsdom, through the contact page: who a task can be for. A promise is only ever one's own
// (R-DAY-1); other members are offered only to the roles the server lets assign (assertAssignable).
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakeFetch, IDS, agentApp, err, findToast, fullContact } from '../feed/lib/testing.js';

const BLAKE = '01900000-0000-7000-8000-0000000000bb';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fake(post: (body: Record<string, unknown>, n: number) => { status: number; body?: unknown } | 'network-error') {
  const c = fullContact();
  return new FakeFetch()
    .on(`GET /contacts/${c.id}`, { status: 200, body: { contact: c } })
    .on(`GET /contacts/${c.id}/timeline?limit=100`, { status: 200, body: { items: [], nextCursor: null } })
    .on('GET /assistant/inbox', { status: 200, body: { items: [] } })
    .on(`GET /tasks?contactId=${c.id}&scope=visible&status=open`, { status: 200, body: { tasks: [] } })
    .on(`GET /deals?contactId=${c.id}`, { status: 200, body: { deals: [] } })
    .on(`GET /contacts/${c.id}/saved-searches`, { status: 200, body: { searches: [] } })
    .on('GET /people/filter-options', { status: 200, body: { sources: [], members: [{ userId: BLAKE, name: 'Blake Chen', role: 'agent', active: true }] } })
    .on('POST /tasks', (call, n) => post(call.body as Record<string, unknown>, n));
}

const saved = (body: Record<string, unknown>) => ({ status: 201, body: { task: { id: IDS.task, title: body['title'], kind: body['kind'], status: 'open' }, replayed: false } });

async function openSheet(u: ReturnType<typeof userEvent.setup>) {
  await u.click(await screen.findByRole('button', { name: 'Add a task' }));
  return screen.findByRole('dialog', { name: 'Add a task for Jane Doe' });
}

describe('Add a task: who it is for', () => {
  it('R-DAY-1: choosing Promise fixes "Assign to" to Me and says why, and the promise is posted for the caller', async () => {
    const f = fake(saved);
    agentApp(f, `/contacts/${IDS.jane}`, 'team_lead');
    const u = userEvent.setup();
    const dialog = await openSheet(u);
    // a follow-up can be for a teammate
    await u.click(within(dialog).getByRole('radio', { name: 'Follow-up' }));
    const assign = await within(dialog).findByLabelText('Assign to');
    await within(dialog).findByRole('option', { name: 'Blake Chen' });
    await u.selectOptions(assign, BLAKE);
    expect(assign).toHaveValue(BLAKE);
    // a promise cannot: the choice goes back to Me, cannot be changed, and the sheet says why
    await u.click(within(dialog).getByRole('radio', { name: 'Promise' }));
    expect(within(dialog).getByLabelText('Assign to')).toBeDisabled();
    expect(within(dialog).getByLabelText('Assign to')).toHaveValue('');
    expect(within(dialog).getByLabelText('Assign to')).toHaveAccessibleDescription('A promise is something you told them yourself, so it is yours. For someone else, add a follow-up.');
    await u.type(within(dialog).getByLabelText('What'), 'Send the comps');
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await findToast('Promise saved: Send the comps')).toBeInTheDocument();
    const body = f.callsTo('POST /tasks').at(-1)!.body as Record<string, unknown>;
    expect(body).toMatchObject({ title: 'Send the comps', kind: 'promise', contactId: IDS.jane });
    expect(body).not.toHaveProperty('assigneeUserId');
  });

  it('R-DAY-1: an agent is offered nobody else (the server lets an agent assign only to themselves) and the member list is not asked for', async () => {
    const f = fake(saved);
    agentApp(f, `/contacts/${IDS.jane}`);
    const u = userEvent.setup();
    const dialog = await openSheet(u);
    expect(within(dialog).queryByLabelText('Assign to')).toBeNull();
    expect(within(dialog).queryByRole('option', { name: 'Blake Chen' })).toBeNull();
    await u.type(within(dialog).getByLabelText('What'), 'Call the lender');
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await findToast('Task saved: Call the lender')).toBeInTheDocument();
    expect(f.callsTo('POST /tasks').at(-1)!.body).not.toHaveProperty('assigneeUserId');
    expect(f.callsTo('GET /people/filter-options')).toHaveLength(0);
  });

  it('a Team Lead and an Owner are offered other members; a member the server refuses is said in a sentence', async () => {
    const f = fake((body) => (body['assigneeUserId'] ? err(422, 'ASSIGNEE_NOT_ELIGIBLE') : saved(body)));
    agentApp(f, `/contacts/${IDS.jane}`, 'owner');
    const u = userEvent.setup();
    const dialog = await openSheet(u);
    await u.type(within(dialog).getByLabelText('What'), 'For Blake');
    await within(dialog).findByRole('option', { name: 'Blake Chen' });
    await u.selectOptions(within(dialog).getByLabelText('Assign to'), BLAKE);
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(f.callsTo('POST /tasks').at(-1)!.body).toMatchObject({ title: 'For Blake', kind: 'todo', assigneeUserId: BLAKE });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent("That person can't be assigned this task.");
  });

  it('R-DAY-1 E1247: a promise the server refuses as not the caller\'s own is said in a plain sentence, never as a code', async () => {
    const f = fake(() => err(422, 'PROMISE_FOR_SELF_ONLY'));
    agentApp(f, `/contacts/${IDS.jane}`);
    const u = userEvent.setup();
    const dialog = await openSheet(u);
    await u.click(within(dialog).getByRole('radio', { name: 'Promise' }));
    await u.type(within(dialog).getByLabelText('What'), 'Send the comps');
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('A promise is something you told them yourself. Add it for yourself, or add a follow-up for someone else.');
    expect(alert).not.toHaveTextContent('PROMISE_FOR_SELF_ONLY');
  });
});

describe('Add a task: one id per open sheet (R-STG-6)', () => {
  it('R-DAY-5 R-STG-6 E1253: two posts from one open sheet carry the same id, the toast says the task the server stored, and reopening the sheet makes a new id', async () => {
    // POST /tasks as the API answers it (createTaskOnce): the first body an id was created with is the task; the same
    // id again is a replay of it. The first answer is lost on the way back.
    const stored = new Map<string, Record<string, unknown>>();
    const f = fake((body, n) => {
      const id = body['id'] as string;
      const replayed = stored.has(id);
      if (!replayed) stored.set(id, body);
      if (n === 1) return 'network-error';
      const first = stored.get(id)!;
      return { status: replayed ? 200 : 201, body: { task: { id, title: first['title'], kind: first['kind'], status: 'open' }, replayed } };
    });
    agentApp(f, `/contacts/${IDS.jane}`);
    const u = userEvent.setup();
    const dialog = await openSheet(u);
    await u.type(within(dialog).getByLabelText('What'), 'Call the lender');
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    // the answer was lost: the sheet stays open and says so; the same button again is the same task
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await findToast('Task saved: Call the lender')).toBeInTheDocument();
    const [a, b] = f.callsTo('POST /tasks').map((c) => c.body as { id?: string });
    expect(a!.id).toMatch(UUID);
    expect(b!.id).toBe(a!.id);
    expect(stored.size).toBe(1);
    // a sheet opened again is another task: a new id
    const again = await openSheet(u);
    await u.type(within(again).getByLabelText('What'), 'Send the comps');
    await u.click(within(again).getByRole('button', { name: 'Add' }));
    expect(await findToast('Task saved: Send the comps')).toBeInTheDocument();
    const c = f.callsTo('POST /tasks').at(-1)!.body as { id?: string };
    expect(c.id).toMatch(UUID);
    expect(c.id).not.toBe(a!.id);
    expect(stored.size).toBe(2);
  });

  it('R-DAY-5 E1253: a retry whose words were edited after a lost answer says what the server stored, not what the sheet now shows', async () => {
    const stored = new Map<string, Record<string, unknown>>();
    const f = fake((body, n) => {
      const id = body['id'] as string;
      const replayed = stored.has(id);
      if (!replayed) stored.set(id, body);
      if (n === 1) return 'network-error';
      const first = stored.get(id)!;
      return { status: replayed ? 200 : 201, body: { task: { id, title: first['title'], kind: first['kind'], status: 'open' }, replayed } };
    });
    agentApp(f, `/contacts/${IDS.jane}`);
    const u = userEvent.setup();
    const dialog = await openSheet(u);
    await u.click(within(dialog).getByRole('radio', { name: 'Promise' }));
    await u.type(within(dialog).getByLabelText('What'), 'Send the comps');
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    await within(dialog).findByRole('alert');
    await u.type(within(dialog).getByLabelText('What'), ' today');
    await u.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await findToast('Promise saved: Send the comps')).toBeInTheDocument();
    expect(stored.size).toBe(1);
  });
});

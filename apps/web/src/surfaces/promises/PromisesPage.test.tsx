// Promises in jsdom: overdue first, one tap marks done, reschedule hits the existing route, and "Log a call" opens
// the person page's own Log sheet (R-DAY-3: the outcome is asked, the log carries a noteId, the page posts nothing).
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakeFetch, renderApp, sessionFixture, tableWith } from '../../shell/testing/fakeApi.js';
import { IDS, iso } from '../feed/lib/testing.js';
import { detailsFixture, guideFixture, stageFixture } from '../people-edit/testing.js';
import type { TaskView } from '../feed/lib/types.js';
import { surface as promisesSurface } from './index.js';

function task(over: Partial<TaskView>): TaskView {
  return {
    id: IDS.task,
    kind: 'promise',
    title: 'Send the comps',
    notes: null,
    dueAt: iso(-3_600_000),
    dueAllDay: false,
    dueTz: null,
    status: 'open',
    completedAt: null,
    assigneeUserId: IDS.me,
    contact: { id: IDS.jane, name: 'Jane Doe' },
    dealId: null,
    listingId: null,
    createdByKind: 'user',
    needsReview: false,
    source: null,
    createdAt: iso(-86_400_000),
    ...over,
  };
}

const LIST = 'GET /tasks?status=open&kind=promise&limit=200&scope=mine';

const ACTIVITIES = `POST /contacts/${IDS.jane}/activities`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREVIEW = { allowed: true, lockedReason: null, sameStage: false, starts: null, wontStart: null, keepsRunning: null, stops: [], aiCare: 'unchanged', tasks: 'unchanged' };

/** `loseLog(n)`: the n-th log is stored by the server but its answer never arrives (the next one is a replay). */
function mount(tasks: TaskView[], o: { loseLog?: (n: number) => boolean } = {}) {
  const notes = new Set<string>();
  const fake = new FakeFetch()
    .on('GET /auth/session', { status: 200, body: sessionFixture() })
    .on(LIST, { status: 200, body: { tasks } })
    .on(`PATCH /tasks/${IDS.task}`, { status: 200, body: { task: task({ status: 'done' }) } })
    // the Log sheet reads the person (their stage) and answers as the log route does: one note per noteId
    .on(`GET /contacts/${IDS.jane}/details`, { status: 200, body: { details: detailsFixture(IDS.jane, 'new') } })
    .on(ACTIVITIES, (call, n) => {
      const id = (call.body as { noteId: string }).noteId;
      const replayed = notes.has(id);
      notes.add(id);
      if (o.loseLog?.(n)) return 'network-error';
      return { status: replayed ? 200 : 201, body: { note: { id }, taskId: null, suggestDoNotContact: false, suggestedStage: null, replayed } };
    })
    .on(`POST /contacts/${IDS.jane}/stage`, (call) => ({ status: 200, body: { stage: stageFixture((call.body as { stage: string }).stage), previousStage: 'new', rowVersion: 2, eventId: '01900000-0000-7000-8000-0000000000e9', automation: null, stillRunning: null } }));
  for (const s of guideFixture()) fake.on(`GET /contacts/${IDS.jane}/stage/preview?to=${s.key}`, { status: 200, body: { ...PREVIEW, sameStage: s.key === 'new' } });
  renderApp({ fake, path: '/promises', table: tableWith(promisesSurface) });
  return { fake, notes };
}

describe('Promises', () => {
  it('lists an overdue promise first and marks it done in one tap', async () => {
    const overdue = task({});
    const later = task({ id: '01900000-0000-7000-8000-0000000ta002', title: 'Call about the listing', dueAt: iso(2 * 86_400_000) });
    const { fake } = mount([later, overdue]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Promises' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: 'Overdue' })).toBeInTheDocument();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings[0]).toBe('Overdue');
    expect(headings.indexOf('Overdue')).toBeLessThan(headings.indexOf('Upcoming'));
    const row = screen.getByText('Send the comps').closest('section')!;
    expect(within(row).getByText(/Overdue/)).toBeInTheDocument();
    const u = userEvent.setup();
    await u.click(within(row).getByRole('button', { name: 'Done' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent('Done: Send the comps');
    expect(fake.callsTo(`PATCH /tasks/${IDS.task}`)[0]!.body).toEqual({ status: 'done' });
  });

  it('R-DAY-4 E1252: an all-day promise due today is under Today as a day with no time, never Overdue from 00:00', async () => {
    const d = new Date();
    const today = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
    mount([task({ title: 'Drop off the keys', dueAt: today, dueAllDay: true, dueTz: 'UTC' })]);
    await screen.findByText('Drop off the keys');
    expect(screen.queryByRole('heading', { level: 2, name: 'Overdue' })).toBeNull();
    const row = screen.getByRole('heading', { level: 2, name: 'Today' }).closest('section')!;
    expect(within(row).getByText('Drop off the keys')).toBeInTheDocument();
    const due = within(row).getByText(/^Due /);
    expect(due.textContent).toMatch(new RegExp(`^Due ${new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(today))}`));
    expect(due.textContent).not.toMatch(/\d{1,2}:\d{2}/);
  });

  it('R-DAY-3 E1251: Log a call opens the Log sheet for that person; the tap posts nothing, the outcome is asked, and a retry after a lost answer is the same note', async () => {
    const { fake, notes } = mount([task({})], { loseLog: (n) => n === 1 });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Log a call' }));
    const sheet = await screen.findByRole('dialog', { name: 'Log for Jane Doe' });
    // the tap logged nothing: no outcome was chosen for the agent
    expect(fake.callsTo(ACTIVITIES)).toHaveLength(0);
    const outcomes = within(sheet).getByRole('group', { name: 'Outcome' });
    for (const name of ['Talked', 'Left voicemail', 'No answer']) expect(within(outcomes).getByRole('button', { name })).toBeInTheDocument();
    await u.click(within(outcomes).getByRole('button', { name: 'Left voicemail' }));
    const save = within(sheet).getByTestId('log-save');
    await waitFor(() => expect(save).toBeEnabled());
    expect(fake.callsTo(ACTIVITIES)).toHaveLength(0);
    // the first save reaches the server but its answer is lost; the same button again is the same note
    await u.click(save);
    await waitFor(() => expect(fake.callsTo(ACTIVITIES)).toHaveLength(1));
    expect(await within(sheet).findByRole('alert')).toBeInTheDocument();
    await u.click(save);
    await waitFor(() => expect(fake.callsTo(ACTIVITIES)).toHaveLength(2));
    const [first, second] = fake.callsTo(ACTIVITIES).map((c) => c.body as { kind: string; direction: string; outcome: string; noteId: string });
    expect(first).toMatchObject({ kind: 'call', direction: 'outbound', outcome: 'left_voicemail' });
    expect(first!.noteId).toMatch(UUID);
    expect(second!.noteId).toBe(first!.noteId);
    expect(notes.size).toBe(1);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Log for Jane Doe' })).toBeNull());
    // the page itself wrote nothing about the call: every log went through the sheet, with its noteId
    expect(fake.callsTo(ACTIVITIES).every((c) => typeof (c.body as { noteId?: string }).noteId === 'string')).toBe(true);
  });
});

describe('Promises: the list stops at 200 rows and says so (R-DAY-9)', () => {
  const BLAKE = '01900000-0000-7000-8000-0000000000bb';
  const many = (n: number, over: Partial<TaskView> = {}) =>
    Array.from({ length: n }, (_, i) => task({ id: `01900000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`, title: `Promise ${i + 1}`, dueAt: iso((i + 1) * 3_600_000), ...over }));
  const FIRST_200 = /Only the first 200 open promises are shown/;

  it('R-DAY-9 E1258: an agent whose answer is at the limit reads one line that only the first 200 are shown', async () => {
    mount(many(200));
    expect(await screen.findByText('Promise 200')).toBeInTheDocument();
    const lines = screen.getAllByText(FIRST_200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent('Only the first 200 open promises are shown; there may be more. The rest show as these are marked done.');
    // an agent has no Agent filter, so the line does not tell them to use one
    expect(screen.queryByLabelText('Agent')).toBeNull();
    expect(lines[0]).not.toHaveTextContent(/agent/i);
  });

  it('R-DAY-9: 199 rows is the whole list, and nothing says it was cut', async () => {
    mount(many(199));
    expect(await screen.findByText('Promise 199')).toBeInTheDocument();
    expect(screen.queryByText(FIRST_200)).toBeNull();
  });

  it('R-DAY-9 E1258: a Team Lead at the limit is told to narrow by agent; choosing an agent with fewer promises takes the line away', async () => {
    const s = sessionFixture();
    const tenant = { ...s.tenant!, role: 'team_lead' as const };
    const fake = new FakeFetch()
      .on('GET /auth/session', { status: 200, body: { ...s, tenant, tenants: [tenant] } })
      .on('GET /people/filter-options', { status: 200, body: { sources: [], members: [{ userId: BLAKE, name: 'Blake Chen', role: 'agent', active: true }] } })
      .on('GET /tasks?status=open&kind=promise&limit=200&scope=visible', { status: 200, body: { tasks: many(200) } })
      .on(`GET /tasks?status=open&kind=promise&limit=200&scope=visible&assigneeUserId=${BLAKE}`, { status: 200, body: { tasks: many(3, { assigneeUserId: BLAKE }) } });
    renderApp({ fake, path: '/promises', table: tableWith(promisesSurface) });
    expect(await screen.findByText('Promise 200')).toBeInTheDocument();
    const lines = screen.getAllByText(FIRST_200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent('Only the first 200 open promises are shown; there may be more. Choose an agent to narrow the list.');
    const u = userEvent.setup();
    await u.selectOptions(screen.getByLabelText('Agent'), 'Blake Chen');
    await waitFor(() => expect(screen.queryByText('Promise 200')).toBeNull());
    expect(await screen.findByText('Promise 3')).toBeInTheDocument();
    expect(screen.queryByText(FIRST_200)).toBeNull();
  });
});

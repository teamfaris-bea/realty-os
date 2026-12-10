// Pipeline board in jsdom: phone stage switcher (no matchMedia), move through the stage command,
// a locked stage says why, and a desktop drag drops onto another column.
//
// R-DAY-2: the board changes a stage the way the person's page does (useStageChange, the preview's effect line, the
// server's sentence on the toast, "still running; undo does not stop it" with Stop). Nothing is posted before the
// preview of the chosen stage is on the screen and the change is confirmed; a drop only opens that confirm step.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STAGES } from '@realty/core/parity/people';
import { FakeFetch, type Reply, renderApp, sessionFixture, tableWith } from '../../shell/testing/fakeApi.js';
import { IDS } from '../feed/lib/testing.js';
import type { PersonView } from '../people/api.js';
import { surface as pipelineSurface } from './index.js';
import { BOARD_PREVIEW_FAILED } from './PipelinePage.js';

const BLAKE = '01900000-0000-7000-8000-0000000000bb';

function person(over: Partial<PersonView> = {}): PersonView {
  return {
    id: IDS.jane,
    displayName: 'Jane Doe',
    stage: 'new',
    intent: 'buyer',
    contactType: 'lead',
    owner: { userId: IDS.me, displayName: 'Ava Agent' },
    sourceName: 'Zillow',
    lastActivityAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    nextTaskDueAt: null,
    tags: [],
    ...over,
  };
}

function counts(stage = 'new', n = 1) {
  return { counts: STAGES.map((s) => ({ stage: s, count: s === stage ? n : 0, capped: false })) };
}

function page(people: PersonView[], nextCursor: string | null = null) {
  return { people, nextCursor, sort: 'last_activity_desc', list: null, scope: 'people_you_can_see', audienceProtected: false };
}

function stageOf(body: unknown): string | undefined {
  const all = (body as { definition?: { all?: { kind?: string; in?: string[] }[] } }).definition?.all ?? [];
  return all.find((c) => c.kind === 'stage')?.in?.[0];
}

const EVENT = '01900000-0000-7000-8000-0000000000e9';
const ENROLLMENT = '01900000-0000-7000-8000-0000000000f1';
const PREVIEW = { allowed: true, lockedReason: null, sameStage: false, starts: null, wontStart: null, keepsRunning: null, stops: [], aiCare: 'unchanged', tasks: 'unchanged' };
const STARTS = { ...PREVIEW, starts: { plan: 'Buyer plan', firstStep: null } };
const previewKey = (to: string) => `GET /contacts/${IDS.jane}/stage/preview?to=${to}`;
const STAGE_POST = `POST /contacts/${IDS.jane}/stage`;
const desktop = () => vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(min-width: 768px)', media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));

function mount(locked: string[] = [], o: { more?: boolean; previews?: Record<string, unknown>; stage?: (body: { stage: string; undoOf?: string }) => { status: number; body?: unknown } } = {}) {
  const jane = person();
  const fake = new FakeFetch()
    .on('GET /auth/session', { status: 200, body: sessionFixture() })
    .on('GET /smart-lists', { status: 200, body: { lists: [{ id: '01900000-0000-7000-8000-0000000000c1', scope: 'personal', mine: true, name: 'Buyers', definition: { v: 1, all: [] }, sort: 'name_asc', position: 0, updatedAt: '2026-11-01T00:00:00.000Z', audienceProtected: false }] } })
    .on('GET /people/filter-options', { status: 200, body: { sources: [], members: [{ userId: BLAKE, name: 'Blake Chen', role: 'agent', active: true }] } })
    .on('GET /people/stage-counts', { status: 200, body: counts() })
    .on(`GET /people/stage-counts?owner=${BLAKE}`, { status: 200, body: counts('new', 0) })
    .on('POST /people/query', (call) => {
      const stage = stageOf(call.body);
      if (stage !== 'new') return { status: 200, body: page([]) };
      const cursor = (call.body as { cursor?: string }).cursor;
      if (o.more && cursor === 'p2') return { status: 200, body: page([person({ id: IDS.pat, displayName: 'Pat Ng' })]) };
      return { status: 200, body: page([jane], o.more ? 'p2' : null) };
    })
    .on(`GET /contacts/${IDS.jane}/details`, { status: 200, body: { details: { stage: { locked } } } })
    .on(STAGE_POST, (call) => o.stage?.(call.body as { stage: string; undoOf?: string }) ?? { status: 200, body: { stage: { stage: 'connected', label: 'Connected' }, previousStage: 'new', rowVersion: 2, eventId: EVENT } });
  for (const s of STAGES) fake.on(previewKey(s), { status: 200, body: PREVIEW });
  for (const [to, reply] of Object.entries(o.previews ?? {})) fake.on(previewKey(to), reply as { status: number; body?: unknown });
  renderApp({ fake, path: '/pipeline', table: tableWith(pipelineSurface) });
  return fake;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Pipeline', () => {
  it('on a phone, lists the selected stage and moves through the stage command; a locked stage says why', async () => {
    const fake = mount(['active', 'closed']);
    expect(await screen.findByRole('heading', { level: 1, name: 'Pipeline' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Jane Doe' })).toBeInTheDocument();
    const u = userEvent.setup();
    await u.selectOptions(screen.getByLabelText('Agent'), BLAKE);
    await waitFor(() => expect(fake.callsTo(`GET /people/stage-counts?owner=${BLAKE}`).length).toBeGreaterThan(0));
    await u.selectOptions(screen.getByLabelText('Agent'), '');
    await u.click(screen.getByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    expect(await within(dialog).findByText(/Reach them first/)).toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: /Active client/ })).toBeDisabled();
    await u.click(within(dialog).getByRole('radio', { name: /^Connected/ }));
    // R-DAY-2: choosing a stage posts nothing; the change is the confirm button's, once the preview is in
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
    const confirm = within(dialog).getByRole('button', { name: 'Change to Connected' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await u.click(confirm);
    await waitFor(() => expect(fake.callsTo(`POST /contacts/${IDS.jane}/stage`)[0]!.body).toEqual({ stage: 'connected' }));
    expect(await screen.findByTestId('people-toast')).toHaveTextContent('Stage: Connected');
    await u.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(fake.callsTo(`POST /contacts/${IDS.jane}/stage`).at(-1)!.body).toEqual({ stage: 'new', undoOf: '01900000-0000-7000-8000-0000000000e9' }));
  });

  it('loads the next page of a stage when that column is scrolled', async () => {
    const fake = mount([], { more: true });
    expect(await screen.findByRole('link', { name: 'Jane Doe' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Pat Ng' })).not.toBeInTheDocument();
    fireEvent.scroll(screen.getByRole('list', { name: 'People in New lead' }));
    expect(await screen.findByRole('link', { name: 'Pat Ng' })).toBeInTheDocument();
    expect(fake.callsTo('POST /people/query').some((c) => (c.body as { cursor?: string }).cursor === 'p2')).toBe(true);
  });

  it('R-DAY-2 R-STG-3: Move shows what the chosen stage will start before the change, and the toast says what it did in the server’s sentence', async () => {
    const fake = mount([], {
      previews: { active: { status: 200, body: STARTS } },
      stage: () => ({ status: 200, body: { stage: { stage: 'active', label: 'Active client' }, previousStage: 'new', rowVersion: 2, eventId: EVENT, automation: { started: 'Buyer plan' }, automationSentence: 'Buyer plan started.', stillRunning: null } }),
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    // nothing is chosen yet: nothing can be confirmed and no preview was asked for
    expect(within(dialog).getByRole('button', { name: 'Choose a stage' })).toBeDisabled();
    expect(fake.calls.filter((c) => c.path.includes('/stage/preview'))).toHaveLength(0);
    const active = within(dialog).getByRole('radio', { name: /Active client/ });
    await waitFor(() => expect(active).toBeEnabled());
    await u.click(active);
    expect(active).toBeChecked();
    expect(await within(dialog).findByText('Will start: Buyer plan. No message is due from it yet.')).toBeInTheDocument();
    expect(fake.callsTo(previewKey('active'))).not.toHaveLength(0);
    const confirm = within(dialog).getByRole('button', { name: 'Change to Active client' });
    expect(confirm).toHaveAccessibleDescription(/Will start: Buyer plan/);
    expect(within(dialog).getByTestId('stage-never-note')).toHaveTextContent('Changing the stage does not stop a running plan.');
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
    await u.click(confirm);
    await waitFor(() => expect(fake.callsTo(STAGE_POST)).toHaveLength(1));
    expect(fake.callsTo(STAGE_POST)[0]!.body).toEqual({ stage: 'active' });
    expect(await within(screen.getByTestId('people-toast')).findByText('Stage: Active client. Buyer plan started')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Move Jane Doe' })).toBeNull());
  });

  it('R-DAY-2 R-STG-5 E1250: Undo from the board says the plan the change started is still running, offers Stop, and the columns are read again', async () => {
    const fake = mount([], {
      previews: { active: { status: 200, body: STARTS } },
      stage: (b) =>
        b.undoOf
          ? { status: 200, body: { stage: { stage: 'new', label: 'New lead' }, previousStage: 'active', rowVersion: 3, eventId: '01900000-0000-7000-8000-0000000000ea', automation: null, stillRunning: { enrollmentId: ENROLLMENT, plan: 'Buyer plan', state: 'active', canStop: true } } }
          : { status: 200, body: { stage: { stage: 'active', label: 'Active client' }, previousStage: 'new', rowVersion: 2, eventId: EVENT, automation: { started: 'Buyer plan' }, automationSentence: 'Buyer plan started.', stillRunning: null } },
    });
    fake.on(`POST /enrollments/${ENROLLMENT}/stop`, { status: 200, body: { enrollment: { id: ENROLLMENT, state: 'stopped' }, changed: true } });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    const active = within(dialog).getByRole('radio', { name: /Active client/ });
    await waitFor(() => expect(active).toBeEnabled());
    await u.click(active);
    const confirm = within(dialog).getByRole('button', { name: 'Change to Active client' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await u.click(confirm);
    const toast = screen.getByTestId('people-toast');
    expect(await within(toast).findByText('Stage: Active client. Buyer plan started')).toBeInTheDocument();
    const countsBefore = fake.callsTo('GET /people/stage-counts').length;
    await u.click(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(fake.callsTo(STAGE_POST).at(-1)!.body).toEqual({ stage: 'new', undoOf: EVENT }));
    expect(await within(toast).findByText('Stage back to New lead. Buyer plan is still running; undo does not stop it.')).toBeInTheDocument();
    await waitFor(() => expect(fake.callsTo('GET /people/stage-counts').length).toBeGreaterThan(countsBefore));
    await u.click(within(toast).getByRole('button', { name: 'Stop Buyer plan' }));
    await waitFor(() => expect(fake.callsTo(`POST /enrollments/${ENROLLMENT}/stop`)).toHaveLength(1));
    expect(await within(toast).findByText('Stopped Buyer plan.')).toBeInTheDocument();
  });

  it('R-DAY-2 E1248: on a desktop, a drop never posts on its own: it opens Move with that stage chosen and its preview, and only the confirm changes the stage', async () => {
    desktop();
    const fake = mount([], { previews: { connected: { status: 200, body: STARTS } } });
    const card = (await screen.findByRole('link', { name: 'Jane Doe' })).closest('article')!;
    const target = await screen.findByRole('region', { name: /Connected, 0/ });
    fireEvent.dragStart(card);
    fireEvent.dragOver(target);
    fireEvent.drop(target);
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    await waitFor(() => expect(within(dialog).getByRole('radio', { name: /^Connected/ })).toBeChecked());
    expect(await within(dialog).findByText('Will start: Buyer plan. No message is due from it yet.')).toBeInTheDocument();
    // the drop itself changed nothing
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Change to Connected' }));
    await waitFor(() => expect(fake.callsTo(STAGE_POST)).toHaveLength(1));
    expect(fake.callsTo(STAGE_POST)[0]!.body).toEqual({ stage: 'connected' });
  });

  it('R-DAY-2 E1248: a drop that is cancelled changes nothing, and a drop on the card’s own stage opens nothing', async () => {
    desktop();
    const fake = mount();
    const card = (await screen.findByRole('link', { name: 'Jane Doe' })).closest('article')!;
    fireEvent.dragStart(card);
    fireEvent.drop(await screen.findByRole('region', { name: /New lead, 1/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.dragStart(card);
    fireEvent.drop(await screen.findByRole('region', { name: /Connected, 0/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
  });

  it('R-DAY-2 E1248: a drag that ended, or a drop already handled, is forgotten: a later drop that is not of a card opens nothing', async () => {
    desktop();
    const fake = mount();
    const card = (await screen.findByRole('link', { name: 'Jane Doe' })).closest('article')!;
    const target = await screen.findByRole('region', { name: /Connected, 0/ });
    // the card is let go outside every column: the drag ends with no drop
    fireEvent.dragStart(card);
    fireEvent.dragEnd(card);
    // something else is dropped on a column later (a file, a piece of text): it is not Jane's card
    fireEvent.dragOver(target);
    fireEvent.drop(target);
    expect(screen.queryByRole('dialog')).toBeNull();
    // a drop that was handled is forgotten too: after Cancel, a second drop with no card dragged opens nothing
    fireEvent.dragStart(card);
    fireEvent.drop(target);
    fireEvent.dragEnd(card);
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.drop(await screen.findByRole('region', { name: /Active client, 0/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
  });

  it('R-DAY-2 E1249: a stage the preview refuses cannot be confirmed, and a preview that cannot be read offers Try again, not the change', async () => {
    const fake = mount([], {
      previews: {
        active: { status: 200, body: { ...PREVIEW, allowed: false, lockedReason: 'STAGE_NEEDS_CONTACT' } },
        connected: { status: 500, body: { error: { code: 'INTERNAL_ERROR', requestId: 'r' } } },
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    const active = within(dialog).getByRole('radio', { name: /Active client/ });
    await waitFor(() => expect(active).toBeEnabled());
    await u.click(active);
    expect(await within(dialog).findByText('Locked for now: reach them first.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Change to Active client' })).toBeDisabled();
    await u.click(within(dialog).getByRole('radio', { name: /^Connected/ }));
    expect(await within(dialog).findByText("We couldn't check what this change would start, so it is not offered yet. Nothing was changed.")).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Change to Connected' })).toBeDisabled();
    const asked = fake.callsTo(previewKey('connected')).length;
    await u.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(fake.callsTo(previewKey('connected')).length).toBeGreaterThan(asked));
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
  });

  it('R-DAY-2 E1249: a preview that was read once and cannot be read again is not offered: the change waits for Try again to read it', async () => {
    const fake = mount();
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    const connected = within(dialog).getByRole('radio', { name: /^Connected/ });
    await waitFor(() => expect(connected).toBeEnabled());
    await u.click(connected);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Change to Connected' })).toBeEnabled());
    // the stage is picked again later, and this time its preview cannot be read; the earlier answer is still in memory
    fake.on(previewKey('connected'), { status: 500, body: { error: { code: 'INTERNAL_ERROR', requestId: 'r' } } });
    await u.click(within(dialog).getByRole('radio', { name: /Active client/ }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Change to Active client' })).toBeEnabled());
    const asked = fake.callsTo(previewKey('connected')).length;
    await u.click(connected);
    expect(await within(dialog).findByText(BOARD_PREVIEW_FAILED)).toBeInTheDocument();
    expect(fake.callsTo(previewKey('connected')).length).toBeGreaterThan(asked);
    expect(within(dialog).getByRole('button', { name: 'Change to Connected' })).toBeDisabled();
    await u.click(within(dialog).getByRole('button', { name: 'Change to Connected' }));
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
    // Try again reads it: the preview is on the screen again and the change is offered
    fake.on(previewKey('connected'), { status: 200, body: STARTS });
    await u.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByText('Will start: Buyer plan. No message is due from it yet.')).toBeInTheDocument();
    expect(within(dialog).queryByText(BOARD_PREVIEW_FAILED)).toBeNull();
    const confirm = within(dialog).getByRole('button', { name: 'Change to Connected' });
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
    await u.click(confirm);
    await waitFor(() => expect(fake.callsTo(STAGE_POST)).toHaveLength(1));
    expect(fake.callsTo(STAGE_POST)[0]!.body).toEqual({ stage: 'connected' });
  });

  it('R-DAY-2 E1249: while a preview that was read once is being read again, the change is not offered on the earlier answer', async () => {
    const fake = mount();
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    const connected = within(dialog).getByRole('radio', { name: /^Connected/ });
    await waitFor(() => expect(connected).toBeEnabled());
    await u.click(connected);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Change to Connected' })).toBeEnabled());
    // the next read of this preview is held open until the test lets it answer
    let answer: (r: Reply) => void = () => {};
    const held = new Promise<Reply>((resolve) => {
      answer = resolve;
    });
    fake.on(previewKey('connected'), () => held);
    await u.click(within(dialog).getByRole('radio', { name: /Active client/ }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Change to Active client' })).toBeEnabled());
    const asked = fake.callsTo(previewKey('connected')).length;
    await u.click(connected);
    await waitFor(() => expect(fake.callsTo(previewKey('connected')).length).toBeGreaterThan(asked));
    expect(within(dialog).getByRole('button', { name: 'Change to Connected' })).toBeDisabled();
    answer({ status: 200, body: STARTS });
    expect(await within(dialog).findByText('Will start: Buyer plan. No message is due from it yet.')).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Change to Connected' })).toBeEnabled());
    expect(fake.callsTo(STAGE_POST)).toHaveLength(0);
  });

  it('R-DAY-2: what the change will do, the locked reason and a preview that could not be read are each directly above the confirm button, in the part of Move that stays on screen', async () => {
    mount([], {
      previews: {
        under_contract: { status: 200, body: STARTS },
        active: { status: 200, body: { ...PREVIEW, allowed: false, lockedReason: 'STAGE_NEEDS_CONTACT' } },
        connected: { status: 500, body: { error: { code: 'INTERNAL_ERROR', requestId: 'r' } } },
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Move Jane Doe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move Jane Doe' });
    // the eight stages scroll in the body; the footer is the part a phone always shows (design/Dialog)
    const body = within(dialog).getByTestId('dialog-body');
    const footer = within(dialog).getByTestId('dialog-footer');
    expect(within(body).getByRole('radiogroup', { name: 'Stages' })).toBeInTheDocument();
    expect(within(footer).queryByRole('radio')).toBeNull();
    /** The element right before the confirm button: nothing sits between the preview and the button. */
    const aboveConfirm = (name: string) => within(footer).getByRole('button', { name }).previousElementSibling as HTMLElement;
    const pick = async (name: RegExp) => {
      const radio = within(body).getByRole('radio', { name });
      await waitFor(() => expect(radio).toBeEnabled());
      await u.click(radio);
    };
    // what the change will do
    await pick(/Under contract/);
    const starts = await within(dialog).findByText('Will start: Buyer plan. No message is due from it yet.');
    expect(aboveConfirm('Change to Under contract')).toContainElement(starts);
    await waitFor(() => expect(within(footer).getByRole('button', { name: 'Change to Under contract' })).toBeEnabled());
    // the locked reason
    await pick(/Active client/);
    const lockedLine = await within(dialog).findByText('Locked for now: reach them first.');
    expect(aboveConfirm('Change to Active client')).toContainElement(lockedLine);
    expect(within(footer).getByRole('button', { name: 'Change to Active client' })).toBeDisabled();
    // a preview that could not be read, with its Try again
    await pick(/^Connected/);
    const failed = await within(dialog).findByText(BOARD_PREVIEW_FAILED);
    expect(aboveConfirm('Change to Connected')).toContainElement(failed);
    expect(within(aboveConfirm('Change to Connected')).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: 'Change to Connected' })).toBeDisabled();
    // the footnote about what no stage change does stays under the stages
    expect(within(body).getByTestId('stage-never-note')).toBeInTheDocument();
  });

  it('on a desktop, a drop onto a locked stage is refused with the Move dialog’s explanation and does not post', async () => {
    desktop();
    const fake = mount(['connected']);
    const card = (await screen.findByRole('link', { name: 'Jane Doe' })).closest('article')!;
    const target = await screen.findByRole('region', { name: /Connected, 0/ });
    fireEvent.dragStart(card);
    fireEvent.drop(target);
    expect(await screen.findByText('Reach them first (a call, text, email or reply in their website chat), or close the lead.')).toBeInTheDocument();
    expect(fake.callsTo(`POST /contacts/${IDS.jane}/stage`)).toHaveLength(0);
    // R-DAY-2: the locked stage is shown locked in Move, is not chosen, and nothing can be confirmed
    const dialog = screen.getByRole('dialog', { name: 'Move Jane Doe' });
    expect(within(dialog).getByRole('radio', { name: /^Connected/ })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: /^Connected/ })).not.toBeChecked();
    expect(within(dialog).getByRole('button', { name: 'Choose a stage' })).toBeDisabled();
    expect(fake.callsTo(previewKey('connected'))).toHaveLength(0);
  });
});

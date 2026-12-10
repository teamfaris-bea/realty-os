// Stage pipeline: the eight fixed contact stages as columns. Drag a card on desktop, or tap Move
// (the phone has no drag: a stage switcher and a list). Counts and the cards are the people the
// viewer can see (RLS). A saved smart list and an agent narrow both. Scrolling a column loads the
// next page of people.
//
// A stage changes here the way it does on the person's page (R-DAY-2; R-STG-3, R-STG-5), with the same
// hook and components:
//   - Move opens the stages; choosing one shows what entering it will do, from the server's preview
//     (GET /contacts/:id/stage/preview through StagePreviewBlock: "Will start: <plan> …", "Keeps running:
//     <plan>" with Stop), and ONE button named for its effect ("Change to Connected") makes the change.
//     The button waits for the preview, and is not offered for a stage the preview refuses or a preview
//     that could not be read.
//   - A drop never posts. It opens that same confirm step with the dropped-on stage chosen; a locked
//     stage is shown locked, with why, and is not chosen.
//   - The change is useStageChange's: the toast says the stage and, in the server's own sentence, what the
//     entry started or why not, with Undo; an undo says a plan that keeps running is still running and
//     offers Stop when the server says this viewer may stop it.
import { type InfiniteData, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, type UIEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button, Dialog, EmptyState, Notice } from '../../design/index.js';
import { type ApiError, messageFor, useApi } from '../../shell/index.js';
import { intentLabel } from '../feed/lib/format.js';
import { AgentSheetsProvider } from '../feed/lib/AgentSheets.js';
import { PEOPLE_ERROR_MESSAGES, detailsKey } from '../people-edit/api.js';
import { useIsDesktop } from '../people-edit/hooks.js';
import { StageRow } from '../people-edit/StageChoices.js';
import { NeverNote, StagePreviewBlock } from '../people-edit/StagePreview.js';
import { LOCKED_FOR_NOW, effectLabel, useStagePreview } from '../people-edit/stageFlow.js';
import { useStageChange } from '../people-edit/useStageChange.js';
import { type PeoplePage, type PersonView, type SmartListView, useFilterOptions, usePeople, useSmartLists, useStageGuide } from '../people/api.js';
import type { StageGuideRow } from '../people/stageGuide.js';
import { boardDefinition, countLabel, stageDefinition } from './board.js';

interface StageCount {
  stage: string;
  count: number;
  capped: boolean;
}

export default function PipelinePage() {
  return (
    <AgentSheetsProvider>
      <Pipeline />
    </AgentSheetsProvider>
  );
}

/** The person whose Move step is open, and the stage chosen in it (null: none yet). */
interface Moving {
  person: PersonView;
  to: string | null;
}

/** Said in Move when the preview of the chosen stage could not be read: the change is not offered without it (R-DAY-2). */
export const BOARD_PREVIEW_FAILED = "We couldn't check what this change would start, so it is not offered yet. Nothing was changed.";

function Pipeline() {
  const api = useApi();
  const qc = useQueryClient();
  const desktop = useIsDesktop();
  const [params, setParams] = useSearchParams();
  const agent = params.get('agent');
  const listId = params.get('list');
  const phoneStage = params.get('stage') ?? 'new';
  const { stages, labelOf } = useStageGuide();
  const lists = useSmartLists();
  const options = useFilterOptions();
  const activeList = listId ? lists.data?.lists.find((l) => l.id === listId) : undefined;
  const board = boardDefinition(activeList ? { v: 1, all: activeList.definition.all ?? [], ...(activeList.definition.any ? { any: activeList.definition.any } : {}) } : null, agent);
  const counts = useQuery<{ counts: StageCount[] }, ApiError>({
    queryKey: ['people', 'stage-counts', listId ?? '', agent ?? ''],
    queryFn: ({ signal }) => {
      const q = new URLSearchParams();
      if (listId) q.set('list', listId);
      if (agent) q.set('owner', agent);
      const s = q.toString();
      return api.get(`/people/stage-counts${s ? `?${s}` : ''}`, { signal });
    },
  });
  const [moving, setMoving] = useState<Moving | null>(null);
  const drag = useRef<PersonView | null>(null);

  /**
   * R-DAY-2: a drop changes nothing. It opens Move for that person with the dropped-on stage chosen. The dragged
   * person is forgotten once the drop is handled, and when the drag ends without one (onDragPerson(null)), so a later
   * drop of something else (a file, a piece of text) never opens Move for the last card that was dragged.
   */
  const dropOn = (stage: string) => {
    const person = drag.current;
    drag.current = null;
    if (!person || person.stage === stage) return;
    setMoving({ person, to: stage });
  };

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  /** After a change or an undo the stage route answered: the columns, the counts and that person are read again. */
  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['people'] });
  }, [qc]);

  const countOf = (key: string) => counts.data?.counts.find((c) => c.stage === key);
  const openMove = (person: PersonView) => setMoving({ person, to: null });

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
      <p className="text-[14px] text-ink-muted">Showing people you can see.</p>
      <FilterBar
        agent={agent}
        listId={listId}
        members={options.data?.members ?? []}
        lists={lists.data?.lists ?? []}
        onAgent={(id) => setParam('agent', id)}
        onList={(id) => setParam('list', id)}
      />
      {counts.isError ? <Notice tone="error">{messageFor(counts.error, PEOPLE_ERROR_MESSAGES)}</Notice> : null}
      {desktop ? (
        <div tabIndex={0} role="region" aria-label="Stages" className="flex gap-3 overflow-x-auto pb-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          {stages.map((s) => (
            <Column
              key={s.key}
              label={s.label}
              count={countOf(s.key)}
              definition={stageDefinition(board, s.key)}
              onDragPerson={(p) => {
                drag.current = p;
              }}
              onDrop={() => dropOn(s.key)}
              onOpenMove={openMove}
            />
          ))}
        </div>
      ) : (
        <PhoneBoard
          stages={stages}
          selected={phoneStage}
          countOf={countOf}
          definition={stageDefinition(board, stages.some((s) => s.key === phoneStage) ? phoneStage : 'new')}
          onSelect={(key) => setParam('stage', key)}
          onOpenMove={openMove}
        />
      )}
      {moving ? (
        <MoveDialog
          key={moving.person.id}
          person={moving.person}
          to={moving.to}
          stages={stages}
          labelOf={labelOf}
          onChoose={(to) => setMoving((m) => (m ? { ...m, to } : m))}
          onClose={() => setMoving(null)}
          onChanged={refresh}
        />
      ) : null}
    </div>
  );
}

function FilterBar({
  agent,
  listId,
  members,
  lists,
  onAgent,
  onList,
}: {
  agent: string | null;
  listId: string | null;
  members: { userId: string; name: string; active: boolean }[];
  lists: SmartListView[];
  onAgent: (id: string | null) => void;
  onList: (id: string | null) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <label className="flex max-w-xs flex-col gap-1 text-[15px] font-medium text-ink">
        Agent
        <select value={agent ?? ''} onChange={(e) => onAgent(e.target.value || null)} className="min-h-tap rounded-xl border border-line bg-surface px-3 text-[17px] text-ink">
          <option value="">Everyone I can see</option>
          {members
            .filter((m) => m.active)
            .map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name}
              </option>
            ))}
        </select>
      </label>
      <div role="group" aria-label="Lists" className="flex gap-2 overflow-x-auto pb-1">
        <ListChip pressed={!listId} onClick={() => onList(null)}>
          Everyone
        </ListChip>
        {lists.map((l) => (
          <ListChip key={l.id} pressed={listId === l.id} onClick={() => onList(l.id)}>
            {l.name}
          </ListChip>
        ))}
      </div>
    </div>
  );
}

function ListChip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: string }) {
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick} className={`inline-flex min-h-tap shrink-0 items-center rounded-full border px-4 text-[15px] font-medium ${pressed ? 'border-accent bg-accent text-accent-ink' : 'border-line bg-surface text-ink'}`}>
      {children}
    </button>
  );
}

function Column({
  label,
  count,
  definition,
  onDragPerson,
  onDrop,
  onOpenMove,
}: {
  label: string;
  count: StageCount | undefined;
  definition: ReturnType<typeof stageDefinition>;
  /** The card whose drag began, or null when a drag ended. */
  onDragPerson: (p: PersonView | null) => void;
  onDrop: () => void;
  onOpenMove: (p: PersonView) => void;
}) {
  const n = count ? countLabel(count.count, count.capped) : '…';
  return (
    <section
      aria-label={`${label}, ${n}`}
      className="flex w-72 shrink-0 flex-col gap-2 rounded-2xl bg-surface-2 p-2"
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDrop();
      }}
    >
      <h2 className="flex items-baseline justify-between gap-2 px-1 text-[15px] font-semibold text-ink">
        <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
        <span className="text-[13px] font-medium text-ink-muted">{n}</span>
      </h2>
      <StagePeople definition={definition} label={label} draggable onDragPerson={onDragPerson} onOpenMove={onOpenMove} />
    </section>
  );
}

function PhoneBoard({
  stages,
  selected,
  countOf,
  definition,
  onSelect,
  onOpenMove,
}: {
  stages: readonly { key: string; label: string }[];
  selected: string;
  countOf: (key: string) => StageCount | undefined;
  definition: ReturnType<typeof stageDefinition>;
  onSelect: (key: string) => void;
  onOpenMove: (p: PersonView) => void;
}) {
  const current = stages.find((s) => s.key === selected) ?? stages[0];
  return (
    <div className="flex flex-col gap-3">
      <div role="tablist" aria-label="Stages" tabIndex={0} className="flex gap-2 overflow-x-auto pb-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent">
        {stages.map((s) => {
          const c = countOf(s.key);
          const n = c ? countLabel(c.count, c.capped) : '…';
          const on = s.key === (current?.key ?? selected);
          return (
            <button key={s.key} type="button" role="tab" aria-selected={on} onClick={() => onSelect(s.key)} className={`inline-flex min-h-tap shrink-0 items-center gap-2 rounded-full border px-4 text-[15px] font-medium ${on ? 'border-accent bg-accent text-accent-ink' : 'border-line bg-surface text-ink'}`}>
              {s.label}
              <span className={on ? 'text-accent-ink' : 'text-ink-muted'}>{n}</span>
            </button>
          );
        })}
      </div>
      <StagePeople definition={definition} label={current?.label ?? 'Stage'} pageScroll empty={<EmptyState icon="people" title="No one in this stage" />} onOpenMove={onOpenMove} />
    </div>
  );
}

/** The people in one stage. Scrolling near the bottom of this list loads the next page. */
function nearEnd(el: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 160;
}

function StagePeople({
  definition,
  label,
  draggable = false,
  pageScroll = false,
  empty,
  onDragPerson,
  onOpenMove,
}: {
  definition: ReturnType<typeof stageDefinition>;
  label: string;
  draggable?: boolean;
  /** Phone: the page scrolls, so the list stays in normal flow and clears the tab bar. */
  pageScroll?: boolean;
  empty?: ReactNode;
  onDragPerson?: (p: PersonView | null) => void;
  onOpenMove: (p: PersonView) => void;
}) {
  const q = usePeople({ kind: 'definition', definition, label });
  const people = (q.data as InfiniteData<PeoplePage> | undefined)?.pages.flatMap((p) => p.people) ?? [];
  const more = () => {
    if (q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage();
  };
  const moreRef = useRef(more);
  moreRef.current = more;
  const onScroll = (e: UIEvent<HTMLUListElement>) => {
    if (nearEnd(e.currentTarget)) moreRef.current();
  };
  useEffect(() => {
    if (!pageScroll) return;
    const onWindow = () => {
      const doc = document.documentElement;
      if (nearEnd({ scrollHeight: doc.scrollHeight, scrollTop: window.scrollY, clientHeight: window.innerHeight })) moreRef.current();
    };
    window.addEventListener('scroll', onWindow, { passive: true });
    return () => window.removeEventListener('scroll', onWindow);
  }, [pageScroll]);
  return (
    <>
      {q.isError ? <Notice tone="error">{messageFor(q.error, PEOPLE_ERROR_MESSAGES)}</Notice> : null}
      {q.isPending ? <p className="text-[15px] text-ink-muted">Loading</p> : null}
      {q.data && people.length === 0 ? (empty ?? <p className="px-1 py-2 text-[14px] text-ink-muted">No one here.</p>) : null}
      <ul aria-label={`People in ${label}`} className={pageScroll ? 'flex flex-col gap-2' : 'flex max-h-[70vh] flex-col gap-2 overflow-y-auto'} onScroll={onScroll}>
        {people.map((p) => (
          <li key={p.id}>
            <PersonCard person={p} draggable={draggable} onDragStart={onDragPerson ? () => onDragPerson(p) : undefined} onDragEnd={onDragPerson ? () => onDragPerson(null) : undefined} onMove={() => onOpenMove(p)} />
          </li>
        ))}
      </ul>
    </>
  );
}

function PersonCard({ person, draggable = false, onDragStart, onDragEnd, onMove }: { person: PersonView; draggable?: boolean; onDragStart?: () => void; onDragEnd?: () => void; onMove: () => void }) {
  const intent = intentLabel(person.intent);
  return (
    <article
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-3 py-2"
    >
      <div className="flex items-start gap-2">
        <Link to={`/contacts/${person.id}`} className="inline-flex min-h-tap min-w-tap flex-1 items-center text-[16px] font-medium text-ink underline-offset-2 hover:underline [overflow-wrap:anywhere]">
          {person.displayName}
        </Link>
        <Button variant="quiet" className="shrink-0" onClick={onMove} aria-label={`Move ${person.displayName}`}>
          Move
        </Button>
      </div>
      <p className="text-[14px] text-ink-muted">{[intent, person.owner?.displayName].filter(Boolean).join(' · ') || 'No owner'}</p>
    </article>
  );
}

/**
 * The confirm step of every stage change on the board (R-DAY-2). The stages are a set of choices; the chosen one's
 * preview is in the sheet's pinned footer, directly above the one primary button, which is named for its effect and
 * described by the preview's line: the two are on the screen together however far the stages are scrolled.
 * `to` is the chosen stage: none after Move, the dropped-on stage after a drop. A stage the person's details list
 * as locked is shown locked and is never the chosen one; the preview is asked for only once that is known.
 */
function MoveDialog({
  person,
  to,
  stages,
  labelOf,
  onChoose,
  onClose,
  onChanged,
}: {
  person: PersonView;
  to: string | null;
  stages: readonly StageGuideRow[];
  labelOf: (key: string) => string;
  onChoose: (stage: string) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const api = useApi();
  const why = useId();
  const effectId = useId();
  const q = useQuery<{ details: { stage: { locked: string[] } } }, ApiError>({
    queryKey: detailsKey(person.id),
    queryFn: ({ signal }) => api.get(`/contacts/${person.id}/details`, { signal }),
  });
  const locked = new Set(q.data?.details.stage.locked ?? []);
  const chosen = to !== null && to !== person.stage && !q.isPending && !locked.has(to) ? to : null;
  const preview = useStagePreview(person.id, chosen);
  const act = useStageChange(person.id, labelOf, { after: onChanged });
  // the change is offered only for a stage whose preview is on the screen and does not refuse it. An answer kept
  // from an earlier read is not that preview: after a read that failed (the "couldn't check" line is showing) or
  // while it is being read again, the change waits for the read that is on its way or for Try again
  const ready = chosen !== null && preview.data !== undefined && preview.data.allowed && !preview.isError && !preview.isFetching;
  const confirm = async () => {
    if (chosen === null || !ready) return;
    const r = await act.change(chosen, { from: person.stage });
    if (r.ok) onClose();
  };
  return (
    <Dialog
      title={`Move ${person.displayName}`}
      onClose={onClose}
      footer={
        <div className="flex flex-col gap-2">
          {act.error ? <Notice tone="error">{act.error}</Notice> : null}
          {/* the preview is directly above the button it describes, in the pinned footer: on a phone the eight stages
              scroll in the body, and what the change will do (or why it is not offered) is seen with the button */}
          {chosen === null ? null : preview.isError ? (
            <div className="flex flex-col gap-2 rounded-xl bg-surface-2 px-3 py-2 text-[15px] text-ink">
              <p id={effectId}>{BOARD_PREVIEW_FAILED}</p>
              <Button variant="secondary" className="self-start" pending={preview.isFetching} onClick={() => void preview.refetch()}>
                Try again
              </Button>
            </div>
          ) : (
            <StagePreviewBlock contactId={person.id} to={chosen} effectId={effectId} />
          )}
          <Button block pending={act.pending} disabled={!ready} aria-describedby={chosen ? effectId : undefined} onClick={() => void confirm()}>
            {chosen ? effectLabel(chosen, person.stage, labelOf) : 'Choose a stage'}
          </Button>
          <Button variant="secondary" block onClick={onClose}>
            Cancel
          </Button>
        </div>
      }
    >
      <p className="mb-2 text-[14px] text-ink-muted">Now in {labelOf(person.stage)}.</p>
      {q.isError ? <Notice tone="error">{messageFor(q.error, PEOPLE_ERROR_MESSAGES)}</Notice> : null}
      {locked.size > 0 ? (
        <p id={why} className="mb-3 rounded-xl bg-warn-soft px-3 py-2 text-[15px] text-ink">
          {PEOPLE_ERROR_MESSAGES.STAGE_NEEDS_CONTACT ?? LOCKED_FOR_NOW}
        </p>
      ) : null}
      <div role="radiogroup" aria-label="Stages" className="flex flex-col gap-1">
        {stages.map((s) => {
          const current = s.key === person.stage;
          return (
            <StageRow
              key={s.key}
              mode="select"
              compact
              brief={current}
              stage={s}
              badge={current ? 'Current' : undefined}
              locked={!current && locked.has(s.key)}
              lockedBy={why}
              selected={chosen === s.key}
              disabled={current || q.isPending || act.pending}
              onPick={() => onChoose(s.key)}
            />
          );
        })}
      </div>
      <NeverNote className="mt-3" />
    </Dialog>
  );
}

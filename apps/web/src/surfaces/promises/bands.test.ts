import { describe, expect, it } from 'vitest';
import type { TaskView } from '../feed/lib/types.js';
import { promiseBands } from './bands.js';

function task(id: string, dueAt: string | null, over: Partial<TaskView> = {}): TaskView {
  return {
    id,
    kind: 'promise',
    title: id,
    notes: null,
    dueAt,
    dueAllDay: false,
    dueTz: null,
    status: 'open',
    completedAt: null,
    assigneeUserId: 'me',
    contact: { id: 'c', name: 'Sam Lee' },
    dealId: null,
    listingId: null,
    createdByKind: 'user',
    needsReview: false,
    source: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...over,
  };
}

describe('promise bands', () => {
  const now = new Date(2026, 10, 21, 9, 0).getTime();

  it('puts overdue first, then today, then upcoming, soonest due first inside a band', () => {
    const bands = promiseBands(
      [
        task('later', new Date(2026, 10, 23, 9).toISOString()),
        task('soon', new Date(2026, 10, 21, 8).toISOString()),
        task('later-today', new Date(2026, 10, 21, 18).toISOString()),
        task('older', new Date(2026, 10, 20, 9).toISOString()),
        task('none', null),
      ],
      now,
    );
    expect(bands.map((b) => [b.title, b.tasks.map((t) => t.id)])).toEqual([
      ['Overdue', ['older', 'soon']],
      ['Today', ['later-today']],
      ['Upcoming', ['later']],
      ['No date', ['none']],
    ]);
  });

  it('R-DAY-4 E1252: an all-day promise is due through the end of its day in the task’s zone, and overdue only after it', () => {
    // all day on Nov 21 in Los Angeles: the day starts at 08:00Z and ends at 08:00Z on Nov 22
    const allDay = (id: string, dueAt: string) => task(id, dueAt, { dueAllDay: true, dueTz: 'America/Los_Angeles' });
    const nov21 = allDay('all-day-21', '2026-11-21T08:00:00.000Z');
    const nov22 = allDay('all-day-22', '2026-11-22T08:00:00.000Z');
    const titles = (at: string) => promiseBands([nov22, nov21], Date.parse(at)).map((b) => [b.title, b.tasks.map((t) => t.id)]);
    // noon in Los Angeles on the 21st: the day's own promise is Today, not Overdue from 00:00
    expect(titles('2026-11-21T20:00:00.000Z')).toEqual([
      ['Today', ['all-day-21']],
      ['Upcoming', ['all-day-22']],
    ]);
    // one minute before the day ends there it is still Today
    expect(titles('2026-11-22T07:59:00.000Z')).toEqual([
      ['Today', ['all-day-21']],
      ['Upcoming', ['all-day-22']],
    ]);
    // once the day has ended in the task's zone it is overdue, and the next day's is Today
    expect(titles('2026-11-22T08:00:00.000Z')).toEqual([
      ['Overdue', ['all-day-21']],
      ['Today', ['all-day-22']],
    ]);
  });

  it('R-DAY-4: a timed promise is unchanged: overdue from its own minute', () => {
    const timed = task('timed', '2026-11-21T20:00:00.000Z');
    expect(promiseBands([timed], Date.parse('2026-11-21T20:00:01.000Z'))[0]!.title).toBe('Overdue');
    expect(promiseBands([timed], Date.parse('2026-11-21T19:59:59.000Z'))[0]!.title).not.toBe('Overdue');
  });
});

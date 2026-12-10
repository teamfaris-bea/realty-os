// The lists' deadline is core's (R-DAY-4): what "overdue" and the shown date are for timed and all-day tasks.
import { describe, expect, it } from 'vitest';
import { ianaZone, instant } from '@realty/core/foundation';
import { taskDeadline } from '@realty/core/priority';
import { allDayWindow, formatDueDay, taskDueText, taskOverdue } from './taskDue.js';

describe('task due (R-DAY-4)', () => {
  const allDay = { dueAt: '2026-11-21T08:00:00.000Z', dueAllDay: true, dueTz: 'America/Los_Angeles' };

  it('R-DAY-4: the end of an all-day task’s day is core’s taskDeadline, for every hour of a year’s clock changes, in zones behind and ahead of UTC, and with no zone', () => {
    const zones = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Pacific/Auckland', null, 'Not/AZone'];
    const days = ['2026-03-07', '2026-03-08', '2026-03-29', '2026-04-05', '2026-09-27', '2026-10-25', '2026-11-01', '2026-12-31'];
    let compared = 0;
    for (const dueTz of zones) for (const d of days) for (let h = 0; h < 24; h += 1) {
      const dueAt = `${d}T${String(h).padStart(2, '0')}:30:00.000Z`;
      const core = taskDeadline({ dueAt: instant(Date.parse(dueAt)), dueAllDay: true, dueTz: ianaZone(dueTz) });
      expect(allDayWindow({ dueAt, dueAllDay: true, dueTz })?.end, `${dueAt} ${dueTz}`).toBe(core);
      compared += 1;
    }
    expect(compared).toBe(zones.length * days.length * 24);
  });

  it('R-DAY-4: an all-day task’s day is its local day in the task’s zone, whatever instant of that day is stored', () => {
    const day = { start: Date.parse('2026-11-21T08:00:00.000Z'), end: Date.parse('2026-11-22T08:00:00.000Z') };
    expect(allDayWindow(allDay)).toEqual(day);
    expect(allDayWindow({ ...allDay, dueAt: '2026-11-21T17:00:00.000Z' })).toEqual(day);
    // the day a clock change makes 25 hours long ends at the next local midnight, not 24 hours on
    expect(allDayWindow({ ...allDay, dueAt: '2026-11-01T07:00:00.000Z' })).toEqual({ start: Date.parse('2026-11-01T07:00:00.000Z'), end: Date.parse('2026-11-02T08:00:00.000Z') });
    expect(allDayWindow({ ...allDay, dueAllDay: false })).toBeNull();
    expect(allDayWindow({ dueAt: null, dueAllDay: true, dueTz: 'America/Los_Angeles' })).toBeNull();
  });

  it('R-DAY-4: overdue is after the end of the day for an all-day task, and after its own minute for a timed one', () => {
    expect(taskOverdue(allDay, Date.parse('2026-11-21T08:00:01.000Z'))).toBe(false);
    expect(taskOverdue(allDay, Date.parse('2026-11-22T07:59:59.000Z'))).toBe(false);
    expect(taskOverdue(allDay, Date.parse('2026-11-22T08:00:00.000Z'))).toBe(true);
    const timed = { ...allDay, dueAllDay: false };
    expect(taskOverdue(timed, Date.parse('2026-11-21T08:00:00.000Z'))).toBe(false);
    expect(taskOverdue(timed, Date.parse('2026-11-21T08:00:01.000Z'))).toBe(true);
    expect(taskOverdue({ dueAt: null }, Date.parse('2026-11-21T08:00:01.000Z'))).toBe(false);
  });

  it('R-DAY-4: an all-day date is said as a day in the task’s zone, with no time; a timed one keeps its time', () => {
    expect(formatDueDay('2026-11-21T08:00:00.000Z', 'America/Los_Angeles')).toBe('Sat, Nov 21');
    // 03:00Z on the 22nd is still the 21st in Los Angeles
    expect(taskDueText({ dueAt: '2026-11-22T03:00:00.000Z', dueAllDay: true, dueTz: 'America/Los_Angeles' })).toBe('Sat, Nov 21');
    expect(taskDueText({ dueAt: '2026-11-21T08:00:00.000Z', dueAllDay: false, dueTz: null })).toMatch(/\d{1,2}:\d{2}/);
    expect(taskDueText({ dueAt: null })).toBeNull();
  });
});

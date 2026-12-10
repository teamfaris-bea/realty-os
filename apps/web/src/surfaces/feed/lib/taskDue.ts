// When a task is due, for the screens that list tasks (Tasks, Promises, the contact page's Tasks; R-DAY-4).
//
// The deadline is core's (`taskDeadline`, the rule Today and the team queue use: R-TODAY-3, R-TODAY-19, R-TEAMQ-4):
// a timed task's due instant; for an ALL-DAY task the end of its due day in the task's own zone. So an all-day task
// is due through its whole day, wherever the viewer is, and is overdue only once that day has ended there. It used to
// be called overdue from 00:00 of its day, because its stored instant was compared like a timed one.
//
// An all-day task has no time, so none is shown: its date is said as a day, read in the task's zone.
import { DAY_MS, addLocalDays, ianaZone, instant, startOfLocalDay } from '@realty/core/foundation';
import { formatDateTime } from './format.js';
import type { TaskView } from './types.js';

export type TaskDue = Pick<TaskView, 'dueAt'> & Partial<Pick<TaskView, 'dueAllDay' | 'dueTz'>>;

/** [start, end) of an all-day task's day, in epoch ms; null for a timed or undated task. */
export function allDayWindow(t: TaskDue): { start: number; end: number } | null {
  if (!t.dueAt || !t.dueAllDay) return null;
  const ms = Date.parse(t.dueAt);
  if (!Number.isSafeInteger(ms)) return null;
  const at = instant(ms);
  // a zone this device does not know is treated as no zone (core: the 24 hours from the due instant)
  const zone = ianaZone(t.dueTz);
  // core's `taskDeadline` for an all-day task, written on the foundation helpers: `@realty/core/priority` is not loaded
  // in the browser (src/test/coreRuntimeImports.test.ts). taskDue.test.ts holds the two equal.
  if (zone === null) return { start: at, end: at + DAY_MS };
  const start = startOfLocalDay(at, zone);
  return { start, end: addLocalDays(start, 1, zone) };
}

/**
 * Past its deadline at `now`. A timed task: after its due instant, as before. An all-day task: once its day has
 * ended in the task's zone (core `taskDeadline`), never from the start of that day.
 */
export function taskOverdue(t: TaskDue, now: number): boolean {
  if (!t.dueAt) return false;
  const day = allDayWindow(t);
  return day ? now >= day.end : Date.parse(t.dueAt) < now;
}

/** "Fri, Nov 20": the day of an all-day task, in the task's zone (the viewer's when the zone is unknown). No time. */
export function formatDueDay(iso: string, zone: string | null | undefined): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const z = ianaZone(zone);
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(z ? { timeZone: z } : {}) }).format(d);
}

/** A task's due date as the lists say it: a day for an all-day task, a day and time otherwise; null when undated. */
export function taskDueText(t: TaskDue): string | null {
  if (!t.dueAt) return null;
  return t.dueAllDay ? formatDueDay(t.dueAt, t.dueTz) : formatDateTime(t.dueAt);
}

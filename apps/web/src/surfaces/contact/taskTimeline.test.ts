import { describe, expect, it } from 'vitest';
import { taskTimelineText } from './taskTimeline.js';

describe('R-DAY-6: task timeline sentence', () => {
  it('names an open promise', () => {
    expect(taskTimelineText('promise:open', 'Send the comps')).toBe('Promise: Send the comps');
  });

  it('E1257: a done promise reads "Promise done", never "kept": Done is all the record knows', () => {
    expect(taskTimelineText('promise:done', 'Send the comps')).toBe('Promise done: Send the comps');
    expect(taskTimelineText('promise:done', '  ')).toBe('Promise done: Promise');
    for (const kind of ['todo', 'callback', 'promise', 'follow_up', 'document']) {
      for (const status of ['open', 'done', 'canceled']) expect(taskTimelineText(`${kind}:${status}`, 'Send the comps')).not.toMatch(/kept/i);
    }
  });

  it('names the other kinds, and a canceled task', () => {
    expect(taskTimelineText('todo:open', 'Call the lender')).toBe('Task: Call the lender');
    expect(taskTimelineText('callback:done', 'Call back')).toBe('Done: Call back');
    expect(taskTimelineText('follow_up:canceled', 'Check in')).toBe('Canceled: Check in');
  });

  it('is null for a row that is not a task', () => {
    expect(taskTimelineText('offer_accepted', 'OFFER_ACCEPTED')).toBeNull();
    expect(taskTimelineText(null, 'Send the comps')).toBeNull();
  });
});

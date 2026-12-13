import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daySegments, positionSessions } from '../src/components/calendar/calendarEvents.ts';
import { reviewInterval } from '../src/components/flashcards/review.ts';

const date = '2026-12-12';
const event = (id, startTime, endTime) => ({ id, startTime, endTime, date, endDate: date });

test('a chain of overlapping classes reuses free columns without hiding a class', () => {
  const positioned = positionSessions([
    event('third', '10:30', '11:30'), event('second', '09:30', '11:00'),
    event('first', '09:00', '10:00'), event('separate', '11:30', '12:30'),
  ]);
  assert.deepEqual(positioned.map(({ session, lane, columns }) => [session.id, lane, columns]), [
    ['first', 0, 2], ['second', 1, 2], ['third', 0, 2], ['separate', 0, 1],
  ]);
});

test('cross-midnight classes are clipped for each day and retain their original id', () => {
  const events = [{ ...event('late', '23:00', '00:30'), endDate: '2026-12-13' }];
  const [first] = daySegments(events, date);
  const [next] = daySegments(events, '2026-12-13');
  assert.deepEqual([first.startTime, first.endTime, next.startTime, next.endTime], ['23:00', '24:00', '00:00', '00:30']);
  assert.equal(first.id, next.id);
  assert.deepEqual(daySegments(events, '2026-12-14'), []);
});

test('the review forecast and stored dates use the same capped schedule', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(reviewInterval), [0, 1, 3, 7, 14, 30, 30, 30]);
});

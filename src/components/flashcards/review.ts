const intervals = [0, 1, 3, 7, 14, 30];

export function reviewInterval(streak: number) {
  return intervals[Math.min(Math.max(0, streak), intervals.length - 1)];
}

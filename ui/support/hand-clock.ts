import type { Schedule } from "$lib/schedule.ts";

/** Timers on a clock that only `wait` moves. It runs what is due when it is called, and a
 * callback armed meanwhile needs another `wait`, as a real timer needs another task. */
export function handClock(): { schedule: Schedule; wait: (ms: number) => void } {
  let now = 0;
  const timers = new Set<{ fn: () => void; due: number }>();
  return {
    schedule(fn, ms) {
      const timer = { fn, due: now + ms };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    wait(ms) {
      now += ms;
      for (const timer of [...timers].filter(({ due }) => due <= now)) {
        timers.delete(timer);
        timer.fn();
      }
    },
  };
}

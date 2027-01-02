/** setTimeout-shaped: runs `fn` after `ms` and returns its cancel. */
export type Schedule = (fn: () => void, ms: number) => () => void;

export const schedule: Schedule = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

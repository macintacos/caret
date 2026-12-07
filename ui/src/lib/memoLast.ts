/** Wrap `compute` so a call with the last arguments, each the same by identity,
 * returns the last result — the same reference — without recomputing. */
export function memoLast<A extends unknown[], T>(compute: (...args: A) => T): (...args: A) => T {
  let last: { args: A; value: T } | undefined;
  return (...args) => {
    if (last === undefined || !sameArgs(last.args, args)) last = { args, value: compute(...args) };
    return last.value;
  };
}

function sameArgs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((arg, i) => Object.is(arg, b[i]));
}

/**
 * `itemAt(list, index)`: a list's element that a test is about to use, or a thrown error that
 * says which one was missing. Under `noUncheckedIndexedAccess` a `list[0]` is
 * `T | undefined`; inside an `expect(...)` an optional chain (`list[0]?.x`) keeps the assertion
 * honest, but a value a test goes on to USE (an argument, a call, a destructure) needs one: the
 * test fails at that line, with the index and the length, instead of a `TypeError` further on or
 * a `!` that hides it. A negative index counts from the end, as in `Array.prototype.at`.
 */
export function itemAt<T>(list: readonly T[], index: number): T {
  const item = list.at(index);
  if (item === undefined) {
    throw new Error(`expected an element at index ${index}, but the list has ${list.length}`);
  }
  return item;
}

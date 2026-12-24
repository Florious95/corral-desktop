/**
 * `prev` when it holds exactly the same entries as `next` (objects by field, arrays by index),
 * else `next`. Lets unchanged model objects keep their identity, so nothing re-renders for them.
 */
export function keepSame(prev, next) {
  if (!prev || !next) return next;
  const keys = Object.keys(next);
  return keys.length === Object.keys(prev).length
    && keys.every((key) => Object.hasOwn(prev, key) && Object.is(prev[key], next[key])) ? prev : next;
}

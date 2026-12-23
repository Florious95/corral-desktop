/** Pinned directories: a sorted list of full paths kept in local storage only. */

export const PINS_KEY = 'corral.pinnedDirectories';

const ascending = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function normalizePins(value) {
  if (!Array.isArray(value) || !value.every((path) => typeof path === 'string' && path)) return [];
  return [...new Set(value)].sort(ascending);
}

/** Moves `path` to the wanted state; the same array comes back when nothing changes. */
export function setPinned(pins, path, pinned) {
  if (!path || pins.includes(path) === pinned) return pins;
  return (pinned ? [...pins, path] : pins.filter((pin) => pin !== path)).sort(ascending);
}

/** Pinned directories first; each group by case-insensitive name, then path, then key. */
export function orderSpaces(spaces, pins) {
  const pinned = new Set(pins);
  return [...spaces].sort((a, b) => pinned.has(b.cwd) - pinned.has(a.cwd)
    || ascending(a.name.toLowerCase(), b.name.toLowerCase())
    || ascending(a.cwd, b.cwd)
    || ascending(a.key, b.key));
}

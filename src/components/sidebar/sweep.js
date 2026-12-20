export const PICK_LIMIT = 5;

export function sweepPicks(keys, pressIndex, currentIndex) {
  if (currentIndex < pressIndex) {
    return keys.slice(Math.max(currentIndex, pressIndex + 1 - PICK_LIMIT), pressIndex + 1);
  }
  return keys.slice(pressIndex, Math.min(currentIndex + 1, pressIndex + PICK_LIMIT));
}

export function togglePick(picks, key) {
  if (picks.includes(key)) return picks.filter((picked) => picked !== key);
  return picks.length < PICK_LIMIT ? [...picks, key] : picks;
}

export function prunePicks(picks, keys) {
  const kept = picks.filter((key) => keys.includes(key));
  return kept.length === picks.length ? picks : kept;
}

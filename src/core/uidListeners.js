/** Listeners keyed by session uid: an event reaches only that uid's own, in the order they were added. */
export function createUidListeners() {
  const byUid = new Map();
  return {
    /** @returns {() => void} removes this one registration; calling it again does nothing */
    add(uid, fn) {
      const entry = { fn };
      if (!byUid.has(uid)) byUid.set(uid, new Set());
      byUid.get(uid).add(entry);
      return () => {
        const own = byUid.get(uid);
        if (own?.delete(entry) && own.size === 0) byUid.delete(uid);
      };
    },
    emit(uid, value) {
      for (const { fn } of byUid.get(uid) ?? []) fn(value);
    },
  };
}

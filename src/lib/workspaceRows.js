import { normalizeCwd } from './wslPath.js';

/**
 * basename labels, extended leftwards one path segment at a time until each colliding group is
 * unique (§2.3). Equal directories can never separate, so the loop stops when nothing grows.
 */
export function directoryLabels(cwds) {
  const segs = cwds.map((cwd) => String(cwd || '').split('/').filter(Boolean));
  const tail = (i, depth) => segs[i].slice(-depth).join('/') || '/';
  const labels = segs.map((_, i) => tail(i, 1));
  for (let depth = 2; depth <= 32; depth++) {
    const groups = new Map();
    labels.forEach((l, i) => groups.set(l, [...(groups.get(l) || []), i]));
    let grew = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const i of group) {
        const next = tail(i, depth);
        if (next !== labels[i]) { labels[i] = next; grew = true; }
      }
    }
    if (!grew) break;
  }
  return labels;
}

/** Directory a sidebar selection or a per-device space key stands for; all / fav stay as they are. */
export function directoryOf(key) {
  if (typeof key !== 'string') return 'all';
  if (key === 'all' || key === 'fav') return key;
  const sep = key.startsWith('/') ? -1 : key.indexOf('::');
  return normalizeCwd(sep < 0 ? key : key.slice(sep + 2));
}

/** One sidebar row per directory, whichever devices it is on, in order of first appearance. */
export function mergeWorkspaceRows(workspaces) {
  const rows = new Map();
  for (const w of workspaces) {
    const cwd = normalizeCwd(w.cwd);
    if (!rows.has(cwd)) rows.set(cwd, { cwd, members: [], sessions: [], reported: w.aggregateState });
    const row = rows.get(cwd);
    row.members.push({ deviceId: w.deviceId, spaceKey: w.spaceKey });
    row.sessions.push(...(w.sessions || []));
  }
  const names = directoryLabels([...rows.keys()]);
  return [...rows.values()].map(({ cwd, members, sessions, reported }, i) => {
    const has = (state) => (s) => s.state === state || s.status === state;
    const workingCount = sessions.filter(has('working')).length;
    return {
      key: cwd,
      cwd,
      name: names[i],
      members,
      sessions,
      count: sessions.length,
      workingCount,
      state: workingCount > 0 ? 'working' : sessions.some(has('idle')) ? 'idle' : (reported || 'unknown'),
    };
  });
}

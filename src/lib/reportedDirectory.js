import { normalizeCwd } from './wslPath.js';

/** Normalized absolute path from an OSC 7 payload (`file://` URL or plain absolute path), else null. */
export function parseReportedDirectory(payload) {
  if (typeof payload !== 'string') return null;
  let path = payload;
  const url = /^file:\/\/[^/]*(\/.*)$/i.exec(payload);
  if (url) {
    try { path = decodeURIComponent(url[1]); } catch { return null; }
    path = path.replace(/^\/(?=[a-z]:[\\/])/i, '');
  } else if (!path.startsWith('/')) return null;
  const cwd = normalizeCwd(path);
  if (!cwd.startsWith('/') || cwd.startsWith('//')) return null;
  return cwd.replace(/\/+$/, '') || '/';
}

/** Shortest path tail that no other directory in `workspaces` is already labelled with. */
function labelFor(cwd, workspaces) {
  const segments = cwd.split('/').filter(Boolean);
  for (let depth = 1; depth < segments.length; depth++) {
    const label = segments.slice(-depth).join('/');
    if (!workspaces.some((w) => w.cwd !== cwd && w.label === label)) return label;
  }
  return segments.join('/') || '/';
}

/**
 * Shows each session under the directory its terminal reported (uid → cwd). A moved session keeps
 * `homeSpaceKey`, the directory its host lists it in, which favorites stay keyed by.
 */
export function applyReportedDirectories(workspaces, reported) {
  const moved = [];
  const out = workspaces.map((w) => {
    const stays = w.sessions.filter((s) => (reported.get(s.uid) ?? w.cwd) === w.cwd);
    if (stays.length === w.sessions.length) return w;
    for (const s of w.sessions) if (!stays.includes(s)) moved.push([w, s]);
    return { ...w, sessions: stays, emptied: stays.length === 0 };
  });
  if (moved.length === 0) return workspaces;
  for (const [from, s] of moved) {
    const cwd = reported.get(s.uid);
    const session = { ...s, cwd, homeSpaceKey: from.spaceKey };
    const spaceKey = `${from.deviceId}::${cwd}`;
    const at = out.findIndex((w) => w.spaceKey === spaceKey);
    if (at >= 0) out[at] = { ...out[at], sessions: [...out[at].sessions, session], emptied: false };
    else out.push({ ...from, spaceKey, cwd, label: labelFor(cwd, out), aggregateState: s.state, sessions: [session] });
  }
  return out.filter((w) => !w.emptied);
}

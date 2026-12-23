/**
 * Pure sidebar / New Agent intents (Stage 1 H3, K1). No clocks, storage or traffic.
 */
import { directoryOf } from './workspaceRows.js';

const FIXED_SPACES = new Set(['all', 'fav']);

/**
 * H3: keep an explicit Space while its key exists (All / Favorites always do),
 * otherwise reset to All. Keep the same Agent row only while it is visible in
 * the resolved Space; never substitute another row.
 *
 * @param {{spaceKey:string|null, agentUid:string|null}} selection
 * @param {Set<string>} spaceKeys        real Space keys currently projected
 * @param {Set<string>} visibleAgentUids rows visible in the resolved Space
 * @returns {{spaceKey:string, agentUid:string|null}}
 */
export function resolveSidebarSelection({ spaceKey, agentUid } = {}, spaceKeys, visibleAgentUids) {
  const keep = FIXED_SPACES.has(spaceKey) || (typeof spaceKey === 'string' && spaceKeys?.has(spaceKey));
  return {
    spaceKey: keep ? spaceKey : 'all',
    agentUid: agentUid && visibleAgentUids?.has(agentUid) ? agentUid : null,
  };
}

/**
 * K1 anchor. A directory uses its active session if present, else its first live
 * session, whichever device either is on; All / Favorites use only the focused
 * visible session.
 *
 * @param {string|null} spaceKey
 * @param {string|null} activeUid
 * @param {Array<{uid:string,deviceId:string,ref:string,cwd:string,name:string,spaceKey:string}>} sessions ordered live eligible sessions
 * @returns {Object|null}
 */
export function resolveNewAgentAnchor(spaceKey, activeUid, sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const focused = activeUid ? list.find((s) => s.uid === activeUid) : null;
  if (!spaceKey || FIXED_SPACES.has(spaceKey)) return focused || null;
  const directory = directoryOf(spaceKey);
  const here = (s) => directoryOf(s.spaceKey) === directory;
  return focused && here(focused) ? focused : list.find(here) || null;
}

/**
 * K1: plain Ctrl+N only; never while repeating, composing (IME keyCode 229),
 * editing text or inside a dialog.
 *
 * @returns {boolean}
 */
export function isNewAgentShortcut({
  key, ctrlKey, altKey, shiftKey, metaKey, repeat, isComposing, keyCode, editing, modal,
} = {}) {
  return (key === 'n' || key === 'N') && ctrlKey === true && !altKey && !shiftKey && !metaKey
    && !repeat && !isComposing && keyCode !== 229 && !editing && !modal;
}

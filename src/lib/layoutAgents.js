import { keepSame } from './keepSame.js';

/**
 * Agents shown by saved panes (Tab titles, pane hosts, keyboard focus).
 *
 * A pane whose session is momentarily unlisted (filtered host, listing gap,
 * reconnect) keeps its last-known identity with an unknown status, so its
 * title is not a raw uid. Metadata is held only for sessions the workspace
 * still owns (tab leaves + preview); a session leaving the workspace, or one
 * that was never opened, is not retained.
 *
 * @param {Map<string,Object>} live      uid → agent currently listed
 * @param {Iterable<string>} owned       uids the workspace references
 * @param {Map<string,Object>} previous  the `known` map of the previous call
 * @returns {{ byKey: Map<string,Object>, known: Map<string,Object> }}
 */
export function projectLayoutAgents(live, owned, previous) {
  const byKey = new Map(live);
  const known = new Map();
  for (const uid of owned) {
    let agent = live.get(uid) || previous.get(uid);
    if (!agent) continue;
    if (!live.has(uid)) {
      agent = keepSame(agent, { ...agent, state: 'unknown', status: 'unknown' });
      byKey.set(uid, agent);
    }
    known.set(uid, agent);
  }
  return { byKey, known };
}

/** Keyboard focus follows the active pane even while it is unlisted; never a neighbour. */
export function focusedAgent(activeUid, byKey, panes) {
  return activeUid ? (byKey.get(activeUid) || { key: activeUid }) : (panes[0] || null);
}

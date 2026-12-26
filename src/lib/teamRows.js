import { orderRows } from './sidebarOrder.js';
import { sortAgents } from '../components/sidebar/agentWindow.js';

/**
 * Display rows of the session list, in visual order.
 *
 * Reads only these fields of a session row: `key`, `fav`, `team` (empty or missing: no team),
 * `spaceKey` (its directory, whichever device it is on) and `spaceName` (the name of that directory row).
 *
 * @param {Object[]} agents                      session rows in list order; never changed
 * @param {Object} [options]
 * @param {'topDown'|'bottomUp'} [options.order]
 * @param {boolean} [options.grouped]            false: one flat list without headings (Favourites)
 * @param {boolean} [options.showFolder]         true: headings carry the directory name (All Spaces)
 * @returns {Array<{type:'agent',key:string,agent:Object}
 *   |{type:'team',key:string,team:string,folder:string|null,count:number}>}
 */
export function teamRows(agents, { order = 'topDown', grouped = true, showFolder = false } = {}) {
  // Stub: today's flat order. Grouping follows.
  void grouped;
  void showFolder;
  return orderRows(sortAgents(agents), order).map((agent) => ({ type: 'agent', key: agent.key, agent }));
}

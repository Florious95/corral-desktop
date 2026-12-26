import { orderRows } from './sidebarOrder.js';
import { directoryOf } from './workspaceRows.js';
import { sortAgents } from '../components/sidebar/agentWindow.js';

/**
 * Display rows of the session list, in visual order: the sessions without a team, then one heading and
 * its sessions per directory and team. Bottom-up mirrors everything except a heading's place above its sessions.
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
  const section = (list) => orderRows(sortAgents(list), order).map((agent) => ({ type: 'agent', key: agent.key, agent }));
  if (!grouped) return section(agents);

  const loose = [];
  const groups = new Map(); // insertion order: where each group first appears
  for (const agent of agents) {
    if (!agent.team) { loose.push(agent); continue; }
    const key = JSON.stringify(['team', directoryOf(agent.spaceKey), agent.team]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(agent);
  }
  const teams = orderRows([...groups], order).flatMap(([key, list]) => [
    {
      type: 'team', key, team: list[0].team, folder: (showFolder && list[0].spaceName) || null, count: list.length,
    },
    ...section(list),
  ]);
  return order === 'bottomUp' ? [...teams, ...section(loose)] : [...section(loose), ...teams];
}

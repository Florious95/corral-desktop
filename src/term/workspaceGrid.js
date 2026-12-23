/**
 * D1/W4 settled-grid gate for the desktop geometry send path. Pure.
 *
 * @param {{phase:'preview'|'cancel'|'settled', ready:boolean, subscribed:boolean,
 *   desktopOwns:boolean, lastSent:{rows:number,cols:number}|null, next:{rows:number,cols:number}|null}} input
 * @returns {{rows:number,cols:number}|null} the grid to send, or null for none
 */
export function settledWorkspaceResize({ phase, ready, subscribed, desktopOwns, lastSent, next } = {}) {
  const valid = (g) => Number.isInteger(g?.rows) && Number.isInteger(g?.cols) && g.rows > 0 && g.cols > 0;
  if (phase !== 'settled' || !ready || !subscribed || !desktopOwns || !valid(lastSent) || !valid(next)) return null;
  if (lastSent.rows === next.rows && lastSent.cols === next.cols) return null;
  return { rows: next.rows, cols: next.cols };
}

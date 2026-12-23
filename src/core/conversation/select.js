/**
 * The sessions of one host that keep a conversation channel: visible panes first, then tab order.
 * @param {{visible:Iterable<string>,open:Iterable<string>,eligible:Iterable<string>,limit?:number}} arg
 * @returns {string[]}
 */
export function selectConversations({ visible, open, eligible, limit = 8 }) {
  const allowed = new Set(eligible);
  return [...new Set([...visible, ...open])].filter((ref) => allowed.has(ref)).slice(0, limit);
}

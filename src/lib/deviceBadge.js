/** Text and tooltip of a session's device badge: the full device name. */
export function deviceBadgeText(name, url) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (text) return text;
  try { return new URL(url).hostname || 'Device'; } catch { return 'Device'; }
}

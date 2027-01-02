// Display only. Pi's expansion is a whole user message, never a tag to replace inside arbitrary text.
const HEADER = /^<skill name="([^"\n]+)" location="[^"\n]+">(\n|$)/;
const CUT_LOCATION = /^<skill name="([^"\n]+)" location="[^"\n]*$/;
const MARKER = 'References are relative to ';
const CLOSE = '\n</skill>';

export function parseSkillInvocation(message) {
  const header = HEADER.exec(message);
  if (!header?.[2]) return null;
  const start = header[0].length;
  for (let end = message.indexOf(CLOSE, start); end >= 0; end = message.indexOf(CLOSE, end + CLOSE.length)) {
    const after = end + CLOSE.length;
    if (after !== message.length && !message.startsWith('\n\n', after)) continue;
    const name = header[1];
    const request = message.slice(after).trim();
    const displayText = '/skill:' + name + (request ? '\n\n' + request : '');
    return { name, body: message.slice(start, end), request, displayText };
  }
  return null;
}

/** A cut is never evidence of a request, even if the preview contains a plausible closing line. */
export function skillPreviewName(text) {
  const header = HEADER.exec(text);
  if (!header) return CUT_LOCATION.exec(text)?.[1] ?? null;
  const rest = text.slice(header[0].length);
  if (rest.startsWith(MARKER) || MARKER.startsWith(rest)) return header[1];
  return parseSkillInvocation(text)?.name ?? null;
}

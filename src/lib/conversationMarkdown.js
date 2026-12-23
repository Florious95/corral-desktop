/*
 * The Markdown subset conversation rows show. Everything returned is plain text with a role; nothing here
 * produces HTML. Blocks:
 *   { type:'heading', level, inline } | { type:'paragraph', inline } | { type:'item', marker, depth, inline }
 *   { type:'quote', inline } | { type:'rule' } | { type:'code', language, code, closed }
 *   { type:'table', align:(''|'left'|'center'|'right')[], header:inline[], rows:inline[][] }
 * inline = { type:'text'|'bold'|'code'|'link', text, href? }[]
 */

const MAX_OUTPUT_LINES = 600;
const MAX_OUTPUT_BYTES = 96 << 10;

/** The address when it is a web page with a host name or a mail address; otherwise null. */
export function safeLink(href) {
  if (typeof href !== 'string' || href.length > 2048 || /[\u0000-\u0020\u007f]/.test(href)) return null;
  if (/^mailto:[^@]+@[^@]+$/i.test(href)) return href;
  if (!/^https?:\/\/[^/?#]/i.test(href)) return null;
  try { return new URL(href).hostname ? href : null; } catch { return null; }
}

/** A bare address ends before closing punctuation; a bracket stays when the address opened it. */
function trimAddress(address) {
  let text = address;
  for (;;) {
    const last = text.at(-1);
    if (/[.,;:!?'"，。；：！？、）》」』】]/.test(last)
      || (last === ')' && !text.includes('('))
      || (last === ']' && !text.includes('['))) text = text.slice(0, -1);
    else return text;
  }
}

const INLINE = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]*?\S)\*\*|\[([^\]\n]+)\]\(\s*<?([^\s)<>]+(?:\([^\s()]*\)[^\s)<>]*)?)>?(?:\s+"[^"\n]*")?\s*\)|https?:\/\/[^\s<>`*]+/gi;

export function parseInline(source) {
  const out = [];
  const text = (value) => {
    if (!value) return;
    if (out.at(-1)?.type === 'text') out.at(-1).text += value;
    else out.push({ type: 'text', text: value });
  };
  let last = 0;
  INLINE.lastIndex = 0;
  for (let m = INLINE.exec(source); m; m = INLINE.exec(source)) {
    text(source.slice(last, m.index));
    last = INLINE.lastIndex;
    if (m[1]) out.push({ type: 'code', text: m[2].replace(/^ (.*\S.*) $/s, '$1') });
    else if (m[3] !== undefined) out.push({ type: 'bold', text: m[3] });
    else if (m[4] !== undefined) {
      const href = safeLink(m[5]);
      if (href) out.push({ type: 'link', text: m[4], href });
      else text(m[4]);
    } else {
      const address = trimAddress(m[0]);
      const href = safeLink(address);
      if (href) out.push({ type: 'link', text: address, href });
      else text(address);
      last = m.index + address.length;
      INLINE.lastIndex = last;
    }
  }
  text(source.slice(last));
  return out;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function cells(line) {
  const parts = line.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1').split(/(?<!\\)\|/);
  return parts.map((part) => part.trim().replaceAll('\\|', '|'));
}

export function parseMarkdown(text) {
  const lines = String(text ?? '').replaceAll('\r\n', '\n').split('\n');
  const blocks = [];
  let open = null; // paragraph, item or quote that the next line may continue
  const close = () => {
    if (!open) return;
    const { lines: body, ...block } = open;
    blocks.push({ ...block, inline: parseInline(body.join('\n')) });
    open = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let m;
    if ((m = FENCE.exec(line))) {
      close();
      const [, fence, info] = m;
      const end = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}\\s*$`);
      const code = [];
      let closed = false;
      while (++i < lines.length) {
        if (end.test(lines[i])) { closed = true; break; }
        code.push(lines[i]);
      }
      blocks.push({ type: 'code', language: info.trim().split(/\s+/)[0], code: code.join('\n'), closed });
    } else if (line.trim() === '') close();
    else if ((m = HEADING.exec(line))) {
      close();
      blocks.push({ type: 'heading', level: m[1].length, inline: parseInline(m[2]) });
    } else if (RULE.test(line)) {
      close();
      blocks.push({ type: 'rule' });
    } else if (line.includes('|') && lines[i + 1]?.includes('-') && DIVIDER.test(lines[i + 1]) && cells(line).length === cells(lines[i + 1]).length) {
      close();
      const header = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      const rows = [];
      i += 1;
      while (lines[i + 1]?.includes('|') && lines[i + 1].trim() !== '') {
        const row = cells(lines[++i]);
        rows.push(header.map((_, column) => parseInline(row[column] ?? '')));
      }
      blocks.push({ type: 'table', align, header: header.map(parseInline), rows });
    } else if ((m = ITEM.exec(line))) {
      close();
      const width = m[1].replaceAll('\t', '    ').length;
      open = { type: 'item', marker: /\d/.test(m[2]) ? m[2] : '•', depth: Math.min(6, Math.floor(width / 2)), lines: [m[3]] };
    } else if ((m = QUOTE.exec(line))) {
      if (open?.type !== 'quote') {
        close();
        open = { type: 'quote', lines: [] };
      }
      open.lines.push(m[1]);
    } else if (open) open.lines.push(open.type === 'item' ? line.trim() : line);
    else open = { type: 'paragraph', lines: [line] };
  }
  close();
  return blocks;
}

const KEYWORDS = new Set(('abstract and as assert async await begin bool boolean break byte case catch char class const constexpr continue '
  + 'crate def default defer del delete do done double elif else end enum esac except export extends extern false fi final finally float '
  + 'fn for foreach from func function go goto guard if impl implements import in inline instanceof int interface internal is lambda let '
  + 'local long loop match mod module move mut namespace new nil none nonlocal not null of operator or override package pass private '
  + 'protected protocol pub public raise range readonly ref return select self short sizeof static struct super switch then this throw '
  + 'throws trait true try type typeof undefined union unsafe unsigned until use using var virtual void volatile where while with yield '
  + 'create drop group insert into join limit order set table update values').split(' '));
const HASH_COMMENT = /^(?:py|python|rb|ruby|sh|bash|zsh|shell|console|fish|ya?ml|toml|ini|conf|make|makefile|dockerfile|perl|pl|r|nix|powershell|ps1)$/i;
const DASH_COMMENT = /^(?:sql|lua|haskell|hs|ada|elm)$/i;
const PLAIN = /^(?:|text|txt|plain|plaintext|output|log|diff|markdown|md)$/i;

/** Lexical colouring: { text, kind }[] with kind plain|keyword|string|number|comment|type; the texts join to `code`. */
export function highlight(code, language = '') {
  if (!code) return [];
  if (PLAIN.test(language)) return [{ text: code, kind: 'plain' }];
  const comment = HASH_COMMENT.test(language) ? '(?<![\\w$])#[^\\n]*'
    : DASH_COMMENT.test(language) ? '--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)' : '//[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)|<!--[\\s\\S]*?(?:-->|$)';
  const token = new RegExp(`(${comment})|("""[\\s\\S]*?(?:"""|$)|"(?:\\\\.|[^"\\\\\\n])*"?|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`?)|(\\b(?:0[xXbBoO][\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\w*)|([A-Za-z_$][\\w$]*)`, 'g');
  const out = [];
  const push = (text, kind) => {
    if (!text) return;
    if (out.at(-1)?.kind === kind) out.at(-1).text += text;
    else out.push({ text, kind });
  };
  let last = 0;
  for (const m of code.matchAll(token)) {
    push(code.slice(last, m.index), 'plain');
    last = m.index + m[0].length;
    const [word, isComment, isString, isNumber] = m;
    push(word, isComment !== undefined ? 'comment' : isString !== undefined ? 'string' : isNumber !== undefined ? 'number'
      : KEYWORDS.has(word) || (/^sql$/i.test(language) && KEYWORDS.has(word.toLowerCase())) ? 'keyword'
        : /^[A-Z]\w*[a-z]/.test(word) ? 'type' : 'plain');
  }
  push(code.slice(last), 'plain');
  return out;
}

/** The start of a very long tool output, with how much of it that is. */
export function clipToolOutput(text) {
  const source = String(text ?? '');
  const lines = source.split('\n');
  let shown = lines.length > MAX_OUTPUT_LINES ? lines.slice(0, MAX_OUTPUT_LINES).join('\n') : source;
  const bytes = new TextEncoder().encode(shown);
  if (bytes.length > MAX_OUTPUT_BYTES) {
    let end = MAX_OUTPUT_BYTES;
    while ((bytes[end] & 0xc0) === 0x80) end -= 1; // never inside a character
    shown = new TextDecoder().decode(bytes.subarray(0, end));
  }
  return { text: shown, shownLines: shown.split('\n').length, totalLines: lines.length, clipped: shown.length < source.length };
}

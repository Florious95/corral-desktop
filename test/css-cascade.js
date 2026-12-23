// A small CSS cascade for judging final values instead of rule text: production stylesheets in bundle
// order, selector matching with states, specificity, !important, inheritance and var(). No layout.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

/** Stylesheets in the order the bundle emits them: depth first through the imports of src/main.jsx. */
export function sheetPaths(entry = 'src/main.jsx') {
  const seen = new Set();
  const css = [];
  const visit = (url) => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    if (url.pathname.endsWith('.css')) { css.push(fileURLToPath(url)); return; }
    if (!/\.(jsx?|mjs)$/.test(url.pathname) || !existsSync(url)) return;
    const text = readFileSync(url, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of text.matchAll(/^\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"](\.{1,2}\/[^'"]+)['"]/gm)) visit(new URL(m[1], url));
  };
  visit(new URL(entry, root));
  return css;
}

/** Split at top level (outside parentheses, brackets and quotes). */
export function splitTop(text, separator = ',') {
  const out = [];
  let depth = 0, quote = '', from = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (i === text.length || (depth === 0 && (separator === ' ' ? /\s/.test(c) : c === separator))) {
      const part = text.slice(from, i).trim();
      if (part) out.push(part);
      from = i + 1;
    }
  }
  return out;
}

export function declarations(body) {
  return splitTop(body, ';').flatMap((d) => {
    const at = d.indexOf(':');
    if (at < 0) return [];
    const raw = d.slice(at + 1).trim();
    const prop = d.slice(0, at).trim();
    return [{ prop: prop.startsWith('--') ? prop : prop.toLowerCase(), value: raw.replace(/\s*!important\s*$/i, ''), important: /!important\s*$/i.test(raw) }];
  });
}

function parse(css, conditions, out) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) return;
    let depth = 1, j = open + 1;
    for (; j < text.length && depth; j++) depth += text[j] === '{' ? 1 : text[j] === '}' ? -1 : 0;
    const head = text.slice(i, open).split(';').pop().trim();
    const body = text.slice(open + 1, j - 1);
    if (/^@(media|supports|layer)/.test(head)) parse(body, [...conditions, head], out);
    else if (head.startsWith('@font-face')) out.fontFaces.push(Object.fromEntries(declarations(body).map((d) => [d.prop, d.value])));
    else if (!head.startsWith('@')) {
      out.rules.push({ selectors: splitTop(head), decls: declarations(body), conditions, order: out.rules.length });
    }
    i = j;
  }
}
export function loadSheets() {
  const out = { rules: [], fontFaces: [] };
  for (const path of sheetPaths()) parse(readFileSync(path, 'utf8'), [], out);
  assert.ok(out.rules.length > 200, 'the production stylesheets were found');
  return out;
}
const sheets = loadSheets();
export const fontFaces = sheets.fontFaces;

function conditionHolds(head, env) {
  if (/^@(supports|layer)/.test(head)) return true;
  return splitTop(head.replace(/^@media\s*/, '')).some((query) => query.split(/\s+and\s+/).every((part) => {
    if (/^(screen|all)$/.test(part.trim())) return true;
    const m = part.match(/^\(\s*([\w-]+)\s*(?::\s*([^)]+?)\s*)?\)$/);
    if (!m) return false;
    switch (m[1]) {
      case 'prefers-color-scheme': return m[2] === (env.systemDark ? 'dark' : 'light');
      case 'prefers-contrast': return m[2] === 'more' ? !!env.contrast : !env.contrast;
      case 'prefers-reduced-motion': return m[2] === 'reduce' || !m[2] ? !!env.reducedMotion : !env.reducedMotion;
      case 'max-width': return (env.width ?? 1280) <= parseFloat(m[2]);
      case 'min-width': return (env.width ?? 1280) >= parseFloat(m[2]);
      case 'max-height': return (env.height ?? 800) <= parseFloat(m[2]);
      case 'min-height': return (env.height ?? 800) >= parseFloat(m[2]);
      case 'hover': case 'any-hover': return m[2] !== 'none';
      case 'pointer': case 'any-pointer': return m[2] !== 'coarse' && m[2] !== 'none';
      default: return false;
    }
  }));
}

/* ——— elements ——— */

export function el(tag, attrs = {}, children = []) {
  const node = { tag, attrs, children: [], parent: null, states: new Set(), inline: attrs.style ?? {} };
  for (const child of children) {
    if (typeof child !== 'string') child.parent = node;
    node.children.push(child);
  }
  return node;
}
const UNITLESS = /^(opacity|z-index|flex|flex-grow|flex-shrink|font-weight|line-height|order|zoom)$/;
const styleOf = (style = {}) => Object.fromEntries(Object.entries(style).filter(([, v]) => v !== undefined && v !== null && v !== false).map(([k, v]) => {
  const prop = k.startsWith('--') ? k : k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return [prop, typeof v === 'number' && v !== 0 && !UNITLESS.test(prop) && !prop.startsWith('--') ? `${v}px` : String(v)];
}));
/** Expanded React output ({type, props, children}) as elements; `props` stays reachable for handlers. */
export function toElements(nodes) {
  return nodes.map((n) => {
    if (typeof n === 'string') return n;
    const attrs = {};
    for (const [k, v] of Object.entries(n.props)) {
      if (k === 'children' || k === 'ref' || k === 'key' || typeof v === 'function' || v === undefined || v === null) continue;
      if (k === 'className') attrs.class = v;
      else if (k === 'htmlFor') attrs.for = v;
      else if (k === 'style') attrs.style = styleOf(v);
      else if (v === false && !/^(aria|data)-/.test(k)) continue;
      else attrs[k === 'tabIndex' ? 'tabindex' : k === 'inputMode' ? 'inputmode' : k] = v === true && !/^(aria|data)-/.test(k) ? '' : String(v);
    }
    const node = el(n.type, attrs, toElements(n.children));
    node.props = n.props;
    return node;
  });
}
/** The document around the app, themed as the app does it. */
export const page = (children, theme = 'light') => el('html', theme ? { 'data-theme': theme } : {}, [el('body', {}, [el('div', { id: 'root' }, children)])]);

export const classes = (n) => String(n.attrs.class ?? '').split(/\s+/).filter(Boolean);
export const has = (n, name) => classes(n).includes(name);
export const all = (node, test) => (typeof node === 'string' ? [] : [...(test(node) ? [node] : []), ...node.children.flatMap((c) => all(c, test))]);
export const byClass = (node, name) => all(node, (n) => has(n, name));
export const text = (node) => (typeof node === 'string' ? node : node.children.map(text).join(''));
export const ancestors = (node) => (node ? [node, ...ancestors(node.parent)] : []);
export const accessibleName = (n) => n.attrs['aria-label'] ?? text(n).trim();

/** Run `fn` with the node in the given states, as a pointer or the keyboard would put it. */
export function inState(node, states, fn) {
  const touched = [];
  const put = (n, s) => { if (!n.states.has(s)) { n.states.add(s); touched.push([n, s]); } };
  for (const s of states) {
    put(node, s);
    if (s === 'hover' || s === 'active') for (const a of ancestors(node.parent)) put(a, s);
    if (s === 'focus-visible') put(node, 'focus');
    if (s === 'focus-visible' || s === 'focus') for (const a of ancestors(node)) put(a, 'focus-within');
  }
  try { return fn(); } finally { for (const [n, s] of touched) n.states.delete(s); }
}

/* ——— selectors ——— */

const TOKEN = /::?[\w-]+(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?|\[[^\]]*\]|[.#][\w-]+|\*|[\w-]+/g;
const add = (a, b) => a.map((x, i) => x + b[i]);
const higher = (a, b) => (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
const LEGACY_PSEUDO_ELEMENTS = /^:(before|after|first-line|first-letter)$/;

/** Specificity of the compound on this node, or null when it does not match. */
function matchCompound(node, compound, pseudo) {
  let spec = [0, 0, 0];
  let wanted = pseudo ?? null;
  for (const t of compound.match(TOKEN) ?? []) {
    if (t.startsWith('::') || LEGACY_PSEUDO_ELEMENTS.test(t)) {
      if (t.replace(/^:+/, '') !== wanted) return null;
      wanted = null;
      spec = add(spec, [0, 0, 1]);
    } else if (t === '*') continue;
    else if (t[0] === '.') { if (!has(node, t.slice(1))) return null; spec = add(spec, [0, 1, 0]); }
    else if (t[0] === '#') { if (node.attrs.id !== t.slice(1)) return null; spec = add(spec, [1, 0, 0]); }
    else if (t[0] === '[') {
      const m = t.match(/^\[\s*([\w-]+)\s*(?:([~|^$*]?=)\s*["']?([^"'\]]*?)["']?\s*)?\]$/);
      const value = m && node.attrs[m[1]];
      if (!m || value === undefined) return null;
      const v = String(value);
      const ok = !m[2] || { '=': v === m[3], '~=': v.split(/\s+/).includes(m[3]), '^=': v.startsWith(m[3]), '$=': v.endsWith(m[3]), '*=': v.includes(m[3]), '|=': v === m[3] || v.startsWith(`${m[3]}-`) }[m[2]];
      if (!ok) return null;
      spec = add(spec, [0, 1, 0]);
    } else if (t[0] === ':') {
      const [, name, arg] = t.match(/^:([\w-]+)(?:\(([\s\S]*)\))?$/);
      if (name === 'has') {
        const holds = (s) => (s.startsWith('>') ? node.children.some((c) => typeof c !== 'string' && matchSelector(c, s.slice(1).trim())) : node.children.some((c) => all(c, (n) => matchSelector(n, s)).length));
        const found = splitTop(arg).filter(holds);
        if (!found.length) return null;
        spec = add(spec, splitTop(arg).map(specificityOf).sort(higher).pop());
        continue;
      }
      if (['is', 'where', 'not', 'matches'].includes(name)) {
        const found = splitTop(arg).map((s) => matchSelector(node, s));
        if (name === 'not') {
          if (found.some(Boolean)) return null;
          spec = add(spec, splitTop(arg).map(specificityOf).sort(higher).pop());
        } else {
          const best = found.filter(Boolean).sort(higher).pop();
          if (!best) return null;
          if (name !== 'where') spec = add(spec, best);
        }
        continue;
      }
      const kids = node.parent?.children.filter((c) => typeof c !== 'string') ?? [];
      const disabled = 'disabled' in node.attrs;
      const ok = {
        root: !node.parent, disabled, enabled: !disabled && /^(button|input|select|textarea)$/.test(node.tag),
        'first-child': kids[0] === node, 'last-child': kids.at(-1) === node, 'only-child': kids.length === 1, empty: node.children.length === 0,
        checked: 'checked' in node.attrs, link: node.tag === 'a' && 'href' in node.attrs,
      }[name] ?? node.states.has(name);
      if (!ok) return null;
      spec = add(spec, [0, 1, 0]);
    } else { if (node.tag !== t) return null; spec = add(spec, [0, 0, 1]); }
  }
  return wanted ? null : spec;
}
const specificityOf = (selector) => (selector.match(TOKEN) ?? []).reduce((s, t) => {
  if (t[0] === '#') return add(s, [1, 0, 0]);
  if (t.startsWith(':where')) return s;
  if (/^:(is|not|has)\(/.test(t)) return add(s, splitTop(t.slice(t.indexOf('(') + 1, -1)).map(specificityOf).sort(higher).pop());
  return add(s, /^[.[]|^:[^:]/.test(t) ? [0, 1, 0] : t === '*' ? [0, 0, 0] : [0, 0, 1]);
}, [0, 0, 0]);

const compiled = new Map();
function chain(selector) {
  if (!compiled.has(selector)) {
    const parts = [];
    let combinator = null;
    for (const piece of splitTop(selector.replace(/\s*([>+~])\s*(?![^[(]*[\])])/g, ' $1 '), ' ')) {
      if (/^[>+~]$/.test(piece)) combinator = piece;
      else { parts.push({ compound: piece, combinator: parts.length ? combinator ?? ' ' : null }); combinator = null; }
    }
    compiled.set(selector, parts);
  }
  return compiled.get(selector);
}
export function matchSelector(node, selector, pseudo) {
  const parts = chain(selector);
  const walk = (n, i, pseudoHere) => {
    const own = n && matchCompound(n, parts[i].compound, pseudoHere);
    if (!own) return null;
    if (i === 0) return own;
    const via = (candidates) => { for (const c of candidates) { const rest = walk(c, i - 1); if (rest) return add(own, rest); } return null; };
    switch (parts[i].combinator) {
      case '>': return via([n.parent].filter(Boolean));
      case '+': case '~': {
        const kids = n.parent?.children.filter((c) => typeof c !== 'string') ?? [];
        const before = kids.slice(0, kids.indexOf(n)).reverse();
        return via(parts[i].combinator === '+' ? before.slice(0, 1) : before);
      }
      default: return via(ancestors(n.parent));
    }
  };
  return walk(node, parts.length - 1, pseudo);
}

/* ——— computed values ——— */

const INHERITED = /^(--.*|color|cursor|font|font-.*|line-height|text-align|white-space|visibility|user-select|-webkit-user-select|letter-spacing|word-break|overflow-wrap)$/;
// What the browser itself says before any author rule.
const UA = {
  button: { cursor: 'default' }, label: { cursor: 'default' }, select: { cursor: 'default' }, option: { cursor: 'default' },
  input: { cursor: 'text' }, textarea: { cursor: 'text' },
};
const COLOR = /color-mix\((?:[^()]|\([^()]*\))*\)|(?:rgb|hsl)a?\([^)]*\)|#[0-9a-f]{3,8}\b|\b(?:transparent|white|black|currentcolor)\b/gi;
/** Longhands this file reads, out of the shorthands the stylesheets use. */
function longhands({ prop, value }) {
  if (prop === 'background') {
    const layers = splitTop(value);
    const last = layers.at(-1).replace(/(?:linear|radial)-gradient\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|url\([^)]*\)/g, '');
    return [['background-color', /var\(/.test(last) ? last : (last.match(COLOR)?.at(-1) ?? 'transparent')], ['background-image', /gradient|url\(/.test(value) ? value : 'none']];
  }
  if (prop === 'outline' || prop === 'border') return ['width', 'style', 'color'].map((k) => [`${prop}-${k}`, { shorthand: value, k }]);
  const side = prop.match(/^border-(top|right|bottom|left)$/);
  if (side) return ['width', 'style', 'color'].map((k) => [`border-${side[1]}-${k}`, { shorthand: value, k }]);
  if (prop === 'transition') return [['transition', value], ['transition-property', null], ['transition-duration', null]];
  return [[prop, value]];
}
const pickShorthand = (value, k) => {
  if (k === 'color') return value.match(COLOR)?.[0] ?? (/^(none|0)$/.test(value.trim()) ? 'transparent' : 'currentcolor');
  if (k === 'style') return value.match(/\b(none|solid|dashed|dotted|double)\b/)?.[0] ?? 'none';
  return value.match(/(?:^|\s)(-?[\d.]+(?:px)?)(?=\s|$)/)?.[1] ?? (/\b(solid|dashed|dotted|double)\b/.test(value) ? '3px' : '0');
};

export function computed(node, env = {}, pseudo) {
  const won = new Map();
  const offer = (d, rank) => {
    for (const [prop, value] of longhands(d)) {
      const old = won.get(prop);
      if (!old || rank.some((x, i) => x !== old.rank[i] && rank.slice(0, i).every((y, k) => y === old.rank[k]) && x > old.rank[i]) || rank.every((x, i) => x === old.rank[i])) won.set(prop, { value, rank });
    }
  };
  if (!pseudo) for (const [prop, value] of Object.entries(UA[node.tag] ?? {})) offer({ prop, value: /^(range|checkbox|radio|button)$/.test(node.attrs.type) && node.tag === 'input' ? 'default' : value }, [-1, 0, 0, 0, 0, 0]);
  for (const rule of sheets.rules) {
    if (!rule.conditions.every((c) => conditionHolds(c, env))) continue;
    const spec = rule.selectors.map((s) => matchSelector(node, s, pseudo)).filter(Boolean).sort(higher).pop();
    if (spec) for (const d of rule.decls) offer(d, [d.important ? 1 : 0, 0, ...spec, rule.order]);
  }
  if (!pseudo) for (const [prop, value] of Object.entries(node.inline)) offer({ prop, value }, [0, 1, 0, 0, 0, 0]);
  const up = pseudo ? computed(node, env) : node.parent ? computed(node.parent, env) : null;
  const custom = (name) => { const own = won.get(name); return own ? own.value : up?.custom(name); };
  const resolve = (value, depth = 0) => {
    if (depth > 20 || !/var\(/.test(value)) return value;
    const at = value.indexOf('var(');
    let end = at + 4, level = 1;
    for (; end < value.length && level; end++) level += value[end] === '(' ? 1 : value[end] === ')' ? -1 : 0;
    const inner = value.slice(at + 4, end - 1);
    const comma = inner.indexOf(',');
    const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
    const v = custom(name) ?? (comma < 0 ? '' : inner.slice(comma + 1).trim());
    return resolve(value.slice(0, at) + v + value.slice(end), depth + 1);
  };
  const get = (prop) => {
    const own = won.get(prop);
    if (own?.value === null) return undefined;
    if (own) {
      const value = typeof own.value === 'string' ? resolve(own.value).trim() : pickShorthand(resolve(own.value.shorthand), own.value.k);
      if (value !== 'inherit' && !(value === 'unset' && INHERITED.test(prop))) return /^(initial|unset)$/.test(value) ? undefined : value;
      return up?.get(prop);
    }
    return INHERITED.test(prop) ? up?.get(prop) : undefined;
  };
  return { get, custom, resolve, exists: won.size > 0 };
}

/* ——— colours ——— */

export function color(value, current) {
  const s = String(value ?? 'transparent').trim().toLowerCase();
  if (s === 'transparent' || s === 'none' || s === '') return [0, 0, 0, 0];
  if (s === 'white') return [255, 255, 255, 1];
  if (s === 'black') return [0, 0, 0, 1];
  if (s === 'currentcolor') { assert.ok(current, 'currentcolor needs a colour'); return color(current); }
  let m = s.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    const h = m[1].length <= 4 ? [...m[1]].map((c) => c + c).join('') : m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1);
  }
  m = s.match(/^rgba?\(([^)]*)\)$/);
  if (m) {
    const n = m[1].split(/[\s,/]+/).filter(Boolean).map((x) => (x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x)));
    return [n[0], n[1], n[2], n[3] ?? 1];
  }
  m = s.match(/^color-mix\(\s*in\s+srgb\s*,([\s\S]*)\)$/);
  if (m) {
    const [a, b] = splitTop(m[1]).map((part) => { const p = part.match(/\s+([\d.]+)%\s*$/); return { c: color(part.replace(/\s+[\d.]+%\s*$/, ''), current), p: p && Number(p[1]) / 100 }; });
    const pa = a.p ?? (b.p === null ? 0.5 : 1 - b.p), pb = b.p ?? 1 - pa;
    const alpha = a.c[3] * pa + b.c[3] * pb;
    return alpha ? [0, 1, 2].map((i) => (a.c[i] * a.c[3] * pa + b.c[i] * b.c[3] * pb) / alpha).concat(alpha) : [0, 0, 0, 0];
  }
  return assert.fail(`unreadable colour ${value}`);
}
export const over = (top, below) => {
  const a = top[3] + below[3] * (1 - top[3]);
  return a ? [0, 1, 2].map((i) => (top[i] * top[3] + below[i] * below[3] * (1 - top[3])) / a).concat(a) : [0, 0, 0, 0];
};
export const hex = (c) => `#${c.slice(0, 3).map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}${c[3] < 0.999 ? ` @${c[3].toFixed(2)}` : ''}`.toUpperCase();
const luminance = (c) => [0.2126, 0.7152, 0.0722].reduce((s, k, i) => { const v = c[i] / 255; return s + k * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); }, 0);
export const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
export const distance = (a, b) => Math.hypot(...[0, 1, 2].map((i) => a[i] - b[i]));

/** The colour actually seen behind this node's content: its own fill over every ancestor's. */
export function fill(node, env, base) {
  return ancestors(node).reverse().reduce((below, n) => {
    const c = computed(n, env);
    let own = over(color(c.get('background-color'), c.get('color')), below);
    // A flat overlay may also be painted as a one-colour gradient.
    const flat = (c.get('background-image') ?? '').match(/^linear-gradient\(\s*((?:[^(),]|\([^()]*\))+)\s*,\s*((?:[^(),]|\([^()]*\))+)\s*\)/);
    if (flat && flat[1].trim() === flat[2].trim()) own = over(color(flat[1], c.get('color')), own);
    const alpha = Number(c.get('opacity') ?? 1);
    return alpha < 1 ? own.slice(0, 3).map((x, i) => x * alpha + below[i] * (1 - alpha)).concat(1) : own;
  }, base ?? [255, 255, 255, 1]);
}
/** Text colour as seen on that fill. */
export const ink = (node, env, base) => over(color(computed(node, env).get('color')), fill(node, env, base));

/** Every appearance setting a user can combine. */
export const ENVS = ['light', 'dark', null].flatMap((theme) => [false, true].flatMap((systemDark) => [false, true].map((more) => ({
  theme, systemDark, contrast: more, mode: theme ?? (systemDark ? 'dark' : 'light'),
  label: `theme ${theme ?? 'system'}, system ${systemDark ? 'dark' : 'light'}${more ? ', more contrast' : ''}`,
}))));
export const MODES = ENVS.filter((e) => e.theme && !e.systemDark && !e.contrast);

/** Shadow layers as [x, y, blur, spread, colour, inset]. */
export const shadows = (value, current) => (!value || value === 'none' ? [] : splitTop(value).map((layer) => {
  const c = layer.match(COLOR)?.[0];
  const n = layer.replace(COLOR, ' ').match(/-?[\d.]+/g)?.map(Number) ?? [];
  return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 0, color(c ?? 'currentcolor', current ?? '#000'), /\binset\b/.test(layer)];
}));

/** Transition time in ms that applies to one property. */
export function transitionMs(node, prop, env) {
  const c = computed(node, env);
  const ms = (t) => (t.endsWith('ms') ? parseFloat(t) : parseFloat(t) * 1000);
  const duration = c.get('transition-duration');
  const names = c.get('transition-property');
  const short = c.get('transition');
  if (duration && !short) return !names || splitTop(names).some((n) => n === 'all' || n === prop) ? ms(splitTop(duration)[0]) : 0;
  let found = 0;
  for (const part of splitTop(short ?? '')) {
    const words = splitTop(part, ' ');
    const times = words.filter((x) => /^[\d.]+m?s$/.test(x));
    const name = words.find((x) => /^[a-z-]+$/.test(x) && !/^(ease|linear|ease-in|ease-out|ease-in-out|none)$/.test(x)) ?? 'all';
    if (name === 'all' || name === prop || (name === 'background' && prop.startsWith('background')) || (name === 'border' && prop.startsWith('border'))) found = times[0] ? ms(times[0]) : 0;
  }
  return found && duration ? ms(splitTop(duration)[0]) : found;
}

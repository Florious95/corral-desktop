// PR-1 浮动卡片：画布、卡片环、阴影与分隔把手（Windows 端表面契约）。
// 只读样式与配置源文件；颜色、阴影按数值比对，令牌可经 var() 间接引用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [tokensCss, appCss, sidebarCss, terminalCss, chromeCss] = await Promise.all([
  read('src/styles/tokens.css'),
  read('src/styles/app.css'),
  read('src/components/sidebar/sidebar.css'),
  read('src/components/terminal/terminal.css'),
  read('src/components/chrome/chrome.css'),
]);

/* ——— 极简 CSS 读取：规则、声明、令牌作用域与 var() 展开 ——— */

function rulesOf(css, media = '') {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth) {
      if (text[j] === '{') depth += 1;
      else if (text[j] === '}') depth -= 1;
      j += 1;
    }
    const raw = text.slice(i, open);
    const prelude = raw.slice(raw.lastIndexOf(';') + 1).trim();
    const body = text.slice(open + 1, j - 1);
    if (prelude.startsWith('@media')) out.push(...rulesOf(body, prelude));
    else if (!prelude.startsWith('@')) out.push({ selector: prelude, body, media });
    i = j;
  }
  return out;
}

function declsOf(body) {
  const map = new Map();
  let depth = 0;
  let start = 0;
  const parts = [];
  for (let k = 0; k <= body.length; k += 1) {
    const ch = body[k];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if ((ch === ';' || k === body.length) && depth === 0) {
      parts.push(body.slice(start, k));
      start = k + 1;
    }
  }
  for (const part of parts) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    map.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).replace(/!important/g, '').trim());
  }
  return map;
}

const tokenRules = rulesOf(tokensCss);

// A token rule applies to the root element when its selector only tests :root and data-theme,
// and its media query matches the environment; later and more specific rules win, as in the cascade.
function rootMatch(selector, theme) {
  let best = null;
  for (const part of splitTop(selector)) {
    const m = part.replace(/\s+/g, '').match(/^(:root)?((?:\[data-theme=['"](?:light|dark)['"]\]|:not\(\[data-theme=['"](?:light|dark)['"]\]\))*)$/);
    if (!m || (!m[1] && !m[2])) continue;
    const conds = [...m[2].matchAll(/(:not\()?\[data-theme=['"](light|dark)['"]\]/g)].map((x) => ({ neg: !!x[1], value: x[2] }));
    if (!conds.every((c) => (c.neg ? theme !== c.value : theme === c.value))) continue;
    const spec = (m[1] ? 1 : 0) + conds.length;
    best = Math.max(best ?? 0, spec);
  }
  return best;
}
function mediaMatches(media, env) {
  if (!media) return true;
  return media.replace(/^@media\s*/, '').split(/\s+and\s+/).every((cond) => {
    const m = cond.match(/^\(\s*([\w-]+)\s*:\s*([\w-]+)\s*\)$/);
    if (!m) return false;
    if (m[1] === 'prefers-color-scheme') return m[2] === (env.systemDark ? 'dark' : 'light');
    if (m[1] === 'prefers-contrast') return m[2] === 'more' ? env.contrast : !env.contrast;
    return false;
  });
}
function tokensFor(env) {
  const scope = new Map();
  tokenRules
    .map((rule, order) => ({ rule, order, spec: mediaMatches(rule.media, env) ? rootMatch(rule.selector, env.theme) : null }))
    .filter((x) => x.spec !== null)
    .sort((a, b) => a.spec - b.spec || a.order - b.order)
    .forEach(({ rule }) => { for (const [k, v] of declsOf(rule.body)) if (k.startsWith('--')) scope.set(k, v); });
  return scope;
}
const LIGHT = tokensFor({ theme: 'light', systemDark: false, contrast: false });
const DARK = tokensFor({ theme: 'dark', systemDark: false, contrast: false });

function resolve(value, scope, depth = 0) {
  if (depth > 12) return value;
  const next = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g, (_, name, fallback) => (
    scope.has(name) ? scope.get(name) : (fallback ?? '')
  ));
  return next === value ? value : resolve(next, scope, depth + 1);
}

const NAMED = { transparent: [0, 0, 0, 0], white: [255, 255, 255, 1], black: [0, 0, 0, 1] };
function parseColor(text) {
  const s = String(text).trim().toLowerCase();
  if (NAMED[s]) return NAMED[s];
  let m = s.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    const n = (x) => parseInt(h.slice(x, x + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  m = s.match(/^rgba?\(([^)]*)\)$/);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    const alpha = parts[3] === undefined ? 1 : (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]));
    return [parseFloat(parts[0]), parseFloat(parts[1]), parseFloat(parts[2]), alpha];
  }
  m = s.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*transparent\s*\)$/);
  if (m) {
    const base = parseColor(m[1]);
    return base && [base[0], base[1], base[2], base[3] * (parseFloat(m[2]) / 100)];
  }
  return null;
}
const sameColor = (a, b) => !!a && !!b && a.slice(0, 3).every((c, i) => Math.abs(c - b[i]) <= 0.5) && Math.abs(a[3] - b[3]) <= 0.005;
const COLOR_RE = /color-mix\((?:[^()]|\([^()]*\))*\)|rgba?\([^)]*\)|#[0-9a-f]{3,8}\b|\btransparent\b|\bwhite\b|\bblack\b/gi;
const colorsIn = (text) => (String(text).match(COLOR_RE) || []).map(parseColor).filter(Boolean);

function splitTop(value) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let k = 0; k <= value.length; k += 1) {
    const ch = value[k];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if ((ch === ',' || k === value.length) && depth === 0) {
      out.push(value.slice(start, k).trim());
      start = k + 1;
    }
  }
  return out.filter(Boolean);
}

function parseShadow(value) {
  if (!value || value.trim() === 'none') return [];
  return splitTop(value).map((layer) => {
    const color = colorsIn(layer)[0] || null;
    const rest = layer.replace(COLOR_RE, ' ');
    const inset = /\binset\b/.test(rest);
    const lengths = (rest.match(/-?[\d.]+(?:px)?/g) || []).map((x) => parseFloat(x));
    while (lengths.length < 4) lengths.push(0);
    return { lengths, color, inset };
  });
}
const sameLayer = (a, b) => !a.inset && a.lengths.every((x, i) => Math.abs(x - b.lengths[i]) <= 0.01) && sameColor(a.color, b.color);
const layers = (spec) => spec.map(([x, y, blur, spread, color]) => ({ lengths: [x, y, blur, spread], color, inset: false }));

function tokenValue(scope, name) {
  assert.ok(scope.has(name), `${name} must be declared`);
  return resolve(scope.get(name), scope);
}

function assertColorToken(scope, name, expected, label) {
  const got = parseColor(tokenValue(scope, name));
  assert.ok(sameColor(got, expected), `${label} ${name} = ${scope.get(name)} must equal rgba(${expected.join(', ')})`);
}

function assertShadowToken(scope, name, spec, label) {
  const got = parseShadow(tokenValue(scope, name));
  const want = layers(spec);
  assert.equal(got.length, want.length, `${label} ${name} must have ${want.length} layer(s), got: ${scope.get(name)}`);
  want.forEach((layer, i) => assert.ok(sameLayer(got[i], layer), `${label} ${name} layer ${i + 1} mismatch: ${scope.get(name)}`));
}

/* 规则挑选：选择器某一段的最后一个复合选择器含有给定类名 */
function rulesFor(css, classPattern, { exclude = null } = {}) {
  const re = new RegExp(`\\.(?:${classPattern})(?![\\w-])`);
  return rulesOf(css).filter((rule) => splitTop(rule.selector).some((part) => {
    const last = compoundsOf(part).pop();
    return re.test(last) && !(exclude && exclude.test(part));
  }));
}

function painted(rules, scope) {
  const shadows = [];
  const strokes = [];
  const radii = [];
  const backgrounds = [];
  for (const rule of rules) {
    for (const [prop, raw] of declsOf(rule.body)) {
      const value = resolve(raw, scope);
      if (prop === 'box-shadow') shadows.push(...parseShadow(value));
      if (/^(border|outline)(-color|-top|-right|-bottom|-left)?$/.test(prop)) strokes.push(...colorsIn(value));
      if (prop === 'border-radius') radii.push(value);
      if (prop === 'background' || prop === 'background-color') backgrounds.push({ selector: rule.selector, value, colors: colorsIn(value) });
    }
  }
  return { shadows, strokes, radii, backgrounds };
}

const hasRing = (p, ring) => p.strokes.some((c) => sameColor(c, ring))
  || p.shadows.some((s) => s.lengths[0] === 0 && s.lengths[1] === 0 && s.lengths[2] === 0 && s.lengths[3] === 1 && sameColor(s.color, ring));
const hasLayers = (p, spec) => layers(spec).every((want) => p.shadows.some((got) => sameLayer(got, want)));
const hasRadius10 = (p) => p.radii.some((r) => /^10px$/.test(r.trim()));

/* ——— 契约取值（浅色 / 深色） ——— */

const INK = [42, 36, 25];
const WHITE = [255, 255, 255];
const SPEC = {
  light: {
    scope: LIGHT,
    canvas: [0xEC, 0xEA, 0xE5, 1],
    sidebar: [0xF6, 0xF5, 0xF1, 1],
    ring: [...INK, 0.08],
    ringActive: [...INK, 0.16],
    contrastRing: [...INK, 0.20],
    contrastRingActive: [...INK, 0.55],
    elevCard: [[0, 0.5, 2, 0, [...INK, 0.06]]],
    elevSidebar: [[0, 0.5, 2, 0, [...INK, 0.05]], [0, 3, 20, 0, [...INK, 0.07]]],
    elevFocused: [[0, 1, 3, 0, [...INK, 0.08]], [0, 4, 24, 0, [...INK, 0.12]]],
  },
  dark: {
    scope: DARK,
    canvas: [0x18, 0x1B, 0x21, 1],
    sidebar: [0x20, 0x23, 0x2A, 1],
    ring: [...WHITE, 0.07],
    ringActive: [...WHITE, 0.14],
    contrastRing: [...WHITE, 0.18],
    contrastRingActive: [...WHITE, 0.50],
    elevCard: [[0, 0.5, 2, 0, [0, 0, 0, 0.35]]],
    elevSidebar: [[0, 0.5, 2, 0, [0, 0, 0, 0.40]], [0, 3, 20, 0, [0, 0, 0, 0.30]]],
    elevFocused: [[0, 1, 4, 0, [0, 0, 0, 0.50]], [0, 0, 28, 0, [143, 170, 220, 0.16]]],
  },
};
const MODES = Object.entries(SPEC);

/* ——— 令牌 ——— */

test('The canvas token is the warm light canvas in light mode and the deep slate canvas in dark mode', () => {
  for (const [mode, s] of MODES) assertColorToken(s.scope, '--canvas', s.canvas, mode);
});

test('Card geometry tokens give every card a 10px corner and a 6px canvas gutter', () => {
  assert.equal(tokenValue(LIGHT, '--card-radius'), '10px');
  assert.equal(tokenValue(LIGHT, '--card-gutter'), '6px');
  assert.equal(tokenValue(DARK, '--card-radius'), '10px', 'dark mode must not change the card corner');
  assert.equal(tokenValue(DARK, '--card-gutter'), '6px', 'dark mode must not change the card gutter');
});

test('Card ring tokens use the warm umber ink in light mode and translucent white in dark mode, brighter when focused', () => {
  for (const [mode, s] of MODES) {
    assertColorToken(s.scope, '--card-ring', s.ring, mode);
    assertColorToken(s.scope, '--card-ring-active', s.ringActive, mode);
  }
});

test('Card elevation tokens carry the contact, sidebar and focused shadows layer by layer in both modes', () => {
  for (const [mode, s] of MODES) {
    assertShadowToken(s.scope, '--elev-card', s.elevCard, mode);
    assertShadowToken(s.scope, '--elev-sidebar', s.elevSidebar, mode);
    assertShadowToken(s.scope, '--elev-focused', s.elevFocused, mode);
  }
});

test('Under every mix of explicit theme, system appearance and contrast preference the card tokens follow the mode in effect', () => {
  for (const theme of ['light', 'dark', null]) {
    for (const systemDark of [false, true]) {
      for (const contrast of [false, true]) {
        const mode = theme ?? (systemDark ? 'dark' : 'light');
        const s = SPEC[mode];
        const scope = tokensFor({ theme, systemDark, contrast });
        const label = `data-theme=${theme ?? 'unset'}, system ${systemDark ? 'dark' : 'light'}, contrast ${contrast ? 'more' : 'normal'}:`;
        assertColorToken(scope, '--canvas', s.canvas, label);
        assertColorToken(scope, '--card-ring', contrast ? s.contrastRing : s.ring, label);
        assertColorToken(scope, '--card-ring-active', contrast ? s.contrastRingActive : s.ringActive, label);
        assertShadowToken(scope, '--elev-card', s.elevCard, label);
        assertShadowToken(scope, '--elev-sidebar', s.elevSidebar, label);
        assertShadowToken(scope, '--elev-focused', s.elevFocused, label);
      }
    }
  }
});

/* ——— 画布与侧栏卡片 ——— */

test('The window background from top to bottom is the canvas colour in both modes', () => {
  const roots = rulesOf(appCss).filter((rule) => rule.selector.split(',').some((part) => /^(html|body|#root|\.app-root|\.app-body)$/.test(part.trim())));
  for (const [mode, s] of MODES) {
    const hit = roots.some((rule) => {
      const decls = declsOf(rule.body);
      const bg = decls.get('background-color') ?? decls.get('background');
      return bg && colorsIn(resolve(bg, s.scope)).some((c) => sameColor(c, s.canvas));
    });
    assert.ok(hit, `${mode}: one of html, body, #root, .app-root, .app-body must paint the canvas`);
  }
});

test('Card gaps on the canvas are laid out with the shared gutter token', () => {
  assert.match([appCss, sidebarCss, terminalCss].join('\n'), /var\(\s*--card-gutter/, 'the layout styles must place the cards with var(--card-gutter)');
});

test('The sidebar is a solid card that never lets the desktop show through', () => {
  const rules = rulesFor(appCss + '\n' + sidebarCss, 'app-left|sidebar|sidebar-inner');
  for (const [mode, s] of MODES) {
    const p = painted(rules, s.scope);
    const fills = p.backgrounds.flatMap((b) => b.colors.map((c) => ({ c, selector: b.selector })));
    for (const { c, selector } of fills) {
      assert.ok(c[3] === 0 || c[3] === 1, `${mode}: ${selector} paints a translucent sidebar background rgba(${c.join(', ')})`);
    }
    assert.ok(fills.some(({ c }) => sameColor(c, s.sidebar)), `${mode}: the sidebar card must be filled with rgba(${s.sidebar.join(', ')})`);
  }
});

test('The sidebar card has the card corner, the card ring and the sidebar elevation in both modes', () => {
  const rules = rulesFor(appCss + '\n' + sidebarCss, 'app-left|sidebar|sidebar-inner');
  for (const [mode, s] of MODES) {
    const p = painted(rules, s.scope);
    assert.ok(hasRadius10(p), `${mode}: the sidebar card corner must be 10px`);
    assert.ok(hasRing(p, s.ring), `${mode}: the sidebar card must carry the card ring`);
    assert.ok(hasLayers(p, s.elevSidebar), `${mode}: the sidebar card must carry the sidebar elevation`);
  }
});

test('The left column no longer draws a full-height separator line beside the stage', () => {
  assert.doesNotMatch(appCss, /\.app-left\s*\{[^}]*border-right:\s*1px solid/);
});

/* ——— 窗格卡片 ——— */

const multiPane = /multi-pane/;

test('Every terminal pane, a single pane included, is a card with the card corner, ring and elevation', () => {
  const rules = rulesFor(terminalCss, 'pane-host', { exclude: multiPane }).filter((r) => !/is-hidden/.test(r.selector));
  for (const [mode, s] of MODES) {
    const p = painted(rules, s.scope);
    assert.ok(hasRadius10(p), `${mode}: a pane card corner must be 10px without depending on the multi-pane state`);
    assert.ok(hasRing(p, s.ring), `${mode}: a pane card must carry the card ring without depending on the multi-pane state`);
    assert.ok(hasLayers(p, s.elevCard), `${mode}: a pane card must carry the card elevation`);
  }
});

test('The focused pane switches to the brighter ring and the focused elevation, single pane or split', () => {
  const rules = rulesFor(terminalCss, 'pane-host', { exclude: multiPane }).filter((r) => /is-active|:focus-within/.test(r.selector));
  assert.ok(rules.length > 0, 'a focused-pane rule that is not gated on the multi-pane state must exist');
  for (const [mode, s] of MODES) {
    const p = painted(rules, s.scope);
    assert.ok(hasRing(p, s.ringActive), `${mode}: the focused pane must carry the active card ring`);
    assert.ok(hasLayers(p, s.elevFocused), `${mode}: the focused pane must carry the focused elevation`);
  }
});

test('No pane ever draws the old blue-grey or input-focus outline', () => {
  const OLD = [0x5C, 0x79, 0xA3, 1];
  assert.doesNotMatch(terminalCss, /5c79a3/i, 'terminal.css must not carry #5C79A3');
  const paneRules = rulesOf(terminalCss).filter((rule) => /\.pane-host(?![\w-])/.test(rule.selector));
  for (const rule of paneRules) {
    assert.doesNotMatch(rule.body, /--pane-active-border|--input-focus/, `${rule.selector} must not outline a pane with the focus colour`);
  }
  for (const [mode, s] of MODES) {
    const focus = colorsIn(resolve('var(--input-focus)', s.scope))[0];
    const p = painted(paneRules, s.scope);
    for (const c of [...p.strokes, ...p.shadows.map((x) => x.color).filter(Boolean)]) {
      assert.ok(!sameColor([c[0], c[1], c[2], 1], OLD), `${mode}: a pane rule paints #5C79A3`);
      if (focus) assert.ok(!sameColor(c, focus), `${mode}: a pane rule paints the input-focus colour`);
    }
  }
});

/* ——— 浮层卡片 ——— */

for (const [cls, label] of [['cm', 'The context menu'], ['chr-dialog', 'Every in-app dialog'], ['dp', 'The devices popover'], ['toast', 'The status toast']]) {
  test(`${label} floats as a card with the card corner, ring and sidebar elevation in both modes`, () => {
    const rules = rulesFor(chromeCss, cls);
    assert.ok(rules.length > 0, `chrome.css must style .${cls}`);
    for (const [mode, s] of MODES) {
      const p = painted(rules, s.scope);
      assert.ok(hasRadius10(p), `${mode}: .${cls} corner must be 10px`);
      assert.ok(hasRing(p, s.ring), `${mode}: .${cls} must carry the card ring`);
      assert.ok(hasLayers(p, s.elevSidebar), `${mode}: .${cls} must carry the sidebar elevation`);
    }
  });
}

/* ——— 分隔间隙与把手 ——— */

// The resizer is modelled per axis and state (rest, hover, drag). Each rule part is matched against
// `.split-resizer` with its axis attribute and state, plus an optional pseudo-element or a child class;
// declarations merge by specificity then source order, and the target's own custom properties apply.
const resizerRules = rulesOf(terminalCss).map((rule, order) => ({ ...rule, order }));
const SIMPLE_RE = /::?[\w-]+(?:\([^)]*\))?|\.[\w-]+|\[[^\]]+\]/g;
function compoundsOf(part) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of part.trim()) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (depth === 0 && /[\s>+~]/.test(ch)) { if (cur) out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function matchResizerCompound(compound, state) {
  let found = false;
  let spec = 0;
  let pseudo = '';
  const simples = compound.match(SIMPLE_RE) || [];
  if (simples.join('') !== compound) return null;
  const satisfied = (simple) => {
    if (simple === ':hover') return state.hover;
    if (simple === '.is-dragging') return state.dragging;
    return false;
  };
  for (const simple of simples) {
    if (simple === '.split-resizer') { found = true; spec += 1; continue; }
    if (simple === '::before' || simple === '::after') { pseudo = simple; continue; }
    const axis = simple.match(/^\[data-axis=['"]?([xy])['"]?\]$/);
    if (axis) { if (axis[1] !== state.axis) return null; spec += 1; continue; }
    const is = simple.match(/^:is\((.*)\)$/);
    if (is) { if (!is[1].split(',').some((a) => satisfied(a.trim()))) return null; spec += 1; continue; }
    if (simple === ':hover' || simple === '.is-dragging') { if (!satisfied(simple)) return null; spec += 1; continue; }
    return null;
  }
  return found ? { spec, pseudo } : null;
}

function resizerTargets(state) {
  const targets = new Map();
  for (const rule of resizerRules) {
    for (const part of splitTop(rule.selector)) {
      const compounds = compoundsOf(part);
      if (compounds.length > 2) continue;
      // A bare class of the resizer's own parts (e.g. its grip element) styles that child in every state.
      const own = compounds.length === 1 && compounds[0].match(/^(\.split-resizer-[\w-]+)(::before|::after)?$/);
      if (own) {
        const key = `child${own[1]}${own[2] || ''}`;
        if (!targets.has(key)) targets.set(key, []);
        targets.get(key).push({ spec: 1, order: rule.order, body: rule.body });
        continue;
      }
      const head = matchResizerCompound(compounds[0], state);
      if (!head) continue;
      let key = `self${head.pseudo}`;
      let spec = head.spec;
      if (compounds.length === 2) {
        const child = compounds[1].match(/^(\.[\w-]+)(::before|::after)?$/);
        if (!child || head.pseudo) continue;
        key = `child${child[1]}${child[2] || ''}`;
        spec += 1;
      }
      if (!targets.has(key)) targets.set(key, []);
      targets.get(key).push({ spec, order: rule.order, body: rule.body });
    }
  }
  const out = new Map();
  for (const [key, list] of targets) {
    const decls = new Map();
    list.sort((a, b) => a.spec - b.spec || a.order - b.order).forEach((x) => { for (const [k, v] of declsOf(x.body)) decls.set(k, v); });
    out.set(key, decls);
  }
  return out;
}

function lookAt(state, scope) {
  return [...resizerTargets(state)].map(([key, decls]) => {
    const local = new Map([...scope, ...[...decls].filter(([k]) => k.startsWith('--'))]);
    const get = (prop) => (decls.has(prop) ? resolve(decls.get(prop), local).trim() : undefined);
    const fill = colorsIn(get('background-color') ?? get('background') ?? '')[0] || [0, 0, 0, 0];
    const rendered = !/::(before|after)$/.test(key) || (get('content') !== undefined && get('content') !== 'none');
    const opacity = get('opacity') === undefined ? 1 : parseFloat(get('opacity'));
    const [a, b = a, c = a, d = b] = (get('inset') || '').split(/\s+/).filter(Boolean);
    const box = { top: a, right: b, bottom: c, left: d };
    const edge = (side) => get(side) ?? box[side];
    return {
      key, fill, width: get('width'), height: get('height'), shadow: get('box-shadow') || '',
      top: edge('top'), bottom: edge('bottom'), left: edge('left'), right: edge('right'),
      visible: rendered && opacity > 0 && fill[3] > 0,
    };
  });
}

const SPLIT = {
  light: { line: [...INK, 0.18], grip: [...INK, 0.30], lineDrag: 0.40, gripDrag: 0.85 },
  dark: { line: [...WHITE, 0.18], grip: [...WHITE, 0.34], lineDrag: 0.45, gripDrag: 0.90 },
};
const along = (axis, thin, long) => (axis === 'x' ? { width: thin, height: long } : { width: long, height: thin });
const sized = (t, dims) => t.width === dims.width && t.height === dims.height;

test('The split gap stays a six pixel drag zone in both directions', () => {
  for (const [axis, prop, cursor] of [['x', 'width', 'col-resize'], ['y', 'height', 'row-resize']]) {
    const self = resizerTargets({ axis, hover: false, dragging: false }).get('self') || new Map();
    assert.equal(resolve(self.get(prop) || '', LIGHT).trim(), '6px', `the ${axis} resizer ${prop} must be 6px`);
    assert.equal(self.get('cursor'), cursor);
  }
});

test('At rest the split gap paints nothing: neither the hairline nor the grip is visible', () => {
  for (const axis of ['x', 'y']) {
    for (const [mode, s] of MODES) {
      const visible = lookAt({ axis, hover: false, dragging: false }, s.scope).filter((t) => t.visible);
      assert.deepEqual(visible.map((t) => t.key), [], `${mode} ${axis}: nothing may be visible in the resting gap`);
    }
  }
});

test('Hovering the split gap shows a one pixel hairline clear of the card corners and a 2 by 32 grip', () => {
  for (const axis of ['x', 'y']) {
    for (const [mode, s] of MODES) {
      const seen = lookAt({ axis, hover: true, dragging: false }, s.scope).filter((t) => t.visible);
      const ends = axis === 'x' ? ['top', 'bottom'] : ['left', 'right'];
      const line = seen.find((t) => sized(t, along(axis, '1px', t[axis === 'x' ? 'height' : 'width'])) && ends.every((e) => t[e] === '10px'));
      assert.ok(line, `${mode} ${axis}: a 1px hairline inset 10px at both ends must appear on hover`);
      assert.ok(sameColor(line.fill, SPLIT[mode].line), `${mode} ${axis}: the hairline colour must be rgba(${SPLIT[mode].line.join(', ')})`);
      const grip = seen.find((t) => sized(t, along(axis, '2px', '32px')));
      assert.ok(grip, `${mode} ${axis}: a 2 by 32 grip must appear on hover`);
      assert.ok(sameColor(grip.fill, SPLIT[mode].grip), `${mode} ${axis}: the grip colour must be rgba(${SPLIT[mode].grip.join(', ')})`);
    }
  }
});

test('Dragging the split gap stretches the grip to 2 by 48 and turns the hairline and grip to the accent with a glow', () => {
  for (const axis of ['x', 'y']) {
    for (const [mode, s] of MODES) {
      const accent = colorsIn(resolve('var(--accent)', s.scope))[0];
      assert.ok(accent, `${mode}: the accent colour must resolve`);
      const seen = lookAt({ axis, hover: true, dragging: true }, s.scope).filter((t) => t.visible);
      const grip = seen.find((t) => sized(t, along(axis, '2px', '48px')));
      assert.ok(grip, `${mode} ${axis}: the dragged grip must be 2 by 48`);
      assert.ok(sameColor(grip.fill, [...accent.slice(0, 3), SPLIT[mode].gripDrag]), `${mode} ${axis}: the dragged grip must be the accent at ${SPLIT[mode].gripDrag}`);
      assert.ok(colorsIn(grip.shadow).some((c) => c.slice(0, 3).every((v, i) => Math.abs(v - accent[i]) <= 0.5) && c[3] > 0), `${mode} ${axis}: the dragged grip must glow in the accent colour`);
      const line = seen.find((t) => t !== grip && sameColor(t.fill, [...accent.slice(0, 3), SPLIT[mode].lineDrag]));
      assert.ok(line, `${mode} ${axis}: the dragged hairline must be the accent at ${SPLIT[mode].lineDrag}`);
    }
  }
});

/* ——— 不随本条改变的部分 ——— */

test('The terminal inset inside a pane card keeps its current padding so terminal rows and columns do not shift', () => {
  assert.match(terminalCss, /\.terminalpane-body\s*\{[^}]*padding:\s*8px 10px 0;/);
});

test('The split projection keeps its six pixel gap and the 120 by 60 minimum pane', async () => {
  const { SPLIT_GAP_PX, MIN_PANE_W, MIN_PANE_H } = await import('../src/lib/workspaceLayout.js');
  assert.deepEqual([SPLIT_GAP_PX, MIN_PANE_W, MIN_PANE_H], [6, 120, 60]);
});

test('The visual change stays in styles: the window is not made transparent and no system material is enabled', async () => {
  const conf = JSON.parse(await read('src-tauri/tauri.conf.json'));
  for (const win of conf.app.windows) {
    assert.notEqual(win.transparent, true, 'the main window must stay opaque');
    assert.equal(win.windowEffects, undefined, 'no Mica or Acrylic window effect');
  }
});

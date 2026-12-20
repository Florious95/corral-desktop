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
const isLightRoot = (r) => r.media === '' && r.selector === ':root';
const isDarkTheme = (r) => r.media === '' && /^(:root)?\[data-theme=['"]dark['"]\]$/.test(r.selector.replace(/\s+/g, ''));
const isDarkMedia = (r) => /prefers-color-scheme:\s*dark/.test(r.media) && /^:root:not\(\[data-theme=['"]light['"]\]\)$/.test(r.selector.replace(/\s+/g, ''));
const isContrast = (r) => /prefers-contrast:\s*more/.test(r.media);

function scopeOf(...groups) {
  const scope = new Map();
  for (const rules of groups) for (const rule of rules) for (const [k, v] of declsOf(rule.body)) if (k.startsWith('--')) scope.set(k, v);
  return scope;
}
const LIGHT = scopeOf(tokenRules.filter(isLightRoot));
const DARK = scopeOf(tokenRules.filter(isLightRoot), tokenRules.filter(isDarkTheme));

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
  return null;
}
const sameColor = (a, b) => !!a && !!b && a.slice(0, 3).every((c, i) => Math.abs(c - b[i]) <= 0.5) && Math.abs(a[3] - b[3]) <= 0.005;
const colorsIn = (text) => (String(text).match(/rgba?\([^)]*\)|#[0-9a-f]{3,8}\b|\btransparent\b|\bwhite\b|\bblack\b/gi) || []).map(parseColor).filter(Boolean);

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
    const rest = layer.replace(/rgba?\([^)]*\)|#[0-9a-f]{3,8}\b/gi, ' ');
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
  return rulesOf(css).filter((rule) => rule.selector.split(',').some((part) => {
    const last = part.trim().split(/[\s>+~]+/).pop();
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

test('When the system asks for more contrast the card rings rise to the stronger opacities in both modes', () => {
  const contrast = tokenRules.filter(isContrast);
  assert.ok(contrast.length > 0, 'tokens.css must carry a prefers-contrast: more block');
  const light = scopeOf(tokenRules.filter(isLightRoot), contrast.filter((r) => !/dark/.test(r.selector)));
  const dark = scopeOf(tokenRules.filter(isLightRoot), tokenRules.filter(isDarkTheme), contrast.filter((r) => /dark/.test(r.selector)));
  assertColorToken(light, '--card-ring', SPEC.light.contrastRing, 'light contrast');
  assertColorToken(light, '--card-ring-active', SPEC.light.contrastRingActive, 'light contrast');
  assertColorToken(dark, '--card-ring', SPEC.dark.contrastRing, 'dark contrast');
  assertColorToken(dark, '--card-ring-active', SPEC.dark.contrastRingActive, 'dark contrast');
});

test('The system dark-mode block, where it redefines a card token, agrees with the explicit dark theme', () => {
  const media = scopeOf(tokenRules.filter(isDarkMedia));
  for (const name of ['--canvas', '--card-ring', '--card-ring-active', '--elev-card', '--elev-sidebar', '--elev-focused']) {
    if (!media.has(name)) continue;
    assert.equal(resolve(media.get(name), new Map([...DARK, ...media])), resolve(DARK.get(name) ?? '', DARK), `${name} differs between the two dark blocks`);
  }
  assert.ok(DARK.has('--canvas'), 'the explicit dark theme must define the canvas');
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
  for (const [name, css] of [['tokens.css', tokensCss], ['terminal.css', terminalCss], ['app.css', appCss], ['sidebar.css', sidebarCss], ['chrome.css', chromeCss]]) {
    assert.doesNotMatch(css, /5c79a3/i, `${name} must not carry #5C79A3`);
  }
  for (const rule of rulesFor(terminalCss, 'pane-host')) {
    assert.doesNotMatch(rule.body, /--pane-active-border|--input-focus/, `${rule.selector} must not outline a pane with the focus colour`);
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

const resizerRules = rulesOf(terminalCss).filter((rule) => /split-resizer/.test(rule.selector));

test('The split gap stays a six pixel drag zone in both directions', () => {
  assert.match(terminalCss, /\.split-resizer\[data-axis="x"\]\s*\{[^}]*width:\s*6px/);
  assert.match(terminalCss, /\.split-resizer\[data-axis="y"\]\s*\{[^}]*height:\s*6px/);
});

test('Hovering the split gap reveals a 2 by 32 grip and dragging stretches it to 2 by 48 in the accent colour', () => {
  const sized = (rules, px) => rules.some((rule) => {
    const d = declsOf(rule.body);
    const dims = [d.get('width'), d.get('height')].map((v) => (v || '').trim());
    return dims.includes('2px') && dims.includes(`${px}px`);
  });
  const resting = resizerRules.filter((rule) => !/is-dragging/.test(rule.selector));
  const dragging = resizerRules.filter((rule) => /is-dragging/.test(rule.selector));
  assert.ok(sized(resting, 32), 'a split-resizer grip rule must size the grip 2px by 32px');
  assert.ok(dragging.length > 0 && sized(dragging, 48), 'the dragging grip must be 2px by 48px');
  assert.ok(dragging.some((rule) => /--accent/.test(rule.body)), 'the dragging grip must use the accent colour');
});

test('At rest the split gap paints nothing: no rule outside hover or drag gives the gap a visible fill', () => {
  for (const rule of resizerRules.filter((r) => !/:hover|is-dragging/.test(r.selector))) {
    const d = declsOf(rule.body);
    const opacity = d.has('opacity') ? parseFloat(d.get('opacity')) : 1;
    const bg = d.get('background-color') ?? d.get('background');
    if (!bg || opacity === 0) continue;
    for (const [mode, s] of MODES) {
      for (const c of colorsIn(resolve(bg, s.scope))) {
        assert.equal(c[3], 0, `${mode}: ${rule.selector} paints the resting gap`);
      }
    }
  }
  assert.ok(resizerRules.some((r) => /:hover/.test(r.selector)), 'a hover rule must reveal the hairline and grip');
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

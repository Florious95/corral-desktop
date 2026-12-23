// One row height for every font: 1.19 × size, in whole device pixels. Fallbacks keep fixed-width Latin.
// Contract: win:diff/draw/rowheight, win:diff/draw/projection, shared:draw/symbols.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { override, signals } from './stage1-v2-component-fixture.js';
import { fontFaces, splitTop } from './css-cascade.js';
import { TERMINAL_FONT_FAMILIES, DEFAULT_FONT_FAMILY } from '../src/core/settings.js';
import { setNativeEngineForTests, resetNativeEngineForTests } from '../src/core/nativeCapabilities.js';

// Faces registered from script are recorded; the ones in the style sheets are read from there.
const scripted = [];
globalThis.FontFace = class { constructor(family, src, d = {}) { Object.assign(this, { family, src, weight: d.weight ?? 'normal', range: d.unicodeRange ?? 'U+0-10FFFF' }); scripted.push(this); } load() { return Promise.resolve(this); } };
const metrics = await import('../src/term/fontMetrics.js');
const { TerminalView } = await import('../src/term/TerminalView.js');
const { getFontMetrics, computeGridDimensions, clearFontMetricsCache } = metrics;

const ROWS = {
  1: [12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24, 25, 26, 27, 29],
  1.25: [15, 16, 18, 19, 21, 22, 24, 25, 27, 28, 30, 31, 33, 34, 36],
  1.5: [18, 20, 21, 23, 25, 27, 29, 30, 32, 34, 36, 37, 39, 41, 43],
  1.75: [21, 23, 25, 27, 29, 31, 33, 35, 37, 40, 42, 44, 46, 48, 50],
  2: [24, 26, 29, 31, 33, 36, 38, 40, 43, 45, 48, 50, 52, 55, 57],
};
const cells = Object.entries(ROWS).flatMap(([d, list]) => list.map((px, i) => [Number(d), i + 10, px]));

test('row height is 1.19 × size × density, rounded to whole device pixels', () => {
  assert.equal(typeof metrics.terminalRowPixels, 'function');
  for (const [density, size, px] of cells) assert.equal(metrics.terminalRowPixels(size, density), px, `${size} at ${density}`);
  assert.deepEqual([metrics.terminalRowPixels(13, 1.25), metrics.terminalRowPixels(12, 1), metrics.terminalRowPixels(24, 2)], [19, 14, 57]);
});
test('the measured cell has that height for every preset, on every platform', (t) => {
  t.after(resetNativeEngineForTests);
  for (const platform of ['windows', 'macos', 'qa-web']) {
    setNativeEngineForTests({ platform });
    clearFontMetricsCache();
    for (const fontFamily of [...TERMINAL_FONT_FAMILIES, DEFAULT_FONT_FAMILY]) for (const [density, fontSize, px] of cells) {
      const { cellHeight, h } = getFontMetrics({ fontFamily, fontSize, density });
      assert.ok(Math.abs(cellHeight * density - px) < 1e-6 && h === cellHeight, `${platform} ${fontSize} at ${density}: ${cellHeight}`);
    }
  }
});
test('metrics are cached per density, and bad sizes and densities fall back to 13 and 1', () => {
  clearFontMetricsCache();
  const at = (density, fontSize = 14) => getFontMetrics({ fontFamily: 'Consolas', fontSize, density });
  assert.equal(at(1.25), at(1.25));
  assert.notEqual(at(1.25), at(1));
  for (const bad of [0, -1, NaN, Infinity, null, '2']) {
    assert.equal(at(bad).cellHeight, 17, `density ${bad}`);
    assert.equal(at(1, bad).cellHeight, 15, `size ${bad}`);
  }
});
test('260 px holds 17 rows of size 13 at 100 % and at 125 %', (t) => {
  for (const density of [1, 1.25]) {
    const restore = override({ devicePixelRatio: density, window: { ...signals(), devicePixelRatio: density } });
    clearFontMetricsCache();
    try { assert.equal(computeGridDimensions({ width: 800, height: 260, fontFamily: 'Consolas', fontSize: 13, density }).rows, 17); } finally { restore(); }
  }
});

class FakeTerminal {
  constructor(opts) { this.options = { ...opts }; this.cols = opts.cols; this.rows = opts.rows; this.element = null; }
  open() {} onScroll() {} onData() {} reset() {} write() {} focus() {} blur() {} dispose() {} attachCustomKeyEventHandler() {}
  resize(cols, rows) { this.cols = cols; this.rows = rows; }
}
function view(t, { platform = 'windows', density = 1, height = 336, ...opts } = {}) {
  setNativeEngineForTests({ platform });
  const win = Object.assign(signals(), { devicePixelRatio: density });
  const restore = override({ window: win, devicePixelRatio: density });
  clearFontMetricsCache();
  const box = { isConnected: true, clientWidth: 800, clientHeight: height, addEventListener() {}, removeEventListener() {} };
  const v = new TerminalView(box, { TerminalCtor: FakeTerminal, disableWebgl: true, fontSize: 14, fontFamily: 'Consolas', ...opts });
  t.after(() => { v.dispose(); restore(); resetNativeEngineForTests(); });
  v.fit();
  return { v, scale: (d) => { win.devicePixelRatio = d; globalThis.devicePixelRatio = d; v.fit({ immediate: true, sync: true }); } };
}
test('a terminal fits its rows by the same height on every platform and follows a density change', (t) => {
  for (const platform of ['windows', 'macos', 'qa-web']) {
    const { v, scale } = view(t, { platform });
    assert.equal(v.rows, 19, platform); // 336 / 17
    scale(1.25);
    assert.equal(v.rows, 20, platform); // 336 / 16.8
    scale(1);
    assert.equal(v.rows, 19, `${platform}: the old density's cell is not reused`);
  }
});
test('changing the font family keeps the rows; changing the size recomputes them', (t) => {
  const { v } = view(t);
  for (const fontFamily of TERMINAL_FONT_FAMILIES) {
    v.updateFont({ fontFamily });
    assert.equal(v.rows, 19, fontFamily);
  }
  v.updateFont({ fontSize: 24 });
  assert.equal(v.rows, 11); // 336 / 29
});
test('the terminal never asks xterm for a line height below 1, which it rejects', (t) => {
  for (const density of [1, 1.25, 1.5]) {
    const { v } = view(t, { density });
    for (let fontSize = 10; fontSize <= 24; fontSize++) {
      v.updateFont({ fontSize });
      assert.ok(v.term.options.lineHeight >= 1);
    }
  }
});

/* ——— which font draws a character ——— */

const PROPORTIONAL = new Set(['Segoe UI Symbol', 'Segoe UI Emoji', 'Microsoft YaHei', '微软雅黑', 'Segoe UI']);
const FIXED = new Set(['Consolas', 'Courier New', 'Lucida Console', 'monospace']);
const YAHEI = /^(Microsoft YaHei( UI)?|微软雅黑)( Bold)?$|^MicrosoftYaHei/i;
const covers = (range, code) => !range || range.split(',').some((part) => {
  const [a, b = a] = part.trim().replace(/^U\+/i, '').split('-');
  return code >= parseInt(a.replace(/\?/g, '0'), 16) && code <= parseInt(b.replace(/\?/g, 'F'), 16);
});
const faces = () => [
  ...fontFaces.map((f) => ({ family: f['font-family'], src: f.src, weight: f['font-weight'] ?? 'normal', range: f['unicode-range'] })),
  ...scripted,
].map((f) => ({ ...f, family: f.family.replace(/["']/g, '').trim() }));
const bold = (weight) => { const n = String(weight).trim().split(/\s+/).map((w) => ({ normal: 400, bold: 700 })[w] ?? Number(w)); return n.at(-1) >= 600; };
/** The family drawing `ch` on a stock Windows, where `own` fonts (with their own Chinese glyphs) may be added. */
function drawnBy(stack, ch, own = []) {
  const code = ch.codePointAt(0), latin = code < 0x250;
  for (const raw of splitTop(stack, ',')) {
    const family = raw.trim().replace(/^["']|["']$/g, '');
    const declared = faces().filter((f) => f.family === family);
    if (declared.length) { if (declared.some((f) => covers(f.range, code))) return { family, faces: declared.filter((f) => covers(f.range, code)) }; continue; }
    if (own.includes(family)) return { family };
    if (latin ? PROPORTIONAL.has(family) || FIXED.has(family) : YAHEI.test(family)) return { family };
  }
  return { family: null };
}
const chain = (t, fontFamily) => view(t, { fontFamily }).v.term.options.fontFamily;

test('with none of the chosen fonts installed, letters and digits still come from a fixed-width font', (t) => {
  for (const stack of [...TERMINAL_FONT_FAMILIES, DEFAULT_FONT_FAMILY, 'Not Installed, "Neither This"', 'Not Installed, monospace']) for (const ch of 'Ag0') {
    const { family, faces: own } = drawnBy(chain(t, stack), ch);
    const locals = (own ?? []).flatMap((f) => [...f.src.matchAll(/local\(\s*["']?([^"')]+)/g)].map((m) => m[1].replace(/[ -]Bold$/, '')));
    assert.ok(own ? locals.length && locals.every((n) => FIXED.has(n)) : FIXED.has(family), `${stack}: "${ch}" is drawn by ${family}`);
  }
});
test('the chosen font still draws the letters, and generic monospace stays last', (t) => {
  for (const stack of TERMINAL_FONT_FAMILIES) {
    const family = chain(t, stack), first = splitTop(stack, ',')[0].trim();
    assert.equal(drawnBy(family, 'A', [first]).family, first);
    assert.match(family, /,\s*monospace$/);
    assert.ok(family.includes(stack), 'the chosen stack is kept whole');
  }
});
test('Chinese and full-width punctuation come from Microsoft YaHei even if the text font has them; bold uses its bold', (t) => {
  const family = chain(t, 'Sarasa Mono SC, Consolas');
  for (const ch of '汉（），。「」『』：') {
    const hit = drawnBy(family, ch, ['Sarasa Mono SC']);
    const local = (f) => /local\(\s*["']?([^"')]+)/.exec(f.src)?.[1] ?? '';
    const isYaHei = hit.faces ? hit.faces.every((f) => YAHEI.test(local(f))) : YAHEI.test(hit.family ?? '');
    assert.ok(isYaHei, `"${ch}" is drawn by ${hit.family}`);
    if (hit.faces) assert.ok(hit.faces.some((f) => bold(f.weight) && /bold/i.test(local(f))), `"${ch}" has a bold face of the same font`);
  }
});

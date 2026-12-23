// Presets tell which fonts are installed and which one is really used.
// Contract: win:diff/chrome/presets, shared:chrome/typeface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, evt } from './stage1-app-fixture.js';
import { override } from './stage1-v2-component-fixture.js';
import { live, inApp } from './live-tree.js';
import { MODES, all, byClass, accessibleName, computed, color, hex, splitTop, text, toElements } from './css-cascade.js';
import { TERMINAL_FONT_FAMILIES, DEFAULT_FONT_FAMILY } from '../src/core/settings.js';

const lib = () => import('../src/lib/fontAvailability.js');
const names = (stack) => splitTop(stack, ',').map((s) => s.trim().replace(/^["']|["']$/g, ''));
const SYMBOLS = ['Corral Symbols', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'Apple Symbols', 'Apple Color Emoji', 'Segoe UI Symbol', 'Segoe UI Emoji'];

/* Advance widths per em. Courier New is as wide as the generic monospace, Arimo as the generic sans. */
const GENERIC = { monospace: 0.6, serif: 0.45, 'sans-serif': 0.5, 'system-ui': 0.52, cursive: 0.4, fantasy: 0.41 };
const INSTALLED = { Consolas: 0.55, 'Lucida Console': 0.6025, 'Courier New': 0.6, Arimo: 0.5 };
function canvas(measure) {
  return class {
    getContext() {
      let font = '10px sans-serif';
      return { get font() { return font; }, set font(v) { font = v; }, measureText: (s) => ({ width: measure(font, s) }) };
    }
  };
}
const width = (font, s) => {
  const [, px, stack] = /([\d.]+)px(?:\/\S+)?\s+(.*)$/.exec(font);
  for (const n of names(stack)) {
    const w = GENERIC[n] ?? INSTALLED[n];
    if (w) return w * px * s.length;
  }
  return 0.45 * px * s.length;
};
function environment(t, Canvas) {
  const document = { createElement: () => { if (!Canvas) throw new Error('no canvas'); return new Canvas(); }, fonts: { check: () => true } };
  t.after(override({ document, window: { document }, OffscreenCanvas: Canvas ?? undefined }));
}

test('a font counts as installed only when text set in it differs from the fallback', async (t) => {
  const { isFontInstalled } = await lib();
  environment(t, canvas(width));
  const got = Object.fromEntries(['Consolas', 'Lucida Console', 'Courier New', 'Arimo', 'Fira Code', 'JetBrains Mono', 'Menlo'].map((n) => [n, isFontInstalled(n)]));
  assert.deepEqual(got, { Consolas: true, 'Lucida Console': true, 'Courier New': true, Arimo: true, 'Fira Code': false, 'JetBrains Mono': false, Menlo: false });
});
test('where text cannot be measured the answer is unknown, not a guess', async (t) => {
  const { isFontInstalled } = await lib();
  environment(t, null);
  assert.equal(isFontInstalled('Consolas'), null);
});
test('the actual font is the first installed text font; symbol, emoji and generic names never count', async () => {
  const { resolveActualFont } = await lib();
  const only = (...list) => (n) => list.includes(n) || SYMBOLS.includes(n);
  assert.equal(resolveActualFont(TERMINAL_FONT_FAMILIES[1], only('Lucida Console', 'Consolas')), 'Lucida Console');
  assert.equal(resolveActualFont('"Consolas", Menlo', only('Consolas', 'Menlo')), 'Consolas');
  assert.equal(resolveActualFont(DEFAULT_FONT_FAMILY, only('Consolas')), 'Consolas');
  assert.equal(resolveActualFont([...SYMBOLS.map((s) => `"${s}"`), 'ui-monospace', 'monospace', 'serif', 'sans-serif', 'system-ui'].join(', '), () => true), null);
  assert.equal(resolveActualFont('Menlo, monospace', only()), null);
});

async function dialog(t, isFontInstalled, family = 'Consolas') {
  const f = await fixture(t);
  const { default: SettingsDialog } = await import('../src/components/chrome/SettingsDialog.jsx');
  let props = { open: true, settings: { 'terminal.fontFamily': family, 'terminal.fontSize': 13 }, isFontInstalled, onClose() {}, onUpdateSettings: (k, v) => { props = { ...props, settings: { ...props.settings, [k]: v } }; saved.push(v); } };
  const saved = [];
  const tree = live(SettingsDialog, props);
  f.cleanup.push(() => tree.unmount());
  const dom = (theme) => inApp(toElements(tree.run(props)), theme);
  const presets = (theme) => all(byClass(dom(theme), 'settings-font-presets')[0], (n) => n.tag === 'button');
  return { dom, presets, saved, preset: (name) => presets().find((n) => text(n).includes(name)), reopen: (next) => { props = { ...props, open: false }; dom(); props = { ...props, ...next, open: true }; } };
}
const windows = (n) => ['Consolas', 'Lucida Console', ...SYMBOLS].includes(n);
const firstUsed = (stack, installed) => names(stack).find((n) => n === 'monospace' || (installed(n) && !SYMBOLS.includes(n)));

test('missing presets are marked, also for screen readers, and drawn in the interface font', async (t) => {
  const d = await dialog(t, windows);
  assert.deepEqual(d.presets().map((n) => [names(text(n).replace('未安装', ''))[0].trim(), /未安装/.test(text(n)), /未安装/.test(accessibleName(n))]),
    [['Cascadia Code', true, true], ['JetBrains Mono', true, true], ['Fira Code', true, true], ['Menlo', true, true], ['Consolas', false, false], ['Courier New', true, true]]);
  for (const env of MODES) for (const n of d.presets(env.theme)) {
    const label = all(n, (x) => x.children.some((c) => typeof c === 'string' && c.trim() && !c.includes('未安装')))[0];
    const family = computed(label, env).get('font-family') ?? '';
    if (text(n).includes('Consolas')) assert.equal(names(family)[0], 'Consolas');
    else {
      assert.ok(!TERMINAL_FONT_FAMILIES.some((stack) => names(stack)[0] === names(family)[0]), `${text(n)} is not written in ${family}`);
      assert.equal(hex(color(computed(label, env).get('color'))), { light: '#55524B', dark: '#B7C0CD' }[env.mode]);
    }
  }
});
test('the font line names the installed font in use', async (t) => {
  const d = await dialog(t, windows);
  assert.match(text(d.dom()), /正在使用 Consolas/);
  assert.doesNotMatch(text(d.dom()), /Consolas 未安装/);
});
test('a missing preset can be chosen: the whole stack is saved, and the line and preview name the font in use', async (t) => {
  const d = await dialog(t, windows);
  d.preset('JetBrains Mono').props.onClick(evt(0, 0));
  assert.deepEqual(d.saved, [TERMINAL_FONT_FAMILIES[1]]);
  assert.equal(d.preset('JetBrains Mono').attrs['aria-pressed'], 'true');
  assert.match(text(d.dom()), /JetBrains Mono 未安装，正在使用 Lucida Console/);
  assert.equal(firstUsed(computed(byClass(d.dom(), 'settings-preview-sample')[0], MODES[0]).get('font-family'), windows), 'Lucida Console');
});
test('with nothing of the stack installed the line says so and the preview falls to a fixed-width font', async (t) => {
  const d = await dialog(t, (n) => SYMBOLS.includes(n), 'Menlo, "Segoe UI Mono"');
  assert.match(text(d.dom()), /Menlo 未安装，正在使用 系统等宽字体|Menlo 未安装，正在使用系统等宽字体/);
  assert.equal(firstUsed(computed(byClass(d.dom(), 'settings-preview-sample')[0], MODES[0]).get('font-family'), () => false), 'monospace');
});
test('when fonts cannot be checked nothing is claimed', async (t) => {
  const d = await dialog(t, () => null);
  assert.equal(d.presets().length, 6);
  assert.doesNotMatch(text(d.dom()), /未安装|正在使用/);
});
test('installed fonts are checked again each time the settings open', async (t) => {
  let has = false;
  const d = await dialog(t, (n) => n === 'Consolas' || (has && n === 'Fira Code'));
  assert.match(text(d.preset('Fira Code')), /未安装/);
  has = true;
  d.reopen();
  assert.doesNotMatch(text(d.preset('Fira Code')), /未安装/);
});
test('the note on the font in use may be shortened; preset names and their mark may not', async (t) => {
  const d = await dialog(t, windows, TERMINAL_FONT_FAMILIES[1]);
  const env = MODES[0];
  const line = all(d.dom(), (n) => n.children.some((x) => typeof x === 'string' && x.includes('正在使用')))[0];
  assert.ok(line);
  assert.equal(computed(line, env).get('text-overflow'), 'ellipsis');
  for (const n of d.presets().flatMap((x) => all(x, () => true))) assert.notEqual(computed(n, env).get('text-overflow'), 'ellipsis');
});

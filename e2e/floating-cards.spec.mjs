#!/usr/bin/env node
/**
 * Floating cards on the canvas (Windows) — end-to-end check, deferred run.
 *
 * Drives the real Corral window through WebView2's DevTools protocol with real
 * mouse input (Input.dispatchMouseEvent), the same way the existing
 * scripts/windows-5090-* gates attach. It only reads computed styles and
 * geometry; it does not read credentials or terminal content.
 *
 * Before running (owner-supplied Windows environment, the new build installed):
 *   1. Start Corral with a debug port, e.g. in PowerShell:
 *        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=19250'
 *        & "$env:LOCALAPPDATA\Corral\Corral.exe"
 *   2. Connect a host. The selected Spaces list must show at least two
 *      sessions that are not open in any tab. Keep the sidebar expanded.
 *   3. From the checkout (after npm ci):
 *        node e2e/floating-cards.spec.mjs --debug-port 19250 --output floating-cards.json
 *
 * The script opens one new tab, splits it, opens a menu, the settings dialog
 * and the devices popover, switches dark → light, then closes its tab and
 * restores the theme it found. Exit 0 = every check passed, 1 = a check
 * failed (see the receipt), 2 = usage or the page could not be reached.
 *
 * It does not prove per-pixel colours, exact shadow radii or frame rate.
 */
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import WebSocket from 'ws';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const port = Number(arg('--debug-port', '19250'));
const output = arg('--output');
const timeoutMs = Number(arg('--timeout-ms', '30000'));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('usage: node e2e/floating-cards.spec.mjs --debug-port <port> [--output <file>] [--timeout-ms <ms>]');
  process.exit(2);
}

const EXPECT = {
  dark: {
    canvas: [24, 27, 33, 1],
    sidebar: [32, 35, 42, 1],
    ring: [255, 255, 255, 0.07],
    ringActive: [255, 255, 255, 0.14],
    accent: [143, 170, 220],
    dialog: [30, 36, 45, 1],
    popover: [39, 47, 58, 1],
  },
  light: {
    canvas: [236, 234, 229, 1],
    sidebar: [246, 245, 241, 1],
    ring: [42, 36, 25, 0.08],
    ringActive: [42, 36, 25, 0.16],
    accent: [46, 88, 152],
    dialog: [252, 251, 249, 1],
    popover: [252, 251, 249, 1],
  },
};
const OLD_OUTLINE = [92, 121, 163]; // #5C79A3
const GUTTER = 6;
const TOL = 1;

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      let message;
      try { message = JSON.parse(String(raw)); } catch { return; }
      const pending = message.id && this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'CDP error'));
      else pending.resolve(message.result);
    });
  }
  async send(method, params = {}) {
    await this.open;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws.close(); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findPage() {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('WebView2 page did not become available on the debug port');
}

// In-page probes: computed styles and rectangles only.
const PROBES = String.raw`
window.__fc = {
  rect(el) { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; },
  style(el, pseudo) {
    const cs = getComputedStyle(el, pseudo || null);
    return { bg: cs.backgroundColor, shadow: cs.boxShadow, radius: cs.borderTopLeftRadius,
      border: cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor,
      outline: cs.outlineWidth + ' ' + cs.outlineStyle + ' ' + cs.outlineColor,
      opacity: cs.opacity, width: cs.width, height: cs.height, content: cs.content, display: cs.display, visibility: cs.visibility };
  },
  visible(sel) { return [...document.querySelectorAll(sel)].filter((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; }); },
  canvas() {
    return ['html', 'body', '#root', '.app-root', '.app-body'].map((sel) => { const el = document.querySelector(sel); return el ? { sel, bg: getComputedStyle(el).backgroundColor } : null; }).filter(Boolean);
  },
  sidebarCards() {
    const host = document.querySelector('.app-left');
    if (!host) return [];
    return [host, ...host.querySelectorAll('*')].map((el) => ({ cls: String(el.className || el.tagName), rect: this.rect(el), ...this.style(el) }))
      .filter((x) => x.rect.width > 100 && x.rect.height > 100);
  },
  panes() {
    return this.visible('.pane-host').map((el) => ({ active: el.classList.contains('is-active'), rect: this.rect(el), self: this.style(el), after: this.style(el, '::after'), before: this.style(el, '::before') }));
  },
  decor(el) {
    const parts = [{ part: 'self', ...this.style(el), rect: this.rect(el) }, { part: '::before', ...this.style(el, '::before') }, { part: '::after', ...this.style(el, '::after') }];
    for (const child of el.querySelectorAll('*')) parts.push({ part: 'child', ...this.style(child), rect: this.rect(child) });
    return parts;
  },
  resizer() { const el = this.visible('.split-resizer')[0]; return el ? { rect: this.rect(el), decor: this.decor(el) } : null; },
  surface(sel) { const el = this.visible(sel)[0]; return el ? { rect: this.rect(el), ...this.style(el) } : null; },
  rowCenter(index) {
    const saved = localStorage.getItem('corral.workspace.v2') || '';
    const rows = this.visible('.agents-row').filter((row) => !saved.includes(JSON.stringify(row.dataset.agentKey)));
    const el = rows[index];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, key: el.dataset.agentKey };
  },
  center(sel) { const el = this.visible(sel)[0]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
  themeButtons() { return [...document.querySelectorAll('.settings-segmented-btn')].map((b) => ({ text: b.textContent.trim(), checked: b.getAttribute('aria-checked') === 'true' })); },
  window() { return { width: window.innerWidth, height: window.innerHeight }; },
};
true`;

function parseColors(text) {
  const out = [];
  for (const m of String(text).matchAll(/rgba?\(([^)]*)\)|color\(srgb\s+([^)]*)\)/g)) {
    const n = (m[1] ?? m[2]).match(/[\d.]+/g).map(Number);
    const k = m[1] ? 1 : 255; // color(srgb …) channels are 0–1
    out.push([n[0] * k, n[1] * k, n[2] * k, n[3] ?? 1]);
  }
  return out;
}
const sameRgb = (a, b) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) <= 1);
const sameColor = (a, b) => sameRgb(a, b) && Math.abs((a[3] ?? 1) - (b[3] ?? 1)) <= 0.01;
const hasColor = (text, want) => parseColors(text).some((c) => sameColor(c, want));
const near = (a, b) => Math.abs(a - b) <= TOL;
const strokeText = (s) => [s.shadow, s.border, s.outline].join(' | ');

const receipt = { startedAt: new Date().toISOString(), port, steps: [] };
function check(step, name, pass, details = {}) {
  receipt.steps.push({ step, name, pass: !!pass, details });
  console.log(`${pass ? 'ok  ' : 'FAIL'} [${step}] ${name}`);
}

async function main() {
  const page = await findPage();
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  const evaluate = async (expression) => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(`page evaluation failed: ${expression.slice(0, 60)}`);
    return result.result?.value;
  };
  const mouse = (type, x, y, button = 'left', clickCount = 1) => cdp.send('Input.dispatchMouseEvent', {
    type, x, y, button: type === 'mouseMoved' ? 'none' : button, clickCount, buttons: type === 'mouseMoved' ? 0 : undefined,
  });
  const click = async (x, y, button = 'left') => { await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y, button); await mouse('mouseReleased', x, y, button); await sleep(250); };
  const clickSel = async (sel) => { const c = await evaluate(`__fc.center(${JSON.stringify(sel)})`); if (!c) throw new Error(`${sel} is not on screen`); await click(c.x, c.y); };
  const key = async (keyName, code) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code, windowsVirtualKeyCode: keyName === 'Escape' ? 27 : 0 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: keyName === 'Escape' ? 27 : 0 });
    await sleep(250);
  };
  const dragPath = async (from, to, steps = 12, release = true) => {
    await mouse('mouseMoved', from.x, from.y);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i += 1) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await sleep(16);
    }
    if (release) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(400);
  };

  const chooseTheme = async (label) => {
    await clickSel('.sidebar-settings-btn');
    const buttons = await evaluate('__fc.themeButtons()');
    const index = buttons.findIndex((b) => b.text === label);
    if (index < 0) throw new Error(`theme option ${label} not found`);
    const pos = await evaluate(`(() => { const b = document.querySelectorAll('.settings-segmented-btn')[${index}]; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await click(pos.x, pos.y);
    await clickSel('.settings-done');
    await sleep(300);
  };

  await cdp.send('Runtime.enable');
  await evaluate(PROBES);

  // Remember the theme the owner had, to restore it at the end.
  await clickSel('.sidebar-settings-btn');
  const originalTheme = (await evaluate('__fc.themeButtons()')).find((b) => b.checked)?.text || '跟随系统';
  await clickSel('.settings-done');
  receipt.originalTheme = originalTheme;

  // ——— Step 1 (dark): canvas, solid sidebar card, gutters ———
  await chooseTheme('深色');
  const checkShell = async (mode) => {
    const want = EXPECT[mode];
    const win = await evaluate('__fc.window()');
    const canvas = await evaluate('__fc.canvas()');
    check(1, `${mode}: the window background is the canvas colour`, canvas.some((c) => hasColor(c.bg, want.canvas)), { canvas });
    const cards = await evaluate('__fc.sidebarCards()');
    const card = cards.find((c) => hasColor(c.bg, want.sidebar));
    check(1, `${mode}: the sidebar is a card in its solid colour (no desktop show-through)`, !!card, { candidates: cards.map((c) => ({ cls: c.cls, bg: c.bg })) });
    if (card) {
      check(1, `${mode}: the sidebar card sits ${GUTTER}px from the window's left and bottom edges`, near(card.rect.left, GUTTER) && near(win.height - card.rect.bottom, GUTTER), { rect: card.rect, win });
      check(1, `${mode}: the sidebar card has a 10px corner, the card ring and a shadow`, card.radius === '10px' && hasColor(strokeText(card), want.ring) && card.shadow !== 'none', { radius: card.radius, shadow: card.shadow, border: card.border });
    }
    return card;
  };
  const darkCard = await checkShell('dark');

  // ——— Step 2: one pane with a ring, then a split with a quiet gap, hover grip, drag grip, focus ring ———
  await clickSel('.tb-tab-add');
  const first = await evaluate('__fc.rowCenter(0)');
  const second = await evaluate('__fc.rowCenter(1)');
  if (!first || !second) throw new Error('need at least two sessions in the sidebar that are not open in any tab');
  await click(first.x, first.y);
  await sleep(600);
  const checkPanes = async (mode, expectCount) => {
    const want = EXPECT[mode];
    const panes = await evaluate('__fc.panes()');
    check(2, `${mode}: ${expectCount} pane card(s) on screen`, panes.length === expectCount, { count: panes.length });
    for (const [i, p] of panes.entries()) {
      const all = [p.self, p.after, p.before].map(strokeText).join(' | ');
      check(2, `${mode}: pane ${i + 1} has a 10px corner`, p.self.radius === '10px', { radius: p.self.radius });
      check(2, `${mode}: pane ${i + 1} ${p.active ? '(focused) has the brighter ring' : 'has the card ring'}`, hasColor(all, p.active ? want.ringActive : want.ring), { strokes: all });
      check(2, `${mode}: pane ${i + 1} has no #5C79A3 or focus-colour outline`, !parseColors(all).some((c) => sameRgb(c, OLD_OUTLINE)), { strokes: all });
    }
    return panes;
  };
  const single = await checkPanes('dark', 1);
  const win = await evaluate('__fc.window()');
  if (single[0]) {
    const p = single[0].rect;
    check(2, 'dark: the stage card leaves the canvas gutter on the right and bottom', near(win.width - p.right, GUTTER) && near(win.height - p.bottom, GUTTER), { pane: p, win });
    if (darkCard) check(2, 'dark: the stage card is one gutter away from the sidebar card', near(p.left - darkCard.rect.right, GUTTER), { pane: p.left, sidebarRight: darkCard.rect.right });
    // Split: drag the second session straight across onto the right part of the pane;
    // crossing another row on the way would select rows instead.
    await dragPath(second, { x: p.right - 30, y: second.y }, 20);
  }
  const split = await checkPanes('dark', 2);
  if (split.length === 2) {
    const [a, b] = [...split].sort((x, y) => x.rect.left - y.rect.left);
    check(2, 'dark: the canvas shows through a 6px gap between the two pane cards', near(b.rect.left - a.rect.right, GUTTER), { a: a.rect, b: b.rect });
  }
  const resting = await evaluate('__fc.resizer()');
  const lit = (decor) => decor.filter((d) => Number(d.opacity) > 0 && parseColors(d.bg).some((c) => c[3] > 0));
  check(2, 'dark: at rest the gap paints nothing', resting && lit(resting.decor).length === 0, { decor: resting?.decor });
  if (resting) {
    const c = { x: resting.rect.left + resting.rect.width / 2, y: resting.rect.top + resting.rect.height / 2 };
    await mouse('mouseMoved', c.x, c.y);
    await sleep(300);
    const hover = await evaluate('__fc.resizer()');
    const grip = (decor, len) => decor.some((d) => Number(d.opacity) > 0 && ((d.width === '2px' && d.height === `${len}px`) || (d.rect && near(d.rect.width, 2) && near(d.rect.height, len))));
    check(2, 'dark: hovering the gap shows a 2×32 grip', grip(hover.decor, 32), { decor: hover.decor });
    await dragPath(c, { x: c.x + 2, y: c.y }, 2, false);
    const dragging = await evaluate('__fc.resizer()');
    check(2, 'dark: dragging stretches the grip to 2×48', grip(dragging.decor, 48), { decor: dragging.decor });
    check(2, 'dark: the dragged grip uses the accent colour', dragging.decor.some((d) => parseColors(d.bg).some((col) => sameColor(col, [...EXPECT.dark.accent, 0.9]))), { decor: dragging.decor });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'left', buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(300);
  }
  // Focus the other pane: the brighter ring moves with focus (checked inside checkPanes).
  const before = await evaluate('__fc.panes()');
  const idle = before.find((p) => !p.active);
  if (idle) {
    await click(idle.rect.left + idle.rect.width / 2, idle.rect.top + 20);
    await checkPanes('dark', 2);
  }

  // ——— Step 3: menu, dialog and popover are cards ———
  const checkSurfaces = async (mode) => {
    const want = EXPECT[mode];
    const surface = async (label, sel, colour) => {
      const s = await evaluate(`__fc.surface(${JSON.stringify(sel)})`);
      check(3, `${mode}: ${label} is a card with a 10px corner, the card ring and a shadow`, !!s && s.radius === '10px' && hasColor(strokeText(s), want.ring) && s.shadow !== 'none', { surface: s });
      check(3, `${mode}: ${label} is opaque and has its own colour`, !!s && s.opacity === '1' && hasColor(s.bg, colour), { bg: s?.bg, colour });
    };
    const row = await evaluate(`(() => { const el = __fc.visible('.agents-row')[0]; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await click(row.x, row.y, 'right');
    await surface('the context menu', '.cm', want.popover);
    await clickSel('.cm-overlay');
    await clickSel('.sidebar-settings-btn');
    await surface('the settings dialog', '.chr-dialog', want.dialog);
    await clickSel('.settings-done');
    await clickSel('.sidebar-devices');
    await surface('the devices popover', '.dp', want.popover);
    await clickSel('.dp-overlay');
  };
  await checkSurfaces('dark');

  // ——— Step 4: light mode, repeat ———
  await chooseTheme('浅色');
  await checkShell('light');
  await checkPanes('light', 2);
  await checkSurfaces('light');

  // ——— Clean up: close the tab this run opened, restore the theme ———
  const closeBtn = await evaluate(`(() => { const el = document.querySelector('.tb-tab.is-active .tb-tab-close'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (closeBtn) await click(closeBtn.x, closeBtn.y);
  await chooseTheme(originalTheme);
  await key('Escape', 'Escape');
  cdp.close();
}

let exitCode = 0;
try {
  await main();
  exitCode = receipt.steps.every((s) => s.pass) ? 0 : 1;
} catch (error) {
  receipt.error = error.message;
  console.error(`aborted: ${error.message}`);
  exitCode = 2;
}
receipt.finishedAt = new Date().toISOString();
receipt.passed = receipt.steps.filter((s) => s.pass).length;
receipt.failed = receipt.steps.filter((s) => !s.pass).length;
if (output) writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`${receipt.passed} passed, ${receipt.failed} failed${receipt.error ? `, aborted: ${receipt.error}` : ''}`);
process.exit(exitCode);

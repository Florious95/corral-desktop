#!/usr/bin/env node
/**
 * Stage 2 parity with the Mac app (visual recast), in the real Windows window.
 *
 * Every case starts the installed app in a fresh throwaway profile against its
 * own scripted hosts, works it with page-level pointer and keys, and judges
 * what the window painted (screenshots), what the user can read and reach, and
 * what reached the hosts. Page size, display density and system appearance are
 * set through WebView2 remote debugging; system settings are never changed.
 *
 *   node e2e/win-parity-s2.spec.mjs --exe <corral-desktop.exe> \
 *     --bundle com.corral.desktop.test.<id> --commit <sha> --out <new folder> \
 *     [--only surfaces,contrast,settings,saving,fonts,rows,history,pointer,states,devices,redraw,tabs] \
 *     [--densities native,1,1.5] [--debug-port 32943] [--host-port 32948]
 *
 * Add 1.25 and 2 to --densities for the full acceptance sweep. "native" is the
 * density Windows gives the window.
 *
 * Run it in a signed-in desktop session (a window opened from SSH has none).
 * Requirements for the app folder are in harness.mjs. The pointer shape Windows
 * really draws is not in screenshots: a person has to look at it.
 *
 * Exit 0: all passed. 1: a check failed. 2: wrong usage or unsafe environment.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { App, Host, Picture, Receipt, assertIsolated, expect, session, sleep, until } from './harness.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const options = { exe: arg('exe'), bundle: arg('bundle'), commit: arg('commit'), out: arg('out') };
const debugPort = Number(arg('debug-port', '32943'));
const hostPort = Number(arg('host-port', '32948'));
const densities = arg('densities', 'native,1,1.5').split(',').map((d) => (d === 'native' ? 0 : Number(d)));

const receipt = new Receipt({ suite: 'win-parity-s2', commit: options.commit, bundle: options.bundle, debugPort, hostPorts: [hostPort, hostPort + 1], densities, input: 'WebView2 remote debugging, page level; page focus emulated' });

/* ——— what the contract fixes ——— */

const DARK = {
  name: 'dark', button: '深色', dialog: '#1E242D', popover: '#272F3A', focus: '#8FAADC', text: '#E5E7EB', claude: '#CF856C', terminal: '#0F1115',
};
const LIGHT = {
  name: 'light', button: '浅色', dialog: '#FCFBF9', popover: '#FCFBF9', focus: '#8F7B4B', text: '#3A3835', claude: '#A95F48', terminal: '#FBFAF8',
};
const CLAUDE_BRAND = '#D97757';
const TRACKING_HINT = '侧栏始终跟随当前会话；打开后，还采用终端报告的当前目录。';
const PRESETS = ['Cascadia Code', 'JetBrains Mono', 'Fira Code', 'Menlo', 'Consolas', 'Courier New'];
const rowPixels = (size, density) => Math.round(size * 1.19 * density);

/* ——— fixtures ——— */

const ZETA = '/srv/zeta', ALPHA = '/srv/alpha';
const hostA = (sessions) => new Host({ id: 'local', name: 'Host A', port: hostPort, sessions: sessions ?? [
  session(1, 'zeta-1', ZETA), session(2, 'zeta-2', ZETA), session(3, 'alpha-1', ALPHA), session(4, 'alpha-2', ALPHA), session(5, 'alpha-3', ALPHA),
] });
const hostB = () => new Host({ id: 'hostb', name: 'Host B', port: hostPort + 1, sessions: [session(1, 'beta-1', ALPHA)] });

/** A host that can keep its first catalog back. */
class LateHost extends Host {
  held = [];
  reply(conn, type, p) { if (type === 'list' && this.held) this.held.push([conn, type, p]); else super.reply(conn, type, p); }
  releaseList() { const held = this.held; this.held = null; for (const args of held) super.reply(...args); }
}

/* ——— page probes: read only ——— */

const PROBES = String.raw`(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const all = (css) => [...document.querySelectorAll(css)].filter(seen);
  const rect = (r) => ({ x: r.left, y: r.top, w: r.width, h: r.height });
  const find = (what) => {
    if (typeof what === 'string') return all(what)[0];
    if (what.row) return all('.agents-row').find((el) => el.dataset.agentKey === what.row);
    if (what.space) return all('.spaces-row').find((el) => el.dataset.spaceKey === what.space);
    if (what.tab) return all('.tb-tab').find((el) => el.dataset.tabUid === what.tab);
    if (what.pane) return all('.pane-host').find((el) => el.dataset.paneUid === what.pane);
    const root = what.within ? find(what.within) : document;
    return root && [...root.querySelectorAll(what.css)].filter(seen).find((el) => what.text === undefined || el.textContent.trim() === what.text || (what.part && el.textContent.includes(what.text)));
  };
  const rgba = (text) => { const m = String(text).match(/rgba?\(([^)]*)\)|color\(srgb\s+([^)]*)\)/); if (!m) return [0, 0, 0, 0]; const n = (m[1] ?? m[2]).match(/[\d.]+/g).map(Number), k = m[1] ? 1 : 255; return [n[0] * k, n[1] * k, n[2] * k, n[3] ?? 1]; };
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3]));
  const behind = (el) => { const stack = []; for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3]) stack.push(c); if (c[3] === 1) break; } return stack.reverse().reduce((under, c) => over(c, under), [255, 255, 255]); };
  const light = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const letters = (el) => { const out = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); while (walk.nextNode()) if (walk.currentNode.data.trim() && seen(walk.currentNode.parentElement)) out.push(walk.currentNode); return out; };
  const lines = (el) => letters(el).flatMap((node) => { const r = document.createRange(); r.selectNodeContents(node); return [...r.getClientRects()].map(rect); });
  window.__s2 = {
    box: (what) => { const el = find(what); return el ? rect(el.getBoundingClientRect()) : null; },
    boxes: (css) => all(css).map((el) => rect(el.getBoundingClientRect())),
    read: (what) => find(what)?.innerText.trim() ?? null,
    value: (what) => find(what)?.value ?? null,
    style: (what, ...names) => { const el = find(what), s = el && getComputedStyle(el); return s ? Object.fromEntries(names.map((n) => [n, s[n]])) : null; },
    fits: (what) => { const el = find(what); return el ? { text: el.textContent.trim(), full: el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).display === 'inline', lines: new Set(lines(el).map((r) => Math.round(r.y / 6))).size } : null; },
    lines: (what) => { const el = find(what); return el ? lines(el) : []; },
    ink: (what) => { const el = find(what); if (!el) return null; const node = letters(el)[0]; return node ? rgba(getComputedStyle(node.parentElement).color).slice(0, 3) : null; },
    /* the background and ink of a pressed element, up to the frame where holding it turns into a drag */
    recordPress: (what) => {
      const el = find(what), began = performance.now(), full = getComputedStyle(el).opacity; let last = null;
      const tick = () => {
        const s = getComputedStyle(el), ms = performance.now() - began;
        if (s.opacity !== full || ms > 600) return;
        if (el.matches(':active')) last = { fill: rgba(s.backgroundColor), ink: window.__s2.ink(what), box: rect(el.getBoundingClientRect()), ms };
        requestAnimationFrame(tick);
      };
      window.__s2.pressed = () => last;
      tick();
    },
    fill: (what) => rgba(getComputedStyle(find(what)).backgroundColor),
    opacity: (what) => { let o = 1; for (let e = find(what); e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; },
    /* the weakest text of each kind against what lies under it */
    textContrast: (kinds) => kinds.map((css) => {
      const seenHere = all(css).filter((el) => !el.closest(':disabled, .is-disabled') && letters(el).length);
      const worst = seenHere.map((el) => ({ css, ratio: ratio(over(rgba(getComputedStyle(letters(el)[0].parentElement).color), behind(el)), behind(el)) })).sort((a, b) => a.ratio - b.ratio)[0];
      return worst ? { css, ratio: Math.round(worst.ratio * 100) / 100 } : { css, ratio: null };
    }),
    placeholder: (css) => { const el = all(css)[0]; return el ? Math.round(ratio(over(rgba(getComputedStyle(el, '::placeholder').color), behind(el)), behind(el)) * 100) / 100 : null; },
    /* the pointer the page asks for at a point; "auto" resolved the way a browser does */
    pointer: (points) => points.map(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return { x, y, cursor: 'none' };
      const s = getComputedStyle(el), field = el.matches('textarea, input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=button])');
      let cursor = s.cursor;
      if (cursor === 'auto') cursor = field ? 'text' : el.closest('a[href]') ? 'pointer'
        : s.userSelect !== 'none' && lines(el).some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) ? 'text' : 'default';
      const named = (el.closest('svg') && el.closest('button')) || el;
      return { x, y, cursor, on: (named.className?.baseVal ?? named.className ?? '').toString().slice(0, 60) || el.tagName, field, link: !!el.closest('a[href]') };
    }),
    focus: () => { const el = document.activeElement; return { ring: !!el && el !== document.body && el.matches(':focus-visible'), role: el?.getAttribute('role'), cls: String(el?.className ?? ''), id: el?.id ?? '', text: el?.textContent.trim().slice(0, 40), inRow: el?.classList.contains('dp-row') ?? false }; },
    screen: (uid) => { const pane = find({ pane: uid }); return pane ? [...pane.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent.replace(/\u00a0/g, ' ').trimEnd()) : null; },
    cursor: (uid) => {
      const mark = find({ pane: uid })?.querySelector('.xterm-rows .xterm-cursor');
      if (!mark) return null;
      const row = mark.closest('.xterm-rows > div');
      let col = 0;
      for (let e = mark.previousSibling; e; e = e.previousSibling) col += [...e.textContent].length;
      return { row: [...row.parentElement.children].indexOf(row) + 1, col: col + 1 };
    },
    grid: (uid) => { const el = find({ pane: uid })?.querySelector('.xterm-rows'), t = find({ pane: uid })?.querySelector('.terminalpane'); return el ? { ...rect(el.getBoundingClientRect()), rows: el.children.length, cols: Number(t.dataset.cols) } : null; },
    fill: () => { const pad = 'e2e.filler'; let size = 1 << 22, text = ''; while (size >= 1) { try { localStorage.setItem(pad, text + 'x'.repeat(size)); text += 'x'.repeat(size); } catch { size = Math.floor(size / 2); } } return text.length; },
    drain: () => localStorage.removeItem('e2e.filler'),
    /* storage refuses, as in a locked-down or full profile */
    refuse: (name) => { const real = Storage.prototype.setItem; window.__s2.allow = () => { Storage.prototype.setItem = real; }; Storage.prototype.setItem = () => { throw new DOMException('Refused by the test: ' + name, name); }; },
    allow: () => {},
  };
  return true;
})()`;
const ask = (app, name, ...args) => app.eval('window.__s2.' + name + '(' + args.map((a) => JSON.stringify(a)).join(',') + ')');

/* ——— pixels ——— */

const hex = (text) => [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16));
const toHex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const apart = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const light = (c) => { const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const round = (n, k = 100) => Math.round(n * k) / k;
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
const inset = (r, n) => ({ x: r.x + n, y: r.y + n, w: r.w - 2 * n, h: r.h - 2 * n });
const overlap = (a, b) => { const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y; return w > 0 && h > 0 ? { x, y, w, h } : null; };
const sameBox = (a, b, tolerance = 1) => !!a && !!b && ['x', 'y', 'w', 'h'].every((k) => near(a[k], b[k], tolerance));

async function look(app) {
  const picture = new Picture(await app.capture());
  picture.scale = picture.width / (await app.eval('innerWidth'));
  return picture;
}
/** Every painted pixel of a CSS-pixel box. */
function* pixels(p, r) {
  const x1 = Math.min(p.width, Math.floor((r.x + r.w) * p.scale)), y1 = Math.min(p.height, Math.floor((r.y + r.h) * p.scale));
  for (let y = Math.max(0, Math.ceil(r.y * p.scale)); y < y1; y += 1) for (let x = Math.max(0, Math.ceil(r.x * p.scale)); x < x1; x += 1) yield { x, y, c: p.at(x, y) };
}
/** The colour most of a box is painted in. */
function ground(p, r) {
  const seen = new Map();
  let best = null;
  for (const { c } of pixels(p, r)) { const key = (c[0] << 16) | (c[1] << 8) | c[2], n = (seen.get(key)?.n ?? 0) + 1, entry = { n, c }; seen.set(key, entry); if (!best || n > best.n) best = entry; }
  if (!best) throw new Error('nothing painted in ' + JSON.stringify(r));
  return best.c;
}
/** Highest contrast of anything drawn in a box against its ground. */
function inkContrast(p, r) { const g = ground(p, r); let best = 1; for (const { c } of pixels(p, r)) best = Math.max(best, ratio(c, g)); return { ground: toHex(g), ratio: round(best) }; }
function changed(a, b, r, threshold = 2) { const out = []; const other = pixels(b, r); let n = 0; for (const one of pixels(a, r)) { const two = other.next().value; n += 1; if (apart(one.c, two.c) > threshold) out.push(two); } return { out, share: n ? out.length / n : 0 }; }

/* ——— what a user does ——— */

const VIEW = { width: 1400, height: 860, density: 1 };
async function view(app, change = {}) { await app.view({ ...VIEW, ...change }); await sleep(500); }
const viewport = async (app) => app.eval('({ w: innerWidth, h: innerHeight })');
/** The canvas strip in the bottom right corner: nothing to hover there. */
async function away(app) { const v = await viewport(app); await app.move({ x: v.w - 2, y: v.h - 2 }); await sleep(200); }

async function openSettings(app) { await app.click({ css: '.sidebar-settings-btn' }); await until(() => app.call('has', '.settings-dialog'), 'the settings'); await sleep(350); }
async function closeSettings(app) { await app.click({ css: '.settings-done' }); await until(async () => !(await app.call('has', '.settings-dialog')), 'the settings to close'); await sleep(250); }
async function theme(app, mode) { await openSettings(app); await app.click({ css: '.settings-segmented-btn', text: mode.button ?? mode }); await closeSettings(app); }
const pick = (app, preset) => app.click({ css: '.settings-preset-btn', text: preset, part: true });
/** Replace what a field holds. */
async function field(app, css, text) {
  await app.click({ css });
  await app.eval('document.querySelector(' + JSON.stringify(css) + ').select()');
  if (text) await app.insert(text); else await app.key('Backspace', { vk: 8 });
}
async function size(app, n) { await field(app, '#setting-font-size', String(n)); await app.enter(); await sleep(150); }

const firstPane = (app) => until(async () => (await app.panes()).length > 0, 'the first pane', 8000);
async function show(app, uid) { if (!(await app.paneUids()).includes(uid)) await app.openTab(uid); await until(async () => (await ask(app, 'screen', uid))?.some((l) => l.trim()), 'the terminal of ' + uid, 8000); }
async function splitWith(app, uid) {
  await app.reveal(uid);
  const row = (await app.rows()).find((r) => r.key === uid), pane = (await app.panes()).at(-1);
  await app.grab({ row: uid }, [{ x: row.rect.x + row.rect.w + 40, y: row.rect.y + row.rect.h / 2 }, { x: pane.rect.x + pane.rect.w * 0.9, y: pane.rect.y + pane.rect.h / 2 }]);
  await app.release();
  await until(async () => (await app.paneUids()).includes(uid), uid + ' to get a pane');
}
async function newAgent(app, space) { await app.rightClick({ space }); await app.choose('新建 Agent'); await until(() => app.call('has', '#new-agent-name'), 'the new agent dialog'); await sleep(350); }
async function askClose(app, uid) { await app.rightClick({ row: uid }); await app.choose('关闭 agent-cli'); await until(async () => (await app.call('dialog')).includes('关闭 Agent'), 'the close confirmation'); await sleep(350); }
async function openDevices(app) { await app.click({ css: '.sidebar-devices' }); await until(() => app.call('has', '.dp'), 'the device card'); await sleep(350); }
async function closeDevices(app) { await app.press({ x: 900, y: 300 }); await until(async () => !(await app.call('has', '.dp')), 'the device card to close'); }
const cancel = async (app) => { await app.click({ css: '.chr-dialog button', text: '取消' }); await sleep(250); };

/** The fonts Windows really drew an element with. Family name to number of glyphs, most used first. */
async function drawnWith(app, expression) {
  await app.cdp.send('DOM.enable'); await app.cdp.send('CSS.enable'); await app.cdp.send('DOM.getDocument', { depth: 0 });
  const { result } = await app.cdp.send('Runtime.evaluate', { expression });
  if (!result.objectId) return [];
  const { nodeId } = await app.cdp.send('DOM.requestNode', { objectId: result.objectId });
  const { fonts } = await app.cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  return fonts.sort((a, b) => b.glyphCount - a.glyphCount).map((f) => ({ family: f.familyName, face: f.postScriptName, glyphs: f.glyphCount }));
}

const both = [DARK, LIGHT];
const listed = (bad, message, measured) => { if (bad.length) throw Object.assign(new Error(message + ': ' + bad.slice(0, 6).map((b) => (typeof b === 'string' ? b : JSON.stringify(b))).join('; ') + (bad.length > 6 ? ' and ' + (bad.length - 6) + ' more' : '')), { measured }); return measured; };

/* ——— a sheet of text whose place on screen can be measured ——— */

const RED = [200, 0, 0], BLUE = [0, 0, 200], GREEN = [0, 150, 0];
const paint = (c, n) => '\x1b[48;2;' + c.join(';') + 'm' + ' '.repeat(n) + '\x1b[0m';
const PUNCTUATION = '（，。）「」', HEADING = '汉字标题国家';
/** Column 0-1 marks the row, column 3 is an H, the sample starts at column 5. */
function sheet(rows) {
  const samples = { 0: paint(GREEN, 10), 2: PUNCTUATION, 4: HEADING, 6: '\x1b[1m' + HEADING + '\x1b[0m', 8: 'gjpqy[]|', 16: 'iiiiWWWW' };
  for (let r = 10; r < 15; r += 1) samples[r] = '│ █';
  return '\x1b[?25l' + Array.from({ length: rows }, (_, r) => paint(r % 2 ? BLUE : RED, 2) + ' H ' + (samples[r] ?? '')).join('\r\n');
}

async function measureSheet(app, uid) {
  const p = await look(app), pane = await ask(app, 'box', { pane: uid });
  const left = Math.ceil(pane.x * p.scale), right = Math.floor((pane.x + 60) * p.scale), top = Math.ceil(pane.y * p.scale), bottom = Math.floor((pane.y + pane.h) * p.scale);
  let origin = null;
  for (let y = top; y < bottom && !origin; y += 1) for (let x = left; x < right; x += 1) if (apart(p.at(x, y), RED) <= 12) { origin = { x, y }; break; }
  if (!origin) throw new Error('the sample text is not on screen');
  const kind = (x, y) => (apart(p.at(x, y), RED) <= 12 ? 'r' : apart(p.at(x, y), BLUE) <= 12 ? 'b' : '');
  const runs = [];
  for (let y = origin.y; y < bottom; y += 1) { const k = kind(origin.x + 2, y); if (runs.at(-1)?.k === k) runs.at(-1).n += 1; else runs.push({ k, y, n: 1 }); }
  const rows = runs.filter((r) => r.k);
  const green = [];
  for (let x = origin.x; x < origin.x + 400 * p.scale; x += 1) if (apart(p.at(x, origin.y + 3), GREEN) <= 12) green.push(x);
  const cell = green.length / 10, start = green[0] - 5 * cell;
  const paper = p.at(Math.round(start + 2.5 * cell), rows[1].y + 2);
  // Full ink is the solid block, not a letter: thin fonts never reach the text colour.
  let strongest = 1;
  for (let x = Math.round(start + 7 * cell); x < start + 8 * cell; x += 1) for (let y = rows[11].y; y < rows[11].y + rows[11].n; y += 1) strongest = Math.max(strongest, apart(p.at(x, y), paper));
  const ink = (x, y) => Math.min(1, apart(p.at(x, y), paper) / strongest);
  /** Ink of some cells, looking half a row above and below as well, or `beyond` pixels. */
  const mark = (row, col, cells, beyond) => {
    const x0 = Math.round(start + col * cell), x1 = Math.round(start + (col + cells) * cell), y0 = rows[row].y, y1 = y0 + rows[row].n, more = beyond ?? Math.floor(rows[row].n / 2);
    let sum = 0, sx = 0, up = Infinity, down = -Infinity, l = Infinity, r = -Infinity;
    for (let y = y0 - more; y < y1 + more; y += 1) for (let x = x0; x < x1; x += 1) { const v = ink(x, y); if (v < 0.35) continue; sum += v; sx += v * (x + 0.5); up = Math.min(up, y); down = Math.max(down, y); l = Math.min(l, x); r = Math.max(r, x); }
    return { sum, centre: (sx / sum - x0) / (x1 - x0), above: y0 - up, below: down + 1 - y1, w: r - l + 1, h: down - up + 1, gap: y1 - down - 1 };
  };
  const whole = (col) => { const x0 = Math.round(start + col * cell), x1 = Math.round(start + (col + 1) * cell); let missing = 0; for (let y = rows[10].y; y < rows[14].y + rows[14].n; y += 1) { let hit = false; for (let x = x0; x < x1; x += 1) hit ||= ink(x, y) > 0.3; if (!hit) missing += 1; } return missing; };
  return {
    heights: rows.map((r) => r.n), starts: rows.map((r) => r.y - rows[0].y), cell: round(cell),
    base: rows.slice(1, 10).map((_, i) => mark(i + 1, 3, 1, 0).gap),
    marks: [...PUNCTUATION].map((ch, i) => ({ ch, ...mark(2, 5 + 2 * i, 2) })),
    plain: mark(4, 5, 2 * HEADING.length), bold: mark(6, 5, 2 * HEADING.length), tails: mark(8, 5, 8), gaps: { line: whole(5), block: whole(7) },
  };
}

/* ——— history ——— */

const openHistory = async (app, uid) => { await sleep(450); await app.wheel(await app.point({ pane: uid }), -120); await until(() => app.call('has', '.terminalpane-history'), 'the history panel after scrolling up in the terminal', 5000); await sleep(400); };
const older = async (app, title) => { await app.click({ css: '.terminalpane-history button', text: '更早' }); await until(async () => (await ask(app, 'read', '.terminalpane-history'))?.includes(title), 'the page ' + title); await sleep(200); };
const closeHistory = async (app) => { await app.click(await app.call('has', '.terminalpane-history [aria-label="关闭历史面板"]') ? { css: '.terminalpane-history [aria-label="关闭历史面板"]' } : { css: '.terminalpane-history button', text: '关闭' }); await until(async () => !(await app.call('has', '.terminalpane-history')), 'the history panel to close'); await sleep(400); };
const PAGES = [{ from: -80, count: 3 }, { from: -1000, count: 100 }, { from: -50000, count: 200 }];
const titleOf = ({ from, count }) => '历史 ' + from + '..' + (from + count - 1) + '（' + count + ' 行）';
const pageText = ({ from, count }) => Array.from({ length: count }, (_, i) => (i === 1 ? 'H'.repeat(110) : i % 3 === 2 ? 'H \x1b[1m汉字标题\x1b[0m，' + (from + i) : 'H 第 ' + (from + i) + ' 行')).join('\n');
/** Answers with the agreed pages in turn, then with what was asked for. */
function serveHistory(host) { let n = 0; host.onHistory = (p) => { const page = PAGES[n] ?? { from: p.from_line, count: p.count }; n += 1; return { ...page, text: pageText(page) }; }; }
const collapsed = (app) => app.call('stored', 'corral.collapsed');

/* ——— controls ——— */

/** Ground colour at rest, under the pointer, held down, and after sliding off while held. */
async function states(app, what, { slides = true, drags = false } = {}) {
  const sample = async () => { const box = await ask(app, 'box', what); if (!box) return null; const at = await look(app); return { c: ground(at, inset(box, Math.min(2, box.w / 6))), box, ink: await ask(app, 'ink', what), at }; };
  await away(app);
  const rest = await sample();
  if (!rest) throw new Error('not on screen: ' + JSON.stringify(what));
  const p = await app.point(what);
  await app.move(p); await sleep(230);
  const hover = await sample();
  // Held for 180 ms, a tab becomes a drag and fades: too soon for a screenshot. Its colour is read frame by
  // frame until then and laid over the painted resting colour, which must also give the painted hover colour.
  const laid = (fill) => rest.c.map((v, i) => fill[i] * fill[3] + v * (1 - fill[3]));
  if (drags) {
    const fill = await ask(app, 'fill', what);
    if (apart(laid(fill), hover.c) > 2) throw new Error('its colour cannot be worked out: hover is painted ' + toHex(hover.c) + ', worked out ' + toHex(laid(fill)));
    await ask(app, 'recordPress', what);
  }
  await app.mouse('mousePressed', p, 'left', 1); await sleep(230);
  let press;
  if (drags) {
    const last = await app.eval('window.__s2.pressed()');
    if (!last) throw new Error('the press was not seen');
    press = { c: laid(last.fill), box: last.box, ink: last.ink };
  } else press = await sample();
  let off = null;
  if (slides) { const v = await viewport(app); await app.glide({ x: v.w - 2, y: v.h - 2 }); await sleep(230); off = await sample(); }
  await app.release();
  const [toHover, toPress, between] = [apart(rest.c, hover.c), press ? apart(rest.c, press.c) : 0, press ? apart(hover.c, press.c) : 0];
  const bad = [];
  if (toHover < 2) bad.push('hover looks like rest');
  if (toPress < 2) bad.push('press looks like rest');
  if (between < 2) bad.push('press looks like hover');
  if (toPress <= toHover) bad.push('press is not stronger than hover');
  if (press && !sameBox(rest.box, press.box, 0.6)) bad.push('it moves or shrinks when pressed');
  if (slides && (!off || apart(off.c, rest.c) > 1)) bad.push('sliding off does not return to rest');
  const weak = [rest, hover, press].filter((s) => s?.ink && ratio(s.ink, s.c) < 4.5).map((s) => round(ratio(s.ink, s.c)));
  if (weak.length) bad.push('text contrast ' + weak.join('/'));
  return { rest: toHex(rest.c), hover: toHex(hover.c), press: press && toHex(press.c), bad };
}

/** Points where the pointer is not what the contract says. */
async function wrongPointers(app, region, wanted, { moving = false } = {}) {
  const points = [];
  for (let y = region.y + 5; y < region.y + region.h - 2; y += 16) for (let x = region.x + 5; x < region.x + region.w - 2; x += 16) points.push([Math.round(x), Math.round(y)]);
  const read = [];
  // Moving: really go to every point, for a layer that follows the pointer instead of catching it.
  if (moving) for (const [x, y] of points) { await app.move({ x, y }); read.push(...await ask(app, 'pointer', [[x, y]])); }
  else read.push(...await ask(app, 'pointer', points));
  const bad = read.filter((p) => p.cursor !== wanted(p));
  const kinds = new Map();
  for (const b of bad) { const key = b.cursor + ' on ' + b.on; kinds.set(key, [...(kinds.get(key) ?? []), [b.x, b.y]]); }
  return [...kinds].map(([what, at]) => ({ what, points: at.length, first: at[0] }));
}
const arrows = (p) => (p.field ? 'text' : p.link ? 'pointer' : 'default');

/* ——— cases ——— */

const cases = {
  surfaces: { hosts: () => [hostA(), hostB()], async run({ app, step, shot, hosts: [a, b] }) {
    const zeta = a.uid(a.named('zeta-1'));
    const flood = async (white) => { const c = white ? '255;255;255' : '0;0;0'; for (const h of [a, b]) for (const s of h.sessions) h.output(s.ref, '\x1b[48;2;' + c + 'm\x1b[2J\x1b[H\x1b[0m'); await sleep(160); };
    /** Swap what is behind a card and see whether the card changes. */
    const solid = async (css, colour, head) => {
      const card = await ask(app, 'box', css), pane = (await app.panes())[0].rect;
      const part = card && overlap(inset(card, 6), pane);
      if (!part) throw new Error('the card does not lie over the terminal: ' + JSON.stringify({ card, pane }));
      const before = await look(app);
      await flood(true);
      const after = await look(app);
      await flood(false);
      const got = { painted: toHex(ground(before, head ? inset(await ask(app, 'box', head), 4) : inset(card, 6))), wanted: colour, seesThrough: round(changed(before, after, part).share, 1000) };
      return { ok: got.seesThrough <= 0.005 && apart(hex(got.painted), hex(colour)) <= 1, got };
    };
    for (const mode of both) {
      const cards = [
        ['settings', async () => openSettings(app), '.settings-dialog', mode.dialog, async () => closeSettings(app), '.settings-header'],
        ['new agent', async () => newAgent(app, a.space(ZETA)), '.chr-dialog', mode.dialog, async () => cancel(app)],
        ['close confirmation', async () => askClose(app, a.uid(a.named('zeta-2'))), '.chr-dialog', mode.dialog, async () => cancel(app)],
        ['add device', async () => { await openDevices(app); await app.click({ css: '.dp-add', text: 'Add', part: true }); await sleep(350); }, '.chr-dialog', mode.dialog, async () => cancel(app)],
        ['pairing', async () => { await openDevices(app); await app.click({ css: '.dp-pair' }); await sleep(350); }, '.chr-dialog', mode.dialog, async () => { await app.click({ css: '.pair-close' }); await sleep(250); }],
        ['device list', async () => openDevices(app), '.dp', mode.popover, async () => closeDevices(app)],
        ['tab menu', async () => { await app.rightClick({ css: '.tb-tab.is-active' }); await sleep(300); }, '.cm', mode.popover, async () => app.dismissMenu()],
      ];
      await step(mode.name + ': set up over a terminal full of colour', async () => { await firstPane(app); if (!(await app.paneUids()).includes(zeta)) await app.openTab(zeta); await theme(app, mode); await flood(false); });
      for (const [name, open, css, colour, close, head] of cards) {
        await step(mode.name + ': nothing shows through the ' + name + ', and it has its own colour', async () => {
          await open();
          await shot('surfaces-' + mode.name + '-' + name.replace(' ', '-'));
          try { const r = await solid(css, colour, head); return expect(r.ok, 'not a solid card', r.got); } finally { await close(); }
        });
      }
      await step(mode.name + ': nothing shows through the message at the bottom, and its text has the text colour', async () => {
        a.onClose = (p) => a.broadcast('close_session_result', { req_id: p.req_id, ok: false, reason: 'unsupported_type' });
        await askClose(app, a.uid(a.named('zeta-2')));
        await app.click({ css: '.chr-dialog button', text: '关闭 Agent' });
        await until(() => app.call('has', '.toast'), 'the message');
        await sleep(300);
        const ink = await ask(app, 'ink', '.toast');
        const r = await solid('.toast', mode.dialog);
        await shot('surfaces-' + mode.name + '-message');
        await sleep(2600);
        return expect(r.ok && apart(ink, hex(mode.text)) <= 1, 'not a solid message in text colour', { ...r.got, text: toHex(ink), wantedText: mode.text });
      });
    }
    const typed = 'No Such Font, monospace';
    await step('the system turns light while the settings are open: everything changes at once, input and focus stay', async () => {
      await app.system({ scheme: 'dark' });
      await theme(app, '跟随系统');
      await openSettings(app);
      await field(app, '#setting-font-family', typed);
      const read = async () => { const p = await look(app); return { panel: toHex(ground(p, inset(await ask(app, 'box', '.settings-header'), 4))), title: toHex(await ask(app, 'ink', '.settings-header h2')), typed: await ask(app, 'value', '#setting-font-family'), focus: (await ask(app, 'focus')).id, scroll: await app.eval("document.querySelector('.settings-body').scrollTop") }; };
      const dark = await read();
      await app.system({ scheme: 'light' });
      await sleep(400);
      const now = await read();
      await shot('surfaces-switched-light');
      await field(app, '#setting-font-family', '');
      await closeSettings(app);
      const ok = dark.panel === DARK.dialog && dark.title === DARK.text && now.panel === LIGHT.dialog && now.title === LIGHT.text && now.typed === typed && now.focus === 'setting-font-family' && now.scroll === dark.scroll;
      return expect(ok, 'the open panel did not change as one', { dark, light: now });
    });
    await step('a chosen theme does not follow the system, in the terminal either', async () => {
      a.screen = () => 'plain\r\n';
      await theme(app, LIGHT);
      await app.system({ scheme: 'dark' });
      await sleep(400);
      a.repaint(a.named('zeta-1').ref);
      await sleep(300);
      const got = toHex(ground(await look(app), inset((await app.panes())[0].rect, 12)));
      return expect(apart(hex(got), hex(LIGHT.terminal)) <= 1, 'the terminal followed the system', { terminal: got, wanted: LIGHT.terminal });
    });
  } },

  contrast: { hosts: () => [hostA(['codex', 'claude-code', 'copilot', 'grok', 'cursor', 'pi', 'antigravity', 'aider'].map((provider, i) => session(i + 1, 'tool-' + provider, ALPHA, { provider })))], async run({ app, step, shot, hosts: [a] }) {
    await view(app, { density: 2 });
    /** The provider mark, not the state lamp or the pin. */
    const mark = async (what) => ask(app, 'box', what.row ? { within: what, css: '.agents-row-main > [role=img]:not(.agents-dot), .agents-row-main > img' } : { within: what, css: '.tb-tab-icon' });
    const kinds = {
      sidebar: ['.agents-row-title', '.spaces-row-name', '.sidebar-group-label', '.spaces-row-count', '.sidebar-devices-label', '.tb-tab-name'],
      settings: ['.settings-header h2', '.settings-header p', '.settings-section-title', '.settings-label', '.settings-hint', '.settings-custom-label', '.settings-preset-btn', '.settings-segmented-btn', '.settings-unit', '.settings-save-note', '.settings-done'],
      devices: ['.dp-title', '.dp-name', '.dp-sub', '.dp-add'], menu: ['.cm-item'], dialog: ['.chr-dialog-title', '.chr-dialog-sub', '.chr-label', '.nad-sec', '.nad-tile-name', '.nad-bypass-title', '.nad-bypass-desc'],
    };
    for (const mode of both) {
      await step(mode.name + ': every kind of text reads at 4.5 or better, placeholders at 3', async () => {
        if (mode === both[0]) await firstPane(app); else if (!(await app.panes()).length) { await app.openTab(a.uid(a.sessions[0])); await firstPane(app); }
        await theme(app, mode);
        const got = {};
        got.sidebar = await ask(app, 'textContrast', kinds.sidebar);
        await openSettings(app);
        got.settings = await ask(app, 'textContrast', kinds.settings);
        await closeSettings(app);
        await openDevices(app); got.devices = await ask(app, 'textContrast', kinds.devices); await closeDevices(app);
        await app.rightClick({ css: '.tb-tab.is-active' }); got.menu = await ask(app, 'textContrast', kinds.menu); await app.dismissMenu();
        await newAgent(app, a.space(ALPHA)); got.dialog = await ask(app, 'textContrast', kinds.dialog); got.placeholder = await ask(app, 'placeholder', '#new-agent-name'); await cancel(app);
        const bad = Object.values(got).flat().filter((k) => k?.css && k.ratio !== null && k.ratio < 4.5);
        if (got.placeholder !== null && got.placeholder < 3) bad.push({ css: 'placeholder', ratio: got.placeholder });
        return listed(bad, 'too faint', got);
      });
      await step(mode.name + ': plus, the cross of the selected tab, sidebar icons and idle dots are painted at 3 or better', async () => {
        await away(app);
        const p = await look(app), got = {};
        for (const [name, what] of Object.entries({ plus: '.tb-tab-add', cross: '.tb-tab.is-active .tb-tab-close', settings: '.sidebar-settings-btn svg', devices: '.sidebar-devices svg', collapse: '.tb-sidebar-toggle', 'view options': '.tb-view-options', 'idle dot': '.agents-row:not(.is-active) .agents-dot', 'idle dot, selected row': '.agents-row.is-active .agents-dot', 'tab lamp': '.tb-tab.is-active .tb-tab-lamp' })) {
          const box = await ask(app, 'box', what);
          got[name] = box ? inkContrast(p, inset(box, -2)) : null;
        }
        await shot('contrast-' + mode.name);
        return listed(Object.entries(got).filter(([, v]) => !v || v.ratio < 3).map(([k, v]) => k + ' ' + (v?.ratio ?? 'missing')), 'too faint', got);
      });
      await step(mode.name + ': idle tool marks in the list and in tabs are painted at 3 or better, at rest, hovered, pressed and selected', async () => {
        const got = {}, bad = [];
        for (const s of a.sessions) {
          const uid = a.uid(s), tool = s.provider, note = async (key, what) => { const box = await mark(what); const v = box ? inkContrast(await look(app), inset(box, -1)) : null; got[tool] = { ...got[tool], [key]: v?.ratio ?? null }; if (!v || v.ratio < 3) bad.push(tool + ' ' + key + ' ' + (v?.ratio ?? 'missing')); };
          await app.reveal(uid); await away(app);
          await note('row', { row: uid });
          const at = await app.point({ row: uid });
          await app.move(at); await sleep(230); await note('row hover', { row: uid });
          await app.mouse('mousePressed', at, 'left', 1); await sleep(230); await note('row press', { row: uid });
          await app.release(); await sleep(400); await away(app);
          await note('row selected', { row: uid });
          await app.doubleClick({ row: uid }); await away(app);
          const tab = (await app.tabs()).find((t) => t.active);
          await note('tab selected', { tab: tab.id });
          await app.newTab(); await away(app);
          await note('tab', { tab: tab.id });
          await app.click({ css: '.tb-tab.is-active .tb-tab-close' });
          await app.click({ tab: tab.id }); await app.click({ css: '.tb-tab.is-active .tb-tab-close' });
        }
        await shot('contrast-marks-' + mode.name);
        return listed(bad, 'too faint', got);
      });
      await step(mode.name + ': the idle Claude mark is a plain ' + mode.claude + ', not a faded brand colour', async () => {
        await away(app);
        const uid = a.uid(a.named('tool-claude-code'));
        await app.reveal(uid);
        const p = await look(app), box = await mark({ row: uid }), back = ground(p, inset(box, -2));
        const strong = [...pixels(p, box)].map(({ c }) => ({ c, k: ratio(c, back) })).sort((x, y) => y.k - x.k).slice(0, 40);
        const middle = strong[20]?.c ?? back;
        return expect(apart(middle, hex(mode.claude)) <= 10, 'wrong colour', { painted: toHex(middle), wanted: mode.claude, brand: CLAUDE_BRAND });
      });
      await step(mode.name + ': a focused field and a button reached by Tab have a ring at 3 or better in ' + mode.focus, async () => {
        await openSettings(app);
        const ring = async (css, focus) => {
          const box = await ask(app, 'box', css), wide = inset(box, -6);
          const before = await look(app);
          await focus();
          await sleep(250);
          const after = await look(app), back = ground(before, { x: box.x, y: box.y - 6, w: box.w, h: 4 });
          const drawn = changed(before, after, wide, 6).out.filter(({ x, y }) => { const [cx, cy] = [x / after.scale, y / after.scale]; return cx < box.x + 2 || cx > box.x + box.w - 2 || cy < box.y + 2 || cy > box.y + box.h - 2; });
          return { ratio: round(Math.max(1, ...drawn.map(({ c }) => ratio(c, back)))), inFocusColour: drawn.filter(({ c }) => apart(c, hex(mode.focus)) <= 6).length };
        };
        const got = { field: await ring('#setting-font-family', () => app.click({ css: '#setting-font-family' })) };
        await shot('contrast-focus-' + mode.name);
        got.button = await ring('.settings-step', async () => { await app.click({ css: '#setting-font-family' }); await app.key('Tab', { vk: 9 }); await app.key('Tab', { vk: 9 }); });
        got.reached = await ask(app, 'focus');
        await closeSettings(app);
        return listed(['field', 'button'].filter((k) => got[k].ratio < 3 || got[k].inFocusColour < 20), 'weak or wrong ring', got);
      });
    }
  } },

  settings: { hosts: () => [hostA()], async run({ app, step, shot }) {
    const layout = () => app.eval("(() => { const q = (c) => document.querySelector(c), r = (e) => { const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; }, body = q('.settings-body'), cards = [...document.querySelectorAll('.settings-card')]; return { panel: r(q('.settings-dialog')), header: r(q('.settings-header')), body: r(body), footer: r(q('.settings-footer')), done: r(q('.settings-done')), cards: cards.map(r), content: body.scrollHeight, shown: body.clientHeight, top: body.scrollTop, limit: innerHeight - 32, screen: innerHeight }; })()");
    const natural = (g) => g.header.h + g.content + g.footer.h;
    await step('the first pane opens', () => firstPane(app));
    for (const height of [860, 1000]) {
      await step('1400×' + height + ': all three groups are fully visible without scrolling, and the panel is as tall as its content', async () => {
        await view(app, { height });
        await openSettings(app);
        const g = await layout();
        await shot('settings-' + height);
        await closeSettings(app);
        const last = g.cards.at(-1);
        return expect(g.cards.length === 3 && g.content <= g.shown && last.y + last.h <= g.body.y + g.body.h + 0.5 && near(g.panel.h, Math.min(natural(g), g.limit), 2), 'the panel cuts its content', g);
      });
    }
    await step('1100×700: title and footer stay whole, the middle scrolls to its end, and the title gets a line only after scrolling', async () => {
      await view(app, { width: 1100, height: 700 });
      await openSettings(app);
      const g = await layout();
      const edge = async () => { const p = await look(app), h = g.header, y0 = Math.floor((h.y + h.h - 2) * p.scale), out = []; for (let y = y0; y < y0 + 4 * p.scale; y += 1) out.push(toHex(p.at(Math.round((h.x + h.w - 12) * p.scale), y))); return out; };
      const top = await edge();
      await app.wheel({ x: g.body.x + g.body.w / 2, y: g.body.y + g.body.h / 2 }, 2000);
      await sleep(400);
      const end = await layout(), scrolled = await edge();
      await shot('settings-700');
      await closeSettings(app);
      await view(app);
      const last = end.cards.at(-1), scrolls = g.content > g.shown;
      expect(near(g.panel.h, Math.min(natural(g), 668), 2) && g.panel.y >= 0 && g.panel.y + g.panel.h <= 700 && g.footer.y + g.footer.h <= g.panel.y + g.panel.h + 1, 'the panel does not fit', g);
      expect(last.y + last.h <= end.body.y + end.body.h + 0.5, 'the last group cannot be reached', end);
      return expect(!scrolls || (new Set(top).size === 1 && new Set(scrolled).size > 1), 'the line under the title is wrong', { atTop: top, scrolled });
    });
    await step('the footer is 56 high with 完成 centred, 24 from the right and at least 11 from the edge', async () => {
      await openSettings(app);
      const g = await layout();
      await closeSettings(app);
      const got = { footer: g.footer.h, off: round(g.done.y + g.done.h / 2 - (g.footer.y + g.footer.h / 2)), right: g.footer.x + g.footer.w - g.done.x - g.done.w, below: g.panel.y + g.panel.h - g.done.y - g.done.h };
      return expect(near(got.footer, 56, 0.6) && near(got.off, 0) && near(got.right, 24) && got.below >= 11, 'wrong footer', got);
    });
    await step('the note under 目录跟踪 says what the switch does now', async () => {
      await openSettings(app);
      const got = { note: await ask(app, 'read', '#settings-tracking-description') ?? await ask(app, 'read', '.settings-tracking-card p'), linked: await app.eval("document.getElementById(document.querySelector('.chr-setting-dir-tracking').getAttribute('aria-describedby'))?.textContent.trim() ?? null") };
      await closeSettings(app);
      return expect(got.note === TRACKING_HINT && got.linked === TRACKING_HINT, 'stale note', got);
    });
    await step('an unfinished size is left alone, too large a size becomes 24, and both survive reopening', async () => {
      await openSettings(app);
      await field(app, '#setting-font-size', '1');
      const half = { box: await ask(app, 'value', '#setting-font-size'), slider: await ask(app, 'value', '.settings-size-slider') };
      await app.insert('8'); await sleep(150);
      const full = { box: await ask(app, 'value', '#setting-font-size'), slider: await ask(app, 'value', '.settings-size-slider') };
      await size(app, 99);
      const most = { box: await ask(app, 'value', '#setting-font-size'), plusOff: await app.call('has', '[aria-label="增大字号"]:disabled') };
      await closeSettings(app); await openSettings(app);
      const again = await ask(app, 'value', '#setting-font-size');
      await size(app, 13); await closeSettings(app);
      return expect(half.box === '1' && half.slider === '13' && full.box === '18' && full.slider === '18' && most.box === '24' && most.plusOff && again === '24', 'wrong values', { half, full, most, again });
    });
  } },

  saving: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const NOTE = '.settings-footer [role=status], .settings-footer [aria-live], .settings-save-note';
    const note = async () => ({ text: (await ask(app, 'read', NOTE))?.replace(/\s+/g, ' ') ?? null, mark: await app.eval("!!document.querySelector('.settings-footer svg')"), spoken: await app.call('has', '.settings-footer [role=status], .settings-footer [aria-live=polite]'), ...await ask(app, 'fits', NOTE) });
    const controls = async () => ({ box: await ask(app, 'value', '#setting-font-size'), slider: await ask(app, 'value', '.settings-size-slider'), preview: (await ask(app, 'style', '.settings-preview-sample', 'fontSize'))?.fontSize });
    const plus = () => app.click({ css: '[aria-label="增大字号"]' });
    const lastToast = async (from) => until(async () => (await app.toasts()).slice(from).at(-1)?.text, 'a message at the bottom').catch(() => null);
    const count = async () => (await app.toasts()).length;
    await step('before any change the footer promises, without a tick', async () => {
      await firstPane(app);
      await openSettings(app);
      const got = await note();
      return expect(got.text === '修改即时保存' && !got.mark && got.spoken, 'wrong note', got);
    });
    await step('after a change it says 已保存 with a tick, and two seconds later promises again', async () => {
      await plus(); await sleep(150);
      const now = await note();
      await sleep(2400);
      const later = await note();
      await app.click({ css: '[aria-label="减小字号"]' });
      await sleep(2400);
      return expect(now.text === '已保存' && now.mark && later.text === '修改即时保存' && !later.mark, 'wrong note', { now, later });
    });
    await step('the storage is really full: the footer and the message give the reason, and the font stays', async () => {
      const [before, from, mark] = [await app.call('stored', 'terminal.fontFamily'), await count(), a.mark()];
      const filled = await ask(app, 'fill');
      try {
        await pick(app, 'JetBrains Mono');
        const message = await lastToast(from), got = await note();
        await shot('saving-full');
        const shown = await app.eval("document.querySelector('.settings-preset-btn[aria-pressed=true]')?.textContent.trim() ?? null");
        return expect(/^未能保存/.test(got.text) && got.text.includes('存储空间已满') && message === '偏好设置保存失败：存储空间已满' && !/JetBrains/.test(shown) && a.since(mark, 'resize', 'subscribe').length === 0, 'a full storage was not reported', { filled, footer: got, message, chosen: shown, stored: before });
      } finally { await ask(app, 'drain'); }
    });
    await step('a refused size change: 未能保存 with the reason on one line, still there after 3 seconds, controls and terminal at the old size', async () => {
      await size(app, 13); await sleep(2200);
      const [from, mark, grid] = [await count(), a.mark(), await ask(app, 'grid', a.uid(a.named('zeta-1')))];
      const button = await ask(app, 'box', '.settings-done'), footer = await ask(app, 'box', '.settings-footer');
      await ask(app, 'refuse', 'QuotaExceededError');
      await plus();
      const message = await lastToast(from), now = { ...await note(), ...await controls() };
      const wide = await ask(app, 'fits', '.toast');
      await sleep(3000);
      const later = await note();
      await shot('saving-refused');
      await ask(app, 'allow');
      const got = { now, later, message, wide, sent: a.since(mark, 'resize', 'subscribe').length, sameGrid: sameBox(grid, await ask(app, 'grid', a.uid(a.named('zeta-1')))), buttonStayed: sameBox(button, await ask(app, 'box', '.settings-done')), footerStayed: sameBox(footer, await ask(app, 'box', '.settings-footer')), english: /quota|refused|exception|terminal\.font/i.test(await app.call('text')) };
      const ok = /^未能保存/.test(now.text) && now.text.includes('存储空间已满') && now.mark && now.full && now.lines === 1 && later.text === now.text && message === '偏好设置保存失败：存储空间已满' && wide?.full
        && now.box === '13' && now.slider === '13' && now.preview === '13px' && got.sent === 0 && got.sameGrid && got.buttonStayed && got.footerStayed && !got.english;
      return expect(ok, 'the failure was not reported as agreed', got);
    });
    await step('the next change that is stored says 已保存 and the reason is gone', async () => {
      await size(app, 13); await plus(); await sleep(150);
      const got = { ...await note(), ...await controls() };
      await size(app, 13); await closeSettings(app);
      return expect(got.text === '已保存' && got.box === '14', 'wrong note', got);
    });
    await step('collapsing the sidebar while storage is denied: it collapses, and the message says 没有写入权限', async () => {
      const from = await count();
      await ask(app, 'refuse', 'SecurityError');
      await app.click({ css: '.tb-sidebar-toggle' });
      const message = await lastToast(from);
      const width = (await ask(app, 'box', '.sidebar'))?.w ?? 0;
      await shot('saving-collapse');
      await ask(app, 'allow');
      await app.click({ css: '.tb-sidebar-toggle' }); await sleep(400);
      return expect(message === '偏好设置保存失败：没有写入权限' && width === 0, 'not reported', { message, sidebarWidth: width });
    });
  } },

  fonts: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const uid = a.uid(a.named('zeta-1'));
    a.screen = (s, rows) => sheet(rows);
    const SYMBOLS = /symbol|emoji|nerd|NFM/i;
    const latin = "[...document.querySelectorAll('.pane-host .xterm-rows span')].find((e) => /iiii/.test(e.textContent))";
    const chinese = "[...document.querySelectorAll('.pane-host .xterm-rows span')].find((e) => /[汉标]/.test(e.textContent))";
    const read = async () => ({ preview: (await drawnWith(app, "document.querySelector('.settings-preview-sample > span') ?? document.querySelector('.settings-preview-sample')"))[0]?.family ?? null, panel: await ask(app, 'read', '.settings-dialog'), stack: await app.call('stored', 'terminal.fontFamily') });
    const seen = {};
    await step('each preset can be chosen, and the preview and the terminal are drawn with the same font', async () => {
      await firstPane(app); await show(app, uid); a.repaint(a.named('zeta-1').ref); await sleep(400); await openSettings(app);
      for (const preset of PRESETS) {
        await pick(app, preset); await sleep(400);
        const r = await read();
        const button = await app.eval('(() => { const b = [...document.querySelectorAll(".settings-preset-btn")].find((e) => e.textContent.includes(' + JSON.stringify(preset) + ')); return { label: b.innerText.replace(/\\s+/g, " ").trim(), name: b.getAttribute("aria-label") ?? b.textContent, chosen: b.getAttribute("aria-pressed") === "true" }; })()');
        seen[preset] = { ...button, installed: r.preview?.toLowerCase() === preset.toLowerCase(), drawnWith: r.preview, terminal: (await drawnWith(app, latin))[0]?.family ?? null, says: r.panel.match(/[^\n]*正在使用[^\n]*/)?.[0].trim() ?? null, stack: r.stack };
      }
      await shot('fonts-presets');
      return listed(Object.entries(seen).filter(([k, v]) => !v.chosen || v.drawnWith !== v.terminal || !v.stack.replace(/["']/g, '').startsWith(k)).map(([k, v]) => k + ': preview ' + v.drawnWith + ', terminal ' + v.terminal), 'preview and terminal differ', seen);
    });
    await step('exactly the presets this computer lacks are marked 未安装, in words as well', async () => listed(
      Object.entries(seen).filter(([, v]) => v.label.includes('未安装') === v.installed || v.name.includes('未安装') === v.installed).map(([k, v]) => k + (v.installed ? ' is installed but marked' : ' is missing but not marked')), 'wrong marks', seen));
    await step('the panel names the font it really uses', async () => {
      const wanted = (k, v) => { const inStack = v.stack.split(',').map((f) => f.trim().replace(/["']/g, '').toLowerCase()).includes(v.drawnWith?.toLowerCase()); const used = inStack ? v.drawnWith : '系统等宽字体'; return v.installed ? '正在使用 ' + used : k + ' 未安装，正在使用 ' + used; };
      return listed(Object.entries(seen).filter(([k, v]) => v.says !== wanted(k, v)).map(([k, v]) => k + ': "' + v.says + '", wanted "' + wanted(k, v) + '"'), 'wrong sentence', seen);
    });
    await step('a stack with no installed font says 系统等宽字体 and still draws letters in a monospaced text font', async () => {
      await field(app, '#setting-font-family', 'No Such Font A, No Such Font B'); await sleep(500);
      const r = await read(), got = { says: r.panel.match(/[^\n]*正在使用[^\n]*/)?.[0].trim() ?? null, preview: r.preview, terminal: (await drawnWith(app, latin))[0]?.family ?? null, stored: r.stack };
      const even = await app.eval("(() => { const s = document.querySelector('.settings-preview-sample'), c = document.createElement('canvas').getContext('2d'); c.font = '40px ' + getComputedStyle(s).fontFamily; return [c.measureText('iiii').width, c.measureText('WWWW').width]; })()");
      await shot('fonts-none');
      return expect(got.says?.endsWith('正在使用 系统等宽字体') && got.preview === got.terminal && !SYMBOLS.test(got.terminal) && near(even[0], even[1], 0.5) && got.stored.startsWith('No Such Font A'), 'wrong fallback', { ...got, even });
    });
    await step('Chinese and its bold are drawn with Microsoft YaHei whatever the text font', async () => {
      const got = {};
      for (const preset of ['Consolas', 'Courier New', 'JetBrains Mono']) { await pick(app, preset); await sleep(400); got[preset] = { chinese: (await drawnWith(app, chinese))[0] ?? null }; }
      await closeSettings(app);
      const unread = Object.keys(got).filter((k) => !got[k].chinese?.family);
      if (unread.length) throw Object.assign(new Error('read no Chinese text in the terminal with ' + unread.join(', ')), { measured: got });
      const families = new Set(Object.values(got).map((v) => v.chinese.family));
      if (!existsSync('C:\\Windows\\Fonts\\msyh.ttc')) { receipt.unverified.push('Microsoft YaHei is not on this computer; Chinese was drawn with ' + [...families].join(', ')); return expect(families.size === 1, 'the Chinese font follows the text font', got); }
      return expect(families.size === 1 && /YaHei|雅黑/.test([...families][0]), 'another Chinese font', got);
    });
  } },

  rows: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const uid = a.uid(a.named('zeta-1'));
    a.screen = (s, rows) => sheet(rows);
    await firstPane(app); await show(app, uid); a.repaint(a.named('zeta-1').ref);
    for (const wish of densities) {
      const all = [];
      await view(app, { density: wish });
      const density = await app.eval('devicePixelRatio'), name = (wish ? '' : 'native ') + round(density * 100) + '%';
      await step(name + ': the sample text is measured in six fonts at 12 and in two at 10, 13, 16, 20 and 24', async () => {
        const bad = [];
        for (const [font, sizes] of PRESETS.map((f, i) => [f, i === 0 || i === 5 ? [12, 10, 13, 16, 20, 24] : [12]])) for (const px of sizes) {
          await openSettings(app); await pick(app, font); await size(app, px); await closeSettings(app); await away(app); await sleep(600);
          if (!wish && all.length && px !== 12) continue;
          try { all.push({ font, px, want: rowPixels(px, density), ...await measureSheet(app, uid) }); } catch (error) { bad.push(font + ' ' + px + ': ' + error.message); }
          if (px === 12) await shot('rows-' + name.replace(/[ %]/g, '') + '-' + font.replace(' ', ''));
        }
        return listed(bad, 'could not measure', all.map((m) => ({ font: m.font, px: m.px, want: m.want, got: [...new Set(m.heights)], cell: m.cell })));
      });
      if (!all.length) continue;
      const each = (test, say) => all.filter((m) => !test(m)).map((m) => m.font + ' ' + m.px + ': ' + say(m));
      await step(name + ': every row is 1.19 × size to the pixel, the same for every font, and the rows do not drift', async () => listed(
        each((m) => m.heights.length >= 20 && m.heights.every((h) => h === m.want) && m.starts.every((y, i) => near(y, i * m.want)), (m) => [...new Set(m.heights)].join('/') + ' px, wanted ' + m.want), 'wrong row height', all.map((m) => ({ font: m.font, px: m.px, want: m.want, got: [...new Set(m.heights)], drift: m.starts.at(-1) - (m.starts.length - 1) * m.want }))));
      await step(name + ': letters stand on the agreed line, whatever the font', async () => {
        const wanted = (m) => Math.round((m.want - 0.72 * m.px * density) / 2);
        return listed(each((m) => m.base.every((g) => near(g, wanted(m))), (m) => [...new Set(m.base)].join('/') + ' px above the row end, wanted ' + wanted(m)), 'wrong baseline', all.map((m) => ({ font: m.font, px: m.px, got: [...new Set(m.base)], want: wanted(m) })));
      });
      await step(name + ': full-width marks sit in the right half or the left half as in Chinese type, and Chinese stays inside its row', async () => {
        const side = { '（': 1, '，': 0, '。': 0, '）': 0, '「': 1, '」': 0 };
        const inside = (m) => [...m.marks, m.plain, m.bold].every((k) => k.above <= 0 && k.below <= 0) && m.tails.above <= 1 && m.tails.below <= 1;
        return listed([...each((m) => m.marks.every((k) => (side[k.ch] ? k.centre > 0.5 : k.centre < 0.5)), (m) => m.marks.map((k) => k.ch + round(k.centre)).join(' ')), ...each(inside, (m) => 'ink leaves the row by ' + Math.max(...[...m.marks, m.plain, m.bold, m.tails].flatMap((k) => [k.above, k.below])) + ' px')], 'misplaced', all.map((m) => ({ font: m.font, px: m.px, marks: m.marks.map((k) => [k.ch, round(k.centre), k.above, k.below]), tails: [m.tails.above, m.tails.below] })));
      });
      await step(name + ': Chinese has the same shape in all six fonts, and bold Chinese is clearly heavier', async () => {
        const twelve = all.filter((m) => m.px === 12), first = twelve[0];
        const shape = twelve.filter((m) => m.marks.some((k, i) => !near(k.w, first.marks[i].w, 1) || !near(k.h, first.marks[i].h, 1)) || !near(m.plain.sum / first.plain.sum, 1, 0.12)).map((m) => m.font + ' differs from ' + first.font);
        return listed([...shape, ...each((m) => m.bold.sum / m.plain.sum >= 1.12, (m) => 'bold is only ' + round(m.bold.sum / m.plain.sum) + ' times as heavy')], 'wrong Chinese type', all.map((m) => ({ font: m.font, px: m.px, plain: Math.round(m.plain.sum), bold: Math.round(m.bold.sum) })));
      });
      await step(name + ': box lines and blocks join from row to row', async () => listed(each((m) => m.gaps.line === 0 && m.gaps.block === 0, (m) => 'gap of ' + m.gaps.line + '/' + m.gaps.block + ' px'), 'broken lines', all.map((m) => ({ font: m.font, px: m.px, ...m.gaps }))));
    }
    await step('a session held at the phone size keeps 44×46 when the font changes', async () => {
      await view(app);
      a.broadcast('presence_update', { ref: a.named('zeta-1').ref, has_mobile: true });
      await until(async () => (await ask(app, 'grid', uid))?.cols === 46, 'the phone size');
      const mark = a.mark();
      await openSettings(app); await pick(app, 'Courier New'); await size(app, 16); await closeSettings(app); await sleep(600);
      const got = { grid: await ask(app, 'grid', uid), sent: a.since(mark, 'resize', 'subscribe').map((f) => f.payload.rows + 'x' + f.payload.cols) };
      return expect(got.grid.rows === 44 && got.grid.cols === 46 && got.sent.every((s) => s === '44x46'), 'the size changed', got);
    });
  } },

  history: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const [zeta, other] = [a.uid(a.named('zeta-1')), a.uid(a.named('alpha-1'))];
    const card = () => ask(app, 'box', '.terminalpane-history'), stage = async () => (await app.panes()).map((p) => p.rect);
    const buttons = async () => ({ older: await ask(app, 'box', { css: '.terminalpane-history button', text: '更早' }), close: await ask(app, 'box', { css: '.terminalpane-history button', text: '关闭' }) });
    a.screen = (s, rows) => sheet(rows);
    let sidebar, before;
    await step('beside an open sidebar the panel takes exactly the sidebar card, and no pane moves, shrinks or is told to resize', async () => {
      await firstPane(app); await show(app, zeta); await splitWith(app, other); a.repaint(a.named('zeta-1').ref); await sleep(500);
      serveHistory(a);
      sidebar = await ask(app, 'box', '.sidebar'); before = await app.panes();
      const [mark, grids] = [a.mark(), [await ask(app, 'grid', zeta), await ask(app, 'grid', other)]];
      await openHistory(app, zeta);
      await shot('history-open');
      const now = await app.panes(), panel = await card();
      const got = { sidebar, panel, radius: (await ask(app, 'style', '.terminalpane-history', 'borderTopLeftRadius', 'borderBottomRightRadius')), panes: now.map((p) => p.rect), sent: a.since(mark, 'resize', 'subscribe').length, covers: now.filter((p) => overlap(p.rect, panel)).length, sameGrids: sameBox(grids[0], await ask(app, 'grid', zeta)) && sameBox(grids[1], await ask(app, 'grid', other)) };
      return expect(sameBox(sidebar, panel) && got.radius.borderTopLeftRadius === '10px' && got.radius.borderBottomRightRadius === '10px' && got.covers === 0 && got.sent === 0 && got.sameGrids && now.every((p, i) => sameBox(p.rect, before[i].rect)), 'the panel is in the wrong place', got);
    });
    await step('three titles are complete, and 更早 and 关闭 stay where they are, under the title', async () => {
      const got = [];
      for (const [i, page] of PAGES.entries()) {
        if (i) await older(app, titleOf(page));
        const head = await app.eval("(() => { const h = document.querySelector('.terminalpane-history-head'); const t = [...h.querySelectorAll('*')].filter((e) => !e.closest('button')).find((e) => e.textContent.includes('历史')) ?? h; const r = document.createRange(); r.selectNodeContents(t); const b = r.getBoundingClientRect(), o = t.getBoundingClientRect(); return { text: t.textContent.replace(/\\s+/g, ' ').trim(), whole: t.scrollWidth <= t.clientWidth + 1 && b.right <= o.right + 1, x: b.left, bottom: b.bottom }; })()");
        got.push({ wanted: titleOf(page), ...head, ...await buttons() });
      }
      await shot('history-longest-title');
      const first = got[0];
      return listed(got.flatMap((g) => [g.text.includes(g.wanted) && g.whole ? null : 'title cut: ' + g.wanted, g.older && g.close ? null : 'no 更早 / 关闭 in words', g.older && sameBox(g.older, first.older) && sameBox(g.close, first.close) ? null : 'buttons moved', g.older && g.older.y >= g.bottom - 2 && near(g.older.x, g.x, 12) ? null : 'buttons are not under the title']).filter(Boolean), 'wrong heading', got);
    });
    for (const density of [1, 1.5]) {
      await step('rows of history are as high as rows of the terminal at ' + density * 100 + '%, Chinese, bold and wrapped ones too', async () => {
        await view(app, { density });
        const body = await ask(app, 'box', '.terminalpane-history-body'), lines = await ask(app, 'lines', '.terminalpane-history-body');
        if (!lines.length) throw new Error('no text in the panel');
        const p = await look(app), x0 = lines[0].x, back = ground(p, inset(body, 6)), rowsWithInk = [];
        for (let y = Math.ceil(body.y * p.scale); y < (body.y + body.h) * p.scale - 2; y += 1) { let hit = false; for (let x = Math.ceil(x0 * p.scale); x < (x0 + 6) * p.scale; x += 1) hit ||= ratio(p.at(x, y), back) > 3; rowsWithInk.push(hit ? y : null); }
        const feet = rowsWithInk.filter((y, i) => y !== null && rowsWithInk[i + 1] === null), steps = feet.slice(1).map((y, i) => y - feet[i]);
        const terminal = (await measureSheet(app, zeta)).heights[1];
        return expect(steps.length > 8 && steps.slice(0, -1).every((s) => s === terminal) && terminal === rowPixels(13, density), 'different rows', { history: [...new Set(steps)], terminal, wanted: rowPixels(13, density), font: await ask(app, 'style', '.terminalpane-history-body', 'fontSize', 'lineHeight') });
      });
    }
    await step('clicking, selecting and scrolling in the panel stays in the panel', async () => {
      await view(app);
      const mark = a.mark(), body = await ask(app, 'box', '.terminalpane-history-body'), p = { x: body.x + 30, y: body.y + 40 };
      await app.move(p); await app.press(p); await app.wheel(p, 200); await app.wheel(p, -100); await app.type('q'); await sleep(400);
      const sent = a.since(mark).filter((f) => ['input', 'scroll_wheel', 'scrollback'].includes(f.type)).map((f) => f.type);
      return expect(sent.length === 0, 'the terminal got it', sent);
    });
    await step('changing the theme keeps the panel open; both themes are legible', async () => {
      const got = {};
      // The panel covers the settings button, so the user changes the system theme.
      for (const mode of both) { await app.system({ scheme: mode.name }); await sleep(400); got[mode.name] = await app.call('has', '.terminalpane-history') && (await ask(app, 'textContrast', ['.terminalpane-history-head', '.terminalpane-history-body', '.terminalpane-history-btn'])); await shot('history-' + mode.name); }
      await app.system();
      return expect(Object.values(got).every((v) => v && v.every((k) => k.ratio >= 4.5)), 'closed or too faint', got);
    });
    await step('another pane opening its history replaces the first', async () => {
      await app.click({ pane: other }); await openHistory(app, other).catch(() => {});
      const got = { panels: (await ask(app, 'boxes', '.terminalpane-history')).length };
      return expect(got.panels === 1, 'not exactly one panel', got);
    });
    await step('switching tabs hides the panel and brings it back; closing its pane closes it', async () => {
      const home = (await app.tabs()).find((t) => t.active).id;
      await app.newTab(); await sleep(300);
      const hidden = !(await app.call('has', '.terminalpane-history')), free = sameBox(await ask(app, 'box', '.sidebar'), sidebar);
      await app.click({ tab: home }); await sleep(400);
      const back = await app.call('has', '.terminalpane-history');
      await app.move(await app.point({ pane: other }));
      await app.eval("document.querySelector('.pane-host.is-active .pane-close-btn')?.click()"); await sleep(500);
      const gone = !(await app.call('has', '.terminalpane-history'));
      return expect(hidden && free && back && gone, 'the panel does not follow its pane', { hidden, free, back, gone });
    });
    await step('twelve times: 收起侧栏 closes both the panel and the sidebar, and it stays collapsed', async () => {
      const got = [];
      for (let i = 0; i < 12; i += 1) {
        await openHistory(app, zeta);
        await app.click({ css: '.tb-sidebar-toggle' }); await sleep(450);
        got.push({ panel: await app.call('has', '.terminalpane-history'), width: (await ask(app, 'box', '.sidebar'))?.w ?? 0, stored: await collapsed(app) });
        await app.click({ css: '.tb-sidebar-toggle' }); await sleep(450);
      }
      return listed(got.flatMap((g, i) => (!g.panel && g.width === 0 && g.stored === 'true' ? [] : ['round ' + (i + 1) + ' ' + JSON.stringify(g)])), 'did not stay collapsed', got);
    });
    await step('from a collapsed sidebar the column opens for the panel only: stored state stays collapsed, closing collapses it again, also after a restart', async () => {
      await app.click({ css: '.tb-sidebar-toggle' }); await sleep(450);
      if (await app.call('has', '.terminalpane-history')) await closeHistory(app);
      const wide = await stage();
      await openHistory(app, zeta);
      const open = { panel: await card(), panes: await stage(), stored: await collapsed(app), button: await ask(app, 'box', '.tb-sidebar-toggle') };
      await shot('history-from-collapsed');
      await closeHistory(app); await away(app); await sleep(500);
      const closed = { panes: await stage(), stored: await collapsed(app), width: (await ask(app, 'box', '.sidebar'))?.w ?? 0 };
      await app.restart(); await prepare(app); await firstPane(app);
      const again = await collapsed(app);
      return expect(open.panel && sameBox(open.panel, sidebar) && open.panes.every((p) => !overlap(p, open.panel)) && open.stored === 'true' && open.button && closed.stored === 'true' && closed.width === 0 && sameBox(closed.panes[0], wide[0]) && again === 'true', 'the sidebar did not go back', { wide, open, closed, again });
    });
  } },

  pointer: { hosts: () => [hostA(), hostB()], async run({ app, step, shot, hosts: [a] }) {
    const [zeta, other] = [a.uid(a.named('zeta-1')), a.uid(a.named('alpha-1'))];
    a.screen = (s, rows, cols) => Array.from({ length: rows }, () => 'x'.repeat(cols - 1)).join('\r\n');
    const whole = async () => { const v = await viewport(app); return { x: 0, y: 0, w: v.w, h: v.h }; };
    const over = async (name, open, close) => step('under the ' + name + ' no pointer from below comes through: arrows, and a bar only in fields', async () => {
      await open();
      try { return listed(await wrongPointers(app, await whole(), arrows), 'wrong pointer', null); } finally { await close(); }
    });
    await step('without anything on top: a bar over terminal text, a double arrow over the gap, plain arrows elsewhere', async () => {
      await firstPane(app); await show(app, zeta); await splitWith(app, other); for (const s of a.sessions) a.repaint(s.ref); await sleep(400);
      const gap = await ask(app, 'box', '.split-resizer'), panes = await app.panes();
      const bad = [];
      for (const p of panes) bad.push(...await wrongPointers(app, inset(p.rect, 14), (q) => (/pane-close/.test(q.on) ? 'default' : 'text')));
      bad.push(...(await ask(app, 'pointer', [[gap.x + gap.w / 2, gap.y + gap.h / 3], [gap.x + 1, gap.y + 60], [gap.x + gap.w - 1, gap.y + 60]])).filter((p) => p.cursor !== 'col-resize').map((p) => ({ what: p.cursor + ' over the gap' })));
      const v = await whole(), left = panes[0].rect.x;
      bad.push(...await wrongPointers(app, { x: 0, y: 0, w: left - 1, h: v.h }, arrows), ...await wrongPointers(app, { x: left, y: 0, w: v.w - left, h: panes[0].rect.y - 1 }, arrows));
      return listed(bad, 'wrong pointer', null);
    });
    await over('settings', () => openSettings(app), () => closeSettings(app));
    await step('with the pointer resting, closing the settings gives the terminal its bar back at once', async () => {
      const p = await app.point({ pane: other });
      await openSettings(app); await app.move(p);
      const during = (await ask(app, 'pointer', [[p.x, p.y]]))[0].cursor;
      await app.escape(); await sleep(250);
      const after = (await ask(app, 'pointer', [[p.x, p.y]]))[0].cursor;
      return expect(during === 'default' && after === 'text', 'the pointer did not follow', { during, after });
    });
    await over('new agent dialog', () => newAgent(app, a.space(ALPHA)), () => cancel(app));
    await over('close confirmation', () => askClose(app, other), () => cancel(app));
    await over('device list', () => openDevices(app), () => closeDevices(app));
    await over('add device dialog', async () => { await openDevices(app); await app.click({ css: '.dp-add', text: 'Add', part: true }); await sleep(300); }, () => cancel(app));
    await over('tab menu', async () => { await app.rightClick({ css: '.tb-tab.is-active' }); await sleep(300); }, () => app.dismissMenu());
    await step('over the message at the bottom the pointer is an arrow', async () => {
      a.onClose = (p) => a.broadcast('close_session_result', { req_id: p.req_id, ok: false, reason: 'unsupported_type' });
      await askClose(app, other); await app.click({ css: '.chr-dialog button', text: '关闭 Agent' });
      await until(() => app.call('has', '.toast'), 'the message'); await sleep(250);
      const bad = await wrongPointers(app, inset(await ask(app, 'box', '.toast'), 2), arrows, { moving: true });
      if (!(await app.call('has', '.toast'))) throw new Error('the message went away while the pointer was moving over it');
      return listed(bad, 'wrong pointer', null);
    });
    await step('in the history panel text has a bar, its heading and buttons an arrow', async () => {
      serveHistory(a); await openHistory(app, other); await older(app, titleOf(PAGES[1]));
      const [head, lines] = [await ask(app, 'box', '.terminalpane-history-head'), await ask(app, 'lines', '.terminalpane-history-body')], body = await ask(app, 'box', '.terminalpane-history-body');
      const inBody = lines.filter((l) => l.y > body.y && l.y + l.h < body.y + body.h - 4 && l.w > 6).slice(0, 12).map((l) => [l.x + 4, l.y + l.h / 2]);
      const bad = [...await wrongPointers(app, inset(head, 2), () => 'default'), ...(await ask(app, 'pointer', inBody)).filter((p) => p.cursor !== 'text').map((p) => ({ what: p.cursor + ' on history text' }))];
      await closeHistory(app);
      return listed(bad, 'wrong pointer', null);
    });
    await step('in the sidebar that floats out over the terminal every pointer is an arrow', async () => {
      await app.click({ css: '.tb-sidebar-toggle' }); await sleep(500); await away(app);
      await app.move(await app.point({ css: '.tb-sidebar-toggle' })); await until(() => app.call('has', '.app-left.is-floating'), 'the floating sidebar'); await sleep(350);
      const box = await ask(app, 'box', '.app-left.is-floating .sidebar'); await app.glide({ x: box.x + 60, y: box.y + 60 }, 'none');
      const bad = await wrongPointers(app, inset(box, 2), arrows);
      await shot('pointer-floating');
      await app.click({ css: '.tb-session-header .tb-sidebar-toggle' }); await sleep(400);
      return listed(bad, 'wrong pointer', null);
    });
    receipt.unverified.push('the pointer Windows draws on screen: these steps read what the page asks for, a person has to look once');
  } },

  states: { hosts: () => [hostA(), hostB()], async run({ app, step, shot, hosts: [a, b] }) {
    const zeta = a.uid(a.named('zeta-1'));
    const sweep = async (list) => { const got = {}; for (const [name, what, opts] of list) { try { got[name] = await states(app, what, opts); } catch (error) { got[name] = { bad: [error.message] }; } } return got; };
    const judge = (got) => listed(Object.entries(got).filter(([, v]) => v.bad.length).map(([k, v]) => k + ' (' + v.bad.join(', ') + ')'), 'states not told apart', got);
    await step('ready', async () => { await firstPane(app); await show(app, zeta); serveHistory(a); });
    for (const mode of both) {
      await step(mode.name + ': rows, headings and buttons of the sidebar and title bar', async () => {
        await theme(app, mode);
        return judge(await sweep([
          ['folder', { space: a.space(ALPHA) }], ['selected folder', { space: a.space(ZETA) }], ['devices button', '.sidebar-devices'], ['settings button', '.sidebar-settings-btn'],
          ['view options', '.tb-view-options'], ['collapse', '.tb-sidebar-toggle'], ['new tab', '.tb-tab-add'],
        ].map(([n, w, o]) => [n, typeof w === 'string' ? { css: w } : w, o])));
      });
      await step(mode.name + ': session rows and tabs', async () => {
        await app.newTab(); await sleep(250);
        const idle = (await app.tabs()).find((t) => !t.active);
        const got = await sweep([['tab', { tab: idle.id }, { slides: false, drags: true }], ['selected tab', { css: '.tb-tab.is-active' }, { slides: false, drags: true }], ['close button of a tab', { css: '.tb-tab.is-active .tb-tab-close' }], ['session', { row: a.uid(a.named('zeta-2')) }, { slides: false }], ['selected session', { css: '.agents-row.is-active' }, { slides: false }]]);
        const extra = (await app.tabs()).filter((t) => t.id !== idle.id);
        for (const t of extra) { await app.click({ tab: t.id }); await app.click({ css: '.tb-tab.is-active .tb-tab-close' }); }
        return judge(got);
      });
      await step(mode.name + ': settings', async () => {
        await openSettings(app);
        const got = await sweep([['theme choice', { css: '.settings-segmented-btn', text: '跟随系统' }], ['chosen theme', { css: '.settings-segmented-btn', text: mode.button }], ['preset', { css: '.settings-preset-btn', text: 'Menlo', part: true }], ['size button', { css: '[aria-label="增大字号"]' }], ['close', { css: '.settings-close' }], ['done', { css: '.settings-done' }]]);
        await shot('states-settings-' + mode.name);
        if (await app.call('has', '.settings-dialog')) await closeSettings(app);
        return judge(got);
      });
      await step(mode.name + ': new agent dialog, menu and device list', async () => {
        await newAgent(app, a.space(ALPHA));
        const got = await sweep([['tool', { css: '.nad-tile' }], ['cancel', { css: '.chr-dialog button', text: '取消' }]]);
        await app.click({ css: '#new-agent-name' }); await app.insert('x');
        Object.assign(got, await sweep([['create', { css: '.chr-dialog button', text: '创建' }]]));
        await cancel(app);
        await app.rightClick({ css: '.tb-tab.is-active' }); await sleep(300);
        Object.assign(got, await sweep([['menu item', { css: '.cm-item:not(:disabled)' }]])); await app.dismissMenu();
        await openDevices(app);
        Object.assign(got, await sweep([['all devices', { css: '.dp-row' }], ['device', { css: 'div.dp-row' }], ['add device', { css: '.dp-add', text: 'Add', part: true }]])); await closeDevices(app);
        return judge(got);
      });
      await step(mode.name + ': the button of the history panel', async () => {
        await openHistory(app, zeta);
        const got = await sweep([['earlier', { css: '.terminalpane-history button', text: '更早' }]]); await closeHistory(app);
        return judge(got);
      });
    }
    await step('the slider and the switch look different hovered and pressed', async () => {
      await openSettings(app);
      const got = {};
      for (const [name, css] of [['slider', '.settings-size-slider'], ['switch', '.chr-setting-dir-tracking']]) {
        const box = inset(await ask(app, 'box', css), -6), n = Number(await ask(app, 'value', '.settings-size-slider'));
        const track = await ask(app, 'box', css), p = name === 'slider' ? { x: track.x + 8 + (track.w - 16) * ((n - 10) / 14), y: track.y + track.h / 2 } : { x: track.x + track.w / 2, y: track.y + track.h / 2 };
        await app.move({ x: box.x - 30, y: box.y - 4 }); await sleep(250); const rest = await look(app);
        await app.move(p); await sleep(250); const hover = await look(app);
        await app.mouse('mousePressed', p, 'left', 1); await sleep(250); const press = await look(app);
        await app.move({ x: 2, y: 2 }); await app.release();
        got[name] = { hover: changed(rest, hover, box).out.length, press: changed(hover, press, box).out.length };
      }
      if (await app.call('has', '.settings-dialog')) await closeSettings(app);
      return listed(Object.entries(got).filter(([, v]) => v.hover < 8 || v.press < 8).map(([k, v]) => k + ' ' + JSON.stringify(v)), 'no visible difference', got);
    });
    await step('sliding off a held button and letting go does nothing', async () => {
      await openSettings(app); await size(app, 13);
      const p = await app.point({ css: '[aria-label="增大字号"]' });
      await app.move(p); await app.mouse('mousePressed', p, 'left', 1); await app.glide({ x: p.x, y: p.y - 60 }); await app.release();
      const got = await ask(app, 'value', '#setting-font-size');
      return expect(got === '13', 'it acted', got);
    });
    await step('an unavailable button is at half strength, does not react and does nothing', async () => {
      await size(app, 10);
      const css = '[aria-label="减小字号"]', box = await ask(app, 'box', css), p = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
      await app.move({ x: box.x - 60, y: box.y - 30 }); await sleep(230); const rest = await look(app);
      await app.move(p); await sleep(230); const hover = await look(app);
      await app.press(p); await sleep(150);
      const got = { opacity: round(await ask(app, 'opacity', css)), reacts: changed(rest, hover, box).out.length, cursor: (await ask(app, 'pointer', [[p.x, p.y]]))[0].cursor, size: await ask(app, 'value', '#setting-font-size') };
      await size(app, 13);
      return expect(got.opacity === 0.5 && got.reacts === 0 && got.cursor === 'default' && got.size === '10', 'wrong', got);
    });
    await step('colours change within 0.12 s, and at once when the system asks for less motion', async () => {
      const names = ['.settings-segmented-btn', '.settings-preset-btn', '.settings-step', '.settings-close', '.settings-done', '.sidebar-settings-btn', '.sidebar-devices', '.agents-row', '.spaces-row', '.tb-tab-add', '.tb-sidebar-toggle', '.tb-tab-close'];
      const read = () => app.eval('Object.fromEntries(' + JSON.stringify(names) + ".map((c) => { const s = getComputedStyle(document.querySelector(c)), props = s.transitionProperty.split(', '), t = s.transitionDuration.split(', ').map(parseFloat); return [c, { colour: Math.max(0, ...props.map((p, i) => (/background|all/.test(p) ? t[i % t.length] : 0))), moves: props.some((p, i) => /transform|scale|rotate/.test(p) && t[i % t.length] > 0) }]; }))");
      const normal = await read();
      await app.system({ motion: 'reduce' }); await sleep(250);
      const reduced = await read();
      await app.system(); await closeSettings(app);
      return listed(names.flatMap((n) => [normal[n].colour > 0.121 ? n + ' takes ' + normal[n].colour + ' s' : null, reduced[n].colour > 0.001 ? n + ' still fades with less motion' : null]).filter(Boolean), 'wrong timing', { normal, reduced });
    });
  } },

  devices: { hosts: () => [hostA(), hostB()], async run({ app, step, shot, hosts: [, b] }) {
    const rowsOf = async () => app.eval("[...document.querySelectorAll('.dp-row')].map((e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })");
    const margins = async () => app.eval("[...document.querySelectorAll('.dp-row')].map((e) => { const r = e.getBoundingClientRect(), t = [...e.querySelectorAll('.dp-main *')].filter((n) => [...n.childNodes].some((c) => c.nodeType === 3 && c.data.trim())).map((n) => { const g = document.createRange(); g.selectNodeContents(n); return g.getBoundingClientRect(); }); return { text: e.querySelector('.dp-main').innerText.replace(/\\s+/g, ' '), above: Math.min(...t.map((q) => q.top)) - r.top, below: r.bottom - Math.max(...t.map((q) => q.bottom)) }; })");
    await step('every row of the device list keeps 6 above and below its text', async () => {
      await firstPane(app); await openDevices(app);
      const got = await margins(); await shot('devices'); await closeDevices(app);
      return listed(got.filter((m) => m.above < 6 || m.below < 6), 'too tight', got);
    });
    for (const mode of both) {
      await step(mode.name + ': opened with the mouse no row has a ring; the first Tab puts one on a row, clear of its text by 3', async () => {
        await theme(app, mode); await openDevices(app);
        const opened = await ask(app, 'focus'), before = await look(app), boxes = await rowsOf(), texts = await ask(app, 'lines', '.dp');
        const seen = [];
        for (let i = 0; i < 7; i += 1) {
          await app.key('Tab', { vk: 9 }); await sleep(200);
          const f = await ask(app, 'focus'); if (!f.inRow) { seen.push({ ...f, i }); continue; }
          const after = await look(app), ring = changed(before, after, { x: boxes[0].x - 6, y: boxes[0].y - 6, w: boxes[0].w + 12, h: boxes.at(-1).y + boxes.at(-1).h - boxes[0].y + 12 }, 6).out.filter(({ c }) => ratio(c, hex(mode.focus)) < 1.12);
          let clear = Infinity;
          for (const { x, y } of ring) { const [cx, cy] = [(x + 0.5) / after.scale, (y + 0.5) / after.scale]; for (const t of texts) clear = Math.min(clear, Math.max(t.x - cx, cx - t.x - t.w, t.y - cy, cy - t.y - t.h)); }
          seen.push({ i, inRow: true, ring: f.ring, drawn: ring.length, clear: ring.length ? round(clear) : null });
        }
        await shot('devices-focus-' + mode.name); await app.escape(); if (await app.call('has', '.dp')) await closeDevices(app);
        const rows = seen.filter((s) => s.inRow);
        return expect(!opened.inRow && seen[0]?.inRow && seen[0].ring && rows.length >= 3 && rows.every((r) => r.drawn > 20 && r.clear >= 3), 'the keyboard cannot reach the rows as agreed', { opened, seen });
      });
    }
    await step('Space unchecks the row that has the keyboard, Space again checks it, and Enter works too', async () => {
      await openDevices(app);
      let found = false;
      for (let i = 0; i < 8 && !found; i += 1) { await app.key('Tab', { vk: 9 }); const f = await ask(app, 'focus'); found = f.inRow && f.text.includes('Host B'); }
      if (!found) { await closeDevices(app); throw new Error('Tab never reached the row of Host B'); }
      await app.key(' ', { code: 'Space', vk: 32, text: ' ' }); const off = await until(() => b.conns.size === 0, 'Host B to be disconnected').catch(() => false);
      await app.key(' ', { code: 'Space', vk: 32, text: ' ' }); const on = await until(() => b.conns.size > 0, 'Host B to be connected', 8000).catch(() => false);
      await app.enter(); const enter = await until(() => b.conns.size === 0, 'Host B to be disconnected').catch(() => false);
      await app.enter(); await closeDevices(app);
      return expect(off && on && enter, 'the keys did not toggle it', { off, on, enter });
    });
    await step('hovering a row offers rename and delete, and using them does not toggle the row', async () => {
      await openDevices(app);
      await app.move(await app.point({ css: 'div.dp-row', text: 'Host B', part: true })); await sleep(250);
      const shown = round(await ask(app, 'opacity', '[aria-label="删除设备 Host B"]'));
      await app.click({ css: '[aria-label="修改设备 Host B 名称"]' }); await app.escape();
      if (!(await app.call('has', '.dp'))) await openDevices(app);
      await app.move(await app.point({ css: 'div.dp-row', text: 'Host B', part: true }));
      await app.click({ css: '[aria-label="删除设备 Host B"]' }); await app.click({ css: '.dp-confirm-no' });
      const got = { shown, connected: b.conns.size, still: await app.eval("[...document.querySelectorAll('div.dp-row')].some((e) => e.textContent.includes('Host B') && e.getAttribute('aria-checked') === 'true')") };
      await closeDevices(app);
      return expect(shown === 1 && got.connected > 0 && got.still, 'the row changed', got);
    });
  } },

  redraw: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const [full, plain, idle] = ['zeta-1', 'alpha-1', 'alpha-2'].map((n) => a.named(n)), uid = a.uid(full);
    let round_ = 0;
    // What the daemon sends: the lines, then where the cursor is. Nothing homes or clears first.
    a.screen = (s, rows) => Array.from({ length: rows }, (_, i) => 'line ' + (i + 1) + ' of ' + rows + ' #' + round_).join('\r\n') + '\x1b[' + Math.min(5, rows) + ';9H';
    const faithful = async (what) => {
      await sleep(900);
      const lines = await ask(app, 'screen', uid), rows = (await ask(app, 'grid', uid)).rows, at = await ask(app, 'cursor', uid);
      const wrong = lines.findIndex((l, i) => !l.startsWith('line ' + (i + 1) + ' of ' + rows + ' #'));
      const p = await look(app), grid = await ask(app, 'grid', uid), first = { x: grid.x, y: grid.y, w: 60, h: grid.h / rows };
      return expect(lines.length === rows && wrong < 0 && at?.row === 5 && at?.col === 9 && inkContrast(p, first).ratio > 3, what + ': the screen is not the snapshot', { rows, wrongRow: wrong + 1, got: lines.slice(0, 3), cursor: at });
    };
    const enter = async () => { a.output(full.ref, '\x1b7\x1b[?1049h\x1b[2J\x1b[5;18r\x1b[20;11HFULL SCREEN'); await sleep(250); };
    const leave = async () => { a.output(full.ref, '\x1b[?1049l'); await sleep(250); };
    const changes = [
      ['a larger font', async () => { await openSettings(app); await size(app, 16); await closeSettings(app); }],
      ['a wider window', async () => view(app, { width: 1500 })],
      ['a reconnect', async () => { a.drop(); await until(() => a.conns.size > 0, 'the host to reconnect', 15000); await until(async () => (await ask(app, 'screen', uid))?.[0]?.includes('#' + round_), 'a fresh screen', 8000); }],
      ['another density', async () => view(app, { width: 1500, density: 1.5 })],
    ];
    await step('ready', async () => { await firstPane(app); await show(app, uid); a.repaint(full.ref); await faithful('at first'); });
    for (const inside of [true, false]) for (const [name, change] of changes) {
      await step((inside ? 'in' : 'after') + ' a full-screen program, ' + name + ' redraws from the top left corner', async () => {
        await openSettings(app); await size(app, 13); await closeSettings(app); await view(app); await sleep(700);
        await enter(); if (!inside) await leave();
        round_ += 1;
        await change();
        a.repaint(full.ref);
        return faithful(name);
      });
    }
    await step('two snapshots in a row look the same, and a session that never had a full-screen program looks the same too', async () => {
      await enter(); a.repaint(full.ref); await sleep(200); a.repaint(full.ref);
      await faithful('twice');
      const top = (await ask(app, 'grid', uid)).y;
      await app.openTab(a.uid(plain)); await sleep(700);
      const other = (await ask(app, 'grid', a.uid(plain))).y;
      return expect(near(top, other, 0.5), 'the text starts elsewhere', { top, other });
    });
    await step('right of the text there is only terminal background: three panes, both themes, idle, full screen, scrolled and held at the phone size', async () => {
      await view(app, { width: 1500 });
      await app.openTab(uid); await splitWith(app, a.uid(plain)); await splitWith(app, a.uid(idle)); await sleep(500);
      a.output(plain.ref, '\x1b[?1049h\x1b[2JFULL'); for (let i = 0; i < 80; i += 1) a.output(idle.ref, 'more ' + i + '\r\n');
      const got = [], bad = [];
      let width = 1500;
      for (; width < 1540; width += 3) { await view(app, { width }); const ok = await Promise.all((await app.panes()).map(async (p) => { const g = await ask(app, 'grid', p.uid); return p.rect.x + p.rect.w - g.x - g.w >= 4; })); if (ok.every(Boolean)) break; }
      const check = async (when, mode) => {
        for (const pane of await app.panes()) {
          // The focused pane throws a shadow on its neighbours; measure each pane while it has the focus.
          await app.click({ pane: pane.uid }); await away(app); await sleep(250);
          const p = await look(app);
          const g = await ask(app, 'grid', pane.uid), strip = { x: g.x + g.w + 1, y: pane.rect.y + 12, w: pane.rect.x + pane.rect.w - g.x - g.w - 3, h: pane.rect.h - 24 };
          if (strip.w < 1) { got.push({ when, theme: mode.name, pane: pane.uid, strip: 'none' }); continue; }
          const odd = [...pixels(p, strip)].filter(({ c }) => apart(c, hex(mode.terminal)) > 2);
          got.push({ when, theme: mode.name, pane: pane.uid, width: round(strip.w), odd: odd.length });
          if (odd.length) bad.push(when + ', ' + mode.name + ', ' + pane.uid + ': ' + odd.length + ' px like ' + toHex(odd[0].c));
        }
      };
      for (const mode of both) {
        await theme(app, mode); await away(app); await check('idle', mode);
        for (const pane of await app.panes()) await app.wheel({ x: pane.rect.x + 40, y: pane.rect.y + 80 }, -300);
        await sleep(250); if (await app.call('has', '.terminalpane-history')) await closeHistory(app);
        await check('scrolled', mode);
      }
      await shot('redraw-margin');
      a.broadcast('presence_update', { ref: idle.ref, has_mobile: true }); await sleep(900); await away(app); await check('held at the phone size', LIGHT);
      return listed(bad, 'something is drawn there', { width, got });
    });
  } },

  tabs: { early: true, hosts: () => [new LateHost({ id: 'local', name: 'Host A', port: hostPort, sessions: hostA().sessions })], async run({ app, step, shot, hosts: [a] }) {
    const u = (n) => a.uid(a.named(n));
    const strip = () => app.eval("[...document.querySelectorAll('.tb-tab')].map((e) => ({ id: e.dataset.tabUid, title: e.querySelector('.tb-tab-name')?.textContent ?? null, lamp: [...(e.querySelector('.tb-tab-lamp')?.classList ?? [])].find((c) => /^is-/.test(c)) ?? null, active: e.classList.contains('is-active'), pinned: e.dataset.pinned === 'true', close: !!e.querySelector('.tb-tab-close') }))");
    const blank = (tabs) => tabs.length === 1 && tabs[0].title === 'Terminal' && tabs[0].lamp === 'is-idle' && tabs[0].active;
    const saved = async () => JSON.parse(await app.call('stored', 'corral.workspace.v2') ?? 'null');
    await step('before the first catalog the strip shows one blank tab called Terminal with an idle light', async () => {
      await until(() => a.held.length > 0, 'the app to ask for the catalog', 10000); await sleep(400);
      const got = await strip(); await shot('tabs-start');
      return expect(blank(got), 'no blank tab', got);
    });
    await step('the first catalog fills that same tab', async () => {
      const before = await strip(); a.releaseList(); await firstPane(app);
      const after = await strip(), panes = await app.paneUids();
      return expect(after.length === 1 && before[0]?.id === after[0].id && panes[0] === u('zeta-1'), 'not the same tab', { before, after, panes });
    });
    await step('a tab opened with the plus is called Terminal, has an idle light and is not filled', async () => {
      await app.newTab(); a.change({ add: [session(9, 'late', ZETA)] }); await sleep(700);
      const got = (await strip()).at(-1); await shot('tabs-new');
      return expect(got.title === 'Terminal' && got.lamp === 'is-idle' && got.active && (await app.panes()).length === 0, 'wrong blank tab', got);
    });
    await step('the cross of the selected tab is not faded; other tabs show theirs only when hovered', async () => {
      await away(app);
      const got = { selected: await ask(app, 'opacity', '.tb-tab.is-active .tb-tab-close'), other: await ask(app, 'opacity', '.tb-tab:not(.is-active) .tb-tab-close') };
      await app.move(await app.point({ css: '.tb-tab:not(.is-active)' })); await sleep(250); got.hovered = await ask(app, 'opacity', '.tb-tab:not(.is-active) .tb-tab-close');
      return expect(got.selected === 1 && !got.other && got.hovered > 0, 'wrong crosses', got);
    });
    await step('pinning the first of three puts it in front without title or cross; unpinning sends it to the very end', async () => {
      await app.clickApart({ row: u('alpha-1') }); await app.openTab(u('alpha-2'));
      const start = await strip(), id = start[0].id;
      await app.rightClick({ tab: id }); await app.choose('固定到最左'); const pinned = await strip();
      await app.rightClick({ tab: id }); await app.choose('取消固定'); const loose = await strip();
      await shot('tabs-unpinned');
      expect(pinned[0].id === id && pinned[0].pinned && pinned[0].title === null && !pinned[0].close, 'wrong pinned tab', pinned);
      return expect(loose.at(-1).id === id && !loose.at(-1).pinned && loose.map((t) => t.id).join() === [...start.slice(1), start[0]].map((t) => t.id).join(), 'not at the end', { start: start.map((t) => t.id), after: loose.map((t) => t.id) });
    });
    for (const mode of both) {
      await step(mode.name + ': a session open in another tab looks like one that is not open, also when hovered; only the current one stands out', async () => {
        await theme(app, mode);
        await app.click({ tab: (await strip()).find((t) => t.title === 'alpha-1').id }); await sleep(300);
        const paint_ = async (uid) => { await app.reveal(uid); await away(app); const at = async () => toHex(ground(await look(app), inset(await ask(app, 'box', { row: uid }), 4))); const rest = await at(); await app.move(await app.point({ row: uid })); await sleep(250); return { rest, hover: await at(), text: toHex(await ask(app, 'ink', { row: uid })) }; };
        const got = { open: await paint_(u('alpha-2')), unopened: await paint_(u('alpha-3')), current: await paint_(u('alpha-1')) };
        await shot('tabs-rows-' + mode.name);
        return expect(JSON.stringify(got.open) === JSON.stringify(got.unopened) && got.current.rest !== got.open.rest, 'the open row is marked', got);
      });
    }
    await step('after a restart the previewed session is still on the stage, and the tabs are the same', async () => {
      await app.clickApart({ row: u('alpha-3') });
      await until(async () => (await app.paneUids())[0] === u('alpha-3'), 'the preview'); await sleep(400);
      const before = await strip(), kept = await saved();
      await app.restart(); await prepare(app); await until(async () => (await app.rows()).length > 0, 'the session list', 15000); await sleep(900);
      const after = await strip(), stage = await app.paneUids();
      await shot('tabs-restarted');
      expect(kept.previewUid === u('alpha-3') && !JSON.stringify(kept.sessionBindings ?? []).includes(u('alpha-3')), 'the preview was not saved as agreed', { previewUid: kept.previewUid ?? null });
      return expect(stage.length === 1 && stage[0] === u('alpha-3') && JSON.stringify(after.map((t) => [t.id, t.active])) === JSON.stringify(before.map((t) => [t.id, t.active])), 'something else came back', { stage, before, after });
    });
    await step('a click on the tab ends the preview, and after another restart it does not come back', async () => {
      const tab = (await strip()).find((t) => t.active); await app.clickApart({ tab: tab.id }); await sleep(400);
      const [stage, kept] = [await app.paneUids(), await saved()];
      await app.restart(); await prepare(app); await firstPane(app); await sleep(600);
      return expect(stage[0] === u('alpha-1') && kept.previewUid === undefined && (await app.paneUids())[0] === u('alpha-1'), 'the preview stayed', { stage, previewUid: kept.previewUid ?? null, after: await app.paneUids() });
    });
    await step('closing every tab leaves one blank tab called Terminal and closes no session', async () => {
      const mark = a.mark();
      for (let i = 0; i < 8 && (await app.panes()).length + (await strip()).length > 1 && !blank(await strip()); i += 1) await app.click({ css: '.tb-tab.is-active .tb-tab-close' }).catch(() => {});
      const got = await strip(); await shot('tabs-all-closed');
      return expect(blank(got) && (await app.panes()).length === 0 && a.since(mark, 'close_session').length === 0, 'no blank tab', { got, panes: await app.paneUids() });
    });
  } },
};

/* ——— run ——— */

/** A new page has none of the probes or display settings of the one before. */
async function prepare(app) { await app.eval(PROBES); await app.system(); await view(app); }

const wanted = arg('only') ? arg('only').split(',') : Object.keys(cases);
try {
  if (!options.out || !options.commit || wanted.some((name) => !cases[name])) throw new Error('usage: see the top of this file');
  if (existsSync(options.out)) throw new Error('the output folder already exists: ' + options.out);
  if ([debugPort, hostPort, hostPort + 1].some((p) => !Number.isInteger(p) || p < 1025 || p > 65535 || p === 9900)) throw new Error('bad port');
  if (densities.some((d) => !(d === 0 || (d >= 1 && d <= 4)))) throw new Error('bad density');
  assertIsolated(options);
  mkdirSync(options.out, { recursive: true });
} catch (error) {
  console.error('NOT RUN: ' + error.message);
  process.exit(2);
}

const out = resolve(options.out);
for (const name of wanted) {
  const { hosts: make, run, early } = cases[name];
  const hosts = make();
  const app = new App({ ...options, debugPort, profile: join(out, 'profile-' + name), devices: hosts.map((h) => h.device) });
  const step = (title, body) => receipt.step(name + ' · ' + title, body);
  let ready = false;
  try {
    ready = await step('the app starts on its test hosts', async () => {
      for (const host of hosts) await host.start();
      await app.start();
      if (!early) await until(async () => (await app.rows()).length > 0, 'the session list', 15000);
      const environment = await app.environment();
      receipt.meta.environment ??= environment;
      await prepare(app);
      return expect(environment.native, 'not the desktop shell', environment);
    });
    if (ready) await run({ app, hosts, step, shot: (file) => app.shot(join(out, file + '.png')) });
  } catch (error) {
    receipt.steps.push({ name: name + ' · stopped', ok: false, error: error.message });
    console.log('FAIL ' + name + ' · stopped — ' + error.message);
  } finally {
    if (ready) {
      await step('no page error, and port 9900 was never contacted', async () => {
        const bad = app.sockets.filter((url) => new URL(url).port === '9900');
        return expect(app.errors.length === 0 && bad.length === 0, 'unexpected', { errors: app.errors, bad });
      });
    }
    await app.shot(join(out, name + '-end.png')).catch(() => {});
    await app.dispose().catch((error) => receipt.steps.push({ name: name + ' · clean-up', ok: false, error: error.message }));
    for (const host of hosts) await host.stop();
  }
}
receipt.meta.pixels = 'colours and distances come from screenshots unless a step says otherwise';
const failed = receipt.write(join(out, 'win-parity-s2.json'));
writeFileSync(join(out, 'summary.txt'), receipt.steps.map((s) => (s.ok ? 'PASS ' : 'FAIL ') + s.name + (s.ok ? '' : ' — ' + s.error)).join('\n') + '\n');
console.log(receipt.steps.length - failed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

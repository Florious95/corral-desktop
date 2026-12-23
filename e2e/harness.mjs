/**
 * Real-window harness: scripted hosts plus the installed Windows app, driven
 * through WebView2 remote debugging. Page-level input only; it never touches
 * the desktop's own mouse or keyboard, port 9900, or a non-test profile.
 *
 * The app folder must hold a stand-in "wsl.exe" that appends a line to
 * "wsl-disabled.txt" in its working directory and exits 1. Windows resolves it
 * before the system one, so the app cannot start or reach a real WSL service.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { release } from 'node:os';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { inflateSync } from 'node:zlib';
import WebSocket, { WebSocketServer } from 'ws';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FORBIDDEN_PORT = 9900;

export async function until(read, label, ms = 4000) {
  const end = Date.now() + ms;
  let last;
  do {
    last = await read();
    if (last) return last;
    await sleep(60);
  } while (Date.now() < end);
  throw new Error('timed out: ' + label);
}

/* ——— scripted host ——— */

function binary(kind, ref, text) {
  const id = Buffer.from(ref, 'utf8');
  return Buffer.concat([Buffer.from([0x52, 0x41, 1, kind, id.length]), id, Buffer.from(text, 'utf8')]);
}

/** One history page: request number, first line and line count, each 4 bytes, then the text. */
function historyPage(ref, reqId, from, count, text) {
  const head = Buffer.alloc(12);
  head.writeUInt32BE(reqId, 0);
  head.writeInt32BE(from, 4);
  head.writeUInt32BE(count, 8);
  return Buffer.concat([binary(3, ref, ''), head, Buffer.from(text, 'utf8')]);
}

export const session = (n, name, cwd, extra = {}) => ({
  ref: '/tmp/corral-e2e\x1f%' + n, name, cwd, title: '', rows: 24, cols: 80, provider: 'codex', activity: 'idle', ...extra,
});

/** One host. Sessions keep wire order; replies to close/create stay with the test. */
export class Host {
  constructor({ id, name, port, sessions }) {
    if (port === FORBIDDEN_PORT) throw new Error('refusing port 9900');
    Object.assign(this, { id, name, port, sessions: [...sessions], token: 'e2e-' + id, log: [], conns: new Set() });
    this.onClose = () => {};
    this.onCreate = () => {};
    /** The full screen of a session. */
    this.screen = (s, rows, cols) => '\x1b[2J\x1b[H' + (s?.name ?? 'gone') + ' ' + rows + 'x' + cols + '\r\n$ ';
    /** Return { from, count, text } to answer a history request, or nothing to stay silent. */
    this.onHistory = () => null;
  }

  uid(ref) { return this.id + '::' + (ref.ref ?? ref); }
  space(cwd) { return this.id + '::' + cwd; }
  named(name) { return this.sessions.find((s) => s.name === name); }
  get device() { return { id: this.id, name: this.name, url: 'ws://127.0.0.1:' + this.port + '/ws', token: this.token }; }

  async start() {
    this.server = new WebSocketServer({ host: '127.0.0.1', port: this.port });
    this.server.on('connection', (ws) => this.accept(ws));
    await once(this.server, 'listening');
  }

  accept(ws) {
    const conn = { ws, seq: 0, authed: false, live: new Map() };
    ws.on('close', () => this.conns.delete(conn));
    ws.on('error', () => {});
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const { type, payload: p = {} } = JSON.parse(String(raw));
      const entry = { at: Date.now(), type, payload: type === 'auth' ? { ok: p.token === this.token } : p };
      if (type === 'subscribe') { entry.duplicate = conn.live.has(p.ref); conn.live.set(p.ref, p.rows + 'x' + p.cols); }
      if (type === 'unsubscribe') conn.live.delete(p.ref);
      this.log.push(entry);
      this.reply(conn, type, p);
    });
  }

  reply(conn, type, p) {
    if (type === 'auth') {
      const ok = p.token === this.token;
      if (ok) { conn.authed = true; this.conns.add(conn); }
      this.send(conn, 'auth_ack', ok
        ? { ok, agent_launchers: [{ provider: 'codex', display_name: 'Codex', supports_bypass: true, naming: 'cli' }] }
        : { ok, reason: 'invalid token' });
      return;
    }
    if (!conn.authed) { this.send(conn, 'error', { code: 'unauthorized', reason: 'not authenticated' }); return; }
    switch (type) {
      case 'list': this.send(conn, 'listing', { req_id: p.req_id, seq: ++conn.seq, workspaces: this.workspaces() }); break;
      case 'resize':
        if (conn.live.get(p.ref) === p.rows + 'x' + p.cols || !conn.live.has(p.ref)) break;
        conn.live.set(p.ref, p.rows + 'x' + p.cols);
      // a pane that really changed size repaints, as after a subscription
      case 'subscribe':
        this.paint(conn, p.ref);
        break;
      case 'scrollback': {
        const page = this.onHistory(p);
        if (page) conn.ws.send(historyPage(p.ref, p.req_id, page.from, page.count, page.text));
        break;
      }
      case 'input':
        this.send(conn, 'input_ack', { req_id: p.req_id, ok: true });
        break;
      case 'level2_subscribe':
        this.send(conn, 'level2_frame', { workspace: p.workspace, seq: 1, sessions: this.sessions.filter((s) => s.cwd === p.workspace).map((s) => ({ ...s, status: s.activity })) });
        break;
      case 'close_session': this.onClose(p); break;
      case 'create_agent': this.onCreate(p); break;
      default: break;
    }
  }

  paint(conn, ref) {
    const [rows, cols] = conn.live.get(ref).split('x').map(Number);
    conn.ws.send(binary(1, ref, this.screen(this.sessions.find((s) => s.ref === ref), rows, cols)));
  }
  /** Send the full screen again, unasked. */
  repaint(ref) { for (const conn of this.conns) if (conn.live.has(ref)) this.paint(conn, ref); }

  workspaces() {
    const groups = new Map();
    for (const s of this.sessions) groups.set(s.cwd, [...(groups.get(s.cwd) ?? []), s]);
    return [...groups].map(([cwd, sessions]) => ({ cwd, session_count: sessions.length, sessions }));
  }

  send(conn, type, payload) { if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify({ v: 1, type, payload })); }
  broadcast(type, payload) { for (const conn of this.conns) this.send(conn, type, payload); }

  /** Change the catalog the way the daemon does: one incremental frame. */
  change({ add = [], remove = [], update = [] }) {
    const gone = new Set(remove.map((s) => s.ref));
    this.sessions = this.sessions.filter((s) => !gone.has(s.ref)).map((s) => update.find((u) => u.ref === s.ref) ?? s).concat(add);
    for (const conn of this.conns) {
      this.send(conn, 'list_delta', { seq: ++conn.seq, added_sessions: add, removed_refs: [...gone], changed_sessions: update, changed_workspaces: [] });
    }
  }

  output(ref, text) { for (const conn of this.conns) if (conn.live.has(ref)) conn.ws.send(binary(2, ref, text)); }
  drop() { for (const conn of [...this.conns]) conn.ws.terminate(); }
  mark() { return this.log.length; }
  since(mark, ...types) { return this.log.slice(mark).filter((f) => types.length === 0 || types.includes(f.type)); }

  async stop() {
    if (!this.server) return;
    for (const ws of this.server.clients) ws.terminate();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/* ——— WebView2 debug connection ——— */

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.opened = once(this.ws, 'open');
    this.ws.on('error', () => {});
    this.ws.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (!message.id) { this.listeners.get(message.method)?.(message.params); return; }
      const waiter = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    this.ws.on('close', () => {
      for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('debug connection closed')); }
      this.pending.clear();
    });
  }
  async send(method, params = {}) {
    await this.opened;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('debug call timed out: ' + method)); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

/* ——— screenshots ——— */

/** What the window painted, in physical pixels. 8-bit RGB or RGBA PNG, as the debugger sends it. */
export class Picture {
  constructor(png) {
    const parts = [];
    for (let at = 8; at < png.length;) {
      const size = png.readUInt32BE(at), type = png.toString('latin1', at + 4, at + 8), body = png.subarray(at + 8, at + 8 + size);
      if (type === 'IHDR') { this.width = body.readUInt32BE(0); this.height = body.readUInt32BE(4); this.step = { 2: 3, 6: 4 }[body[9]]; if (body[8] !== 8 || !this.step || body[12]) throw new Error('unexpected PNG format'); }
      if (type === 'IDAT') parts.push(body);
      at += size + 12;
    }
    const raw = inflateSync(Buffer.concat(parts)), row = this.width * this.step, n = this.step;
    this.data = Buffer.alloc(row * this.height);
    for (let y = 0; y < this.height; y += 1) {
      const filter = raw[y * (row + 1)], from = y * (row + 1) + 1, to = y * row;
      for (let i = 0; i < row; i += 1) {
        const a = i >= n ? this.data[to + i - n] : 0, b = y ? this.data[to + i - row] : 0, c = i >= n && y ? this.data[to + i - row - n] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        this.data[to + i] = raw[from + i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      }
    }
  }
  at(x, y) { const i = (y * this.width + x) * this.step; return [this.data[i], this.data[i + 1], this.data[i + 2]]; }
}

/* ——— isolation ——— */

async function assertFree(port) {
  if (port === FORBIDDEN_PORT) throw new Error('refusing port 9900');
  const probe = createServer();
  probe.listen(port, '127.0.0.1');
  await once(probe, 'listening').catch(() => { throw new Error('port ' + port + ' is in use'); });
  await new Promise((resolve) => probe.close(resolve));
}

const guardLines = (dir) => { try { return statSync(join(dir, 'wsl-disabled.txt')).size; } catch { return 0; } };

export function assertIsolated({ exe, bundle }) {
  if (process.platform !== 'win32') throw new Error('the real window needs Windows');
  if (!/^com\.corral\.desktop\.test\.[a-z0-9]+$/.test(bundle ?? '')) throw new Error('refusing a non-test bundle id: ' + bundle);
  if (!exe || !existsSync(exe)) throw new Error('app not found: ' + exe);
  if (!readFileSync(exe).includes(Buffer.from(bundle))) throw new Error('the app was not built with bundle id ' + bundle);
  const dir = dirname(exe);
  const guard = join(dir, 'wsl.exe');
  if (!existsSync(guard)) throw new Error('missing the stand-in wsl.exe beside the app');
  const before = guardLines(dir);
  const run = spawnSync(guard, ['-l', '-v'], { cwd: dir, windowsHide: true });
  if (run.status !== 1 || guardLines(dir) <= before) throw new Error('the stand-in wsl.exe does not refuse');
}

/** The installed app in its own profile; restart() keeps the profile, dispose() removes it. */
export class App {
  constructor({ exe, bundle, debugPort, profile, devices }) {
    Object.assign(this, { exe, bundle, debugPort, profile, devices, sockets: [], errors: [], bytes: [] });
    this.data = [process.env.APPDATA, process.env.LOCALAPPDATA].map((root) => join(root, bundle));
  }

  async start() {
    assertIsolated(this);
    for (const path of [...this.data, this.profile]) if (existsSync(path)) throw new Error('profile already exists: ' + path);
    this.owned = true;
    mkdirSync(this.data[0], { recursive: true });
    mkdirSync(this.profile, { recursive: true });
    writeFileSync(join(this.data[0], 'devices.json'), JSON.stringify({ devices: this.devices }));
    await this.launch();
  }

  async launch() {
    await assertFree(this.debugPort);
    const dir = dirname(this.exe);
    const before = guardLines(dir);
    this.child = spawn(this.exe, [], {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...process.env,
        PATH: dir + ';' + process.env.SystemRoot + '\\System32',
        WEBVIEW2_USER_DATA_FOLDER: this.profile,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + this.debugPort
          + ' --remote-debugging-address=127.0.0.1 --disable-backgrounding-occluded-windows --disable-renderer-backgrounding',
      },
    });
    await this.attach(await until(async () => {
      if (this.child.exitCode !== null) throw new Error('the app exited early: ' + this.child.exitCode);
      try {
        const list = await (await fetch('http://127.0.0.1:' + this.debugPort + '/json/list')).json();
        return list.find((t) => t.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(t.url));
      } catch { return null; }
    }, 'the app window', 25000));
    await until(() => guardLines(dir) > before, 'the app to meet the stand-in wsl.exe', 10000);
  }

  async attach(target) {
    this.cdp = new Cdp(target.webSocketDebuggerUrl);
    this.cdp.listeners.set('Network.webSocketCreated', ({ url }) => this.sockets.push(url));
    this.cdp.listeners.set('Network.webSocketFrameReceived', ({ response }) => { if (response.opcode === 2) this.bytes.push(Buffer.from(response.payloadData, 'base64')); });
    this.cdp.listeners.set('Runtime.exceptionThrown', ({ exceptionDetails: e }) => this.errors.push(e.exception?.description ?? e.text));
    await this.cdp.send('Network.enable');
    await this.cdp.send('Network.setBlockedURLs', { urls: ['*:9900/*'] });
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until(() => this.eval("!!document.querySelector('.app-root')"), 'the app shell', 15000);
    await this.eval(PAGE);
  }

  async quit() {
    if (!this.child) return;
    this.cdp?.ws.terminate();
    if (this.child.exitCode === null) {
      const ended = once(this.child, 'exit');
      spawnSync('taskkill', ['/PID', String(this.child.pid)], { windowsHide: true });
      if (await Promise.race([ended.then(() => false), sleep(5000).then(() => true)])) {
        spawnSync('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true });
        await ended;
        this.forced = true;
      }
    }
    this.child = null;
    await sleep(1200);
  }

  async restart() { await this.quit(); await this.launch(); }

  async dispose() {
    await this.quit();
    if (!this.owned) return;
    for (const path of this.data) {
      if (basename(path) === this.bundle) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }

  async eval(expression) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  call(name, ...args) { return this.eval('window.__e2e.' + name + '(' + args.map((a) => JSON.stringify(a)).join(',') + ')'); }

  async environment() {
    return { windows: release(), node: process.version, ...await this.call('environment') };
  }

  async capture() { return Buffer.from((await this.cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'); }
  async shot(file) { writeFileSync(file, await this.capture()); }
  /** Page size in CSS pixels and display density, without touching system settings. */
  view({ width, height, density }) {
    return this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: density, mobile: false });
  }
  /** System appearance and motion as the page sees them. */
  system({ scheme = 'light', motion = 'no-preference' } = {}) {
    return this.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: motion }] });
  }

  /* reads */
  rows() { return this.call('rows'); }
  spaces() { return this.call('spaces'); }
  tabs() { return this.call('tabs'); }
  panes() { return this.call('panes'); }
  menu() { return this.call('menu'); }
  toasts() { return this.call('toasts'); }
  async paneUids() { return (await this.panes()).map((p) => p.uid); }

  /* page-level input */
  async mouse(type, p, button = 'none', clickCount = 0) {
    const buttons = type === 'mouseReleased' ? 0 : { none: 0, left: 1, right: 2 }[button];
    await this.cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button, buttons, clickCount });
    this.pointer = p;
  }
  move(p) { return this.mouse('mouseMoved', p); }
  async press(p, button = 'left', count = 1) { await this.mouse('mousePressed', p, button, count); await this.mouse('mouseReleased', p, button, count); }
  async point(what) {
    if (what.row) await this.reveal(what.row);
    return until(() => this.call('point', what), 'something to click: ' + JSON.stringify(what));
  }
  /** The list may be narrowed to one folder; go back to all spaces as a user would. */
  async reveal(uid) {
    if ((await this.rows()).some((r) => r.key === uid)) return;
    if ((await this.spaces()).some((s) => s.key === 'all' && !s.selected)) await this.click({ space: 'all' });
    await until(async () => (await this.rows()).some((r) => r.key === uid), 'the row of ' + uid, 8000);
  }
  async click(what) { const p = await this.point(what); await this.move(p); await this.press(p); await sleep(200); }
  async rightClick(what) { const p = await this.point(what); await this.move(p); await this.press(p, 'right'); await sleep(200); }
  /** A session in a tab of its own, by the plus button and one click. */
  async openTab(uid) { await this.newTab(); await this.clickApart({ row: uid }); await until(async () => (await this.panes()).some((p) => p.uid === uid), uid + ' to open'); }
  /** Two separate single clicks must not count as a double click. */
  async clickApart(what) { await sleep(600); await this.click(what); }
  async doubleClick(what) {
    await sleep(600);
    const p = await this.point(what);
    await this.move(p);
    await this.press(p, 'left', 1);
    await sleep(90);
    await this.press(p, 'left', 2);
    await sleep(500);
  }
  async glide(to, held = 'left') {
    const from = this.pointer;
    const n = Math.max(2, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 8));
    for (let i = 1; i <= n; i += 1) {
      await this.mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n }, held);
      await sleep(8);
    }
  }
  /** Press, rest, travel through every stop. The caller looks around, then releases. */
  async grab(what, stops, rest = 0) {
    const p = await this.point(what);
    await this.move(p);
    await this.mouse('mousePressed', p, 'left', 1);
    await sleep(rest);
    for (const stop of stops) await this.glide(stop);
    await sleep(150);
  }
  async wheel(p, deltaY) { await this.move(p); await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY }); }
  async release() { await this.mouse('mouseReleased', this.pointer, 'left', 1); await sleep(500); }

  async key(key, { ctrl = false, code = key, vk = 0, text } = {}) {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: ctrl ? 2 : 0 };
    await this.cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(150);
  }
  escape() { return this.key('Escape', { vk: 27 }); }
  newTab() { return this.click({ css: '.tb-tab-add' }); }
  newTabKey() { return this.key('t', { ctrl: true, code: 'KeyT', vk: 84 }); }
  newAgent() { return this.key('n', { ctrl: true, code: 'KeyN', vk: 78 }); }
  arrowRight() { return this.key('ArrowRight', { vk: 39 }); }
  async type(text) {
    for (const ch of text) await this.key(ch, { code: /[a-z]/i.test(ch) ? 'Key' + ch.toUpperCase() : '', vk: /[a-z0-9]/i.test(ch) ? ch.toUpperCase().charCodeAt(0) : 0, text: ch });
  }
  enter() { return this.key('Enter', { vk: 13, text: '\r' }); }
  insert(text) { return this.cdp.send('Input.insertText', { text }); }

  async choose(label) {
    const item = (await until(() => this.menu(), 'a context menu')).find((i) => i.text === label && !i.disabled);
    if (!item) {
      const offered = (await this.menu()).map((i) => i.text);
      await this.dismissMenu();
      throw new Error('menu has no "' + label + '": ' + JSON.stringify(offered));
    }
    await this.click({ css: '.cm-item', text: label });
  }
  async dismissMenu() { if (await this.menu()) { await this.press({ x: 2, y: 2 }); await sleep(200); } }
  async menuOf(what) { await this.rightClick(what); const items = await this.menu(); await this.dismissMenu(); return items; }
}

/* Read-only page probes; the only writes are the toast and sampling buffers. */
const PAGE = String.raw`(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const all = (css) => [...document.querySelectorAll(css)].filter(seen);
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const byTop = (a, b) => a.rect.y - b.rect.y;
  const hit = (el) => { const r = el.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!top && el.contains(top); };
  const find = (what) => {
    if (what.row) return all('.agents-row').find((el) => el.dataset.agentKey === what.row);
    if (what.space) return all('.spaces-row').find((el) => el.dataset.spaceKey === what.space);
    if (what.tab) return all('.tb-tab').find((el) => el.dataset.tabUid === what.tab);
    if (what.pane) return all('.pane-host').find((el) => el.dataset.paneUid === what.pane);
    const fits = all(what.css).filter((el) => what.text === undefined || el.textContent.trim() === what.text || (what.part && el.textContent.includes(what.text)));
    return fits.find(hit) ?? fits[0];
  };
  const toasts = [];
  let shown = null;
  new MutationObserver(() => {
    const text = document.querySelector('.toast')?.textContent.trim() ?? null;
    if (text && text !== shown) toasts.push({ text, at: Date.now() });
    shown = text;
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  window.__e2e = {
    environment: () => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, agent: navigator.userAgent, native: '__TAURI_INTERNALS__' in window }),
    point: (what) => {
      const el = find(what);
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const x = what.space || what.row ? r.left + Math.min(60, r.width / 3) : what.tab ? r.left + Math.min(40, r.width / 3) : r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      return top && (el.contains(top) || top.contains(el)) ? { x, y } : null;
    },
    rows: () => all('.agents-row').map((el) => ({ key: el.dataset.agentKey, active: el.classList.contains('is-active'), opacity: Number(getComputedStyle(el).opacity), rect: rect(el) })).sort(byTop),
    spaces: () => all('.spaces-row').map((el) => ({
      key: el.dataset.spaceKey, name: el.querySelector('.spaces-row-name')?.textContent, selected: el.classList.contains('is-selected'),
      pinned: !!el.querySelector('[aria-label="已固定"]'), icon: el.querySelector('[data-space-icon]')?.dataset.spaceIcon ?? null,
      total: el.querySelector('.spaces-count-total')?.textContent, rect: rect(el),
    })).sort(byTop),
    tabs: () => all('.tb-tab').map((el) => ({ id: el.dataset.tabUid, active: el.classList.contains('is-active'), pinned: el.dataset.pinned === 'true', rect: rect(el) })).sort((a, b) => a.rect.x - b.rect.x),
    panes: () => all('.pane-host[data-pane-uid]:not(.is-hidden)').map((el) => ({ uid: el.dataset.paneUid, active: el.classList.contains('is-active'), rect: rect(el) })).sort((a, b) => a.rect.x - b.rect.x || byTop(a, b)),
    menu: () => { const m = document.querySelector('.cm'); return m ? [...m.querySelectorAll('.cm-item')].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled })) : null; },
    toasts: () => [...toasts],
    dialog: () => all('[role=dialog]').map((el) => el.getAttribute('aria-label')),
    dividers: () => all('.split-resizer').map((el) => ({ rect: rect(el), focusable: el.tabIndex >= 0, role: el.getAttribute('role'), focused: el === document.activeElement })),
    has: (css) => all(css).length > 0,
    matches: (css) => !!document.querySelector(css),
    text: () => document.body.innerText,
    stored: (key) => localStorage.getItem(key),
    preferences: () => JSON.stringify(Object.keys(localStorage).filter((k) => !k.startsWith('corral.workspace')).sort().map((k) => [k, localStorage.getItem(k)])),
    focusDivider: () => { const el = all('.split-resizer')[0]; el?.focus(); return el === document.activeElement; },
    sampleRow: (key, ms) => new Promise((resolve) => {
      const start = performance.now(), frames = [];
      const tick = () => {
        const el = [...document.querySelectorAll('.agents-row')].find((r) => r.dataset.agentKey === key);
        frames.push({ t: Math.round(performance.now() - start), opacity: el ? Number(getComputedStyle(el).opacity) : null });
        performance.now() - start < ms ? requestAnimationFrame(tick) : resolve(frames);
      };
      tick();
    }),
  };
  return true;
})()`;

/* ——— receipt ——— */

export class Receipt {
  constructor(meta) { this.meta = { ...meta, startedAt: new Date().toISOString() }; this.steps = []; this.unverified = []; }

  /** A step returns the measured value, or throws; fail() keeps the value. */
  async step(name, run) {
    const started = Date.now();
    const entry = { name, ok: false };
    try { entry.measured = await run() ?? null; entry.ok = true; } catch (error) {
      entry.error = error.message;
      if (error.measured !== undefined) entry.measured = error.measured;
    }
    entry.ms = Date.now() - started;
    this.steps.push(entry);
    console.log((entry.ok ? 'PASS ' : 'FAIL ') + name + (entry.ok ? '' : ' — ' + entry.error));
    return entry.ok;
  }

  write(file) {
    const failed = this.steps.filter((s) => !s.ok).length;
    writeFileSync(file, JSON.stringify({ ...this.meta, finishedAt: new Date().toISOString(), passed: this.steps.length - failed, failed, unverified: this.unverified, steps: this.steps }, null, 2) + '\n');
    return failed;
  }
}

export function expect(ok, message, measured) {
  if (!ok) throw Object.assign(new Error(message + ': ' + JSON.stringify(measured)), { measured });
  return measured;
}

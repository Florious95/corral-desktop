/**
 * The harness on a Mac: headless Chrome that says it is Windows, on a build of
 * the page, with stand-ins for the native commands. Good for counting work and
 * checking content. It is never evidence for Windows, WebView2 or real WSL, and
 * its milliseconds say nothing about them.
 *
 * Needs PERF_SITE (folder of a build made with TAURI_ENV_PLATFORM=windows).
 * CHROME overrides the browser, PERF_SCALE the display density (2).
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import process from 'node:process';
import * as real from '../harness.mjs';

export * from '../harness.mjs';
export const assertIsolated = () => {};
export const honoursNearbyFile = () => true; // no native side: nothing can be searched

const SITE = process.env.PERF_SITE;
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCALE = process.env.PERF_SCALE ?? '2';
if (!SITE || !existsSync(join(SITE, 'index.html'))) throw new Error('PERF_SITE must name a built page');
process.env.APPDATA ??= join(tmpdir(), 'corral-perf-unused');
process.env.LOCALAPPDATA ??= process.env.APPDATA;

let current, pendingSave = null, held = false;

/* A letter font that comes when the test wants it (App option "font"), in place of the one
   Windows has: { mode, asked, sent }. ready: it is there before any program of the page runs.
   late: 100 ms after the first pane is in the page, and never later than 250 ms after it was
   asked for. never: no answer. */
const LATE_FONT = '/System/Library/Fonts/Supplemental/Courier New.ttf';
const LATE = {
  ready: "(async () => { for (const weight of [400, 700]) while (!(await document.fonts.load(weight + \" 16px 'Corral Mono'\", 'x').catch(() => [])).length) await new Promise((next) => setTimeout(next, 10)); fetch('/late-go'); })();",
  late: "{ const seen = new MutationObserver(() => { if (!document.querySelector('.pane-host')) return; seen.disconnect(); setTimeout(() => fetch('/late-font'), 100); }); seen.observe(document, { childList: true, subtree: true }); }",
};
const lateCss = (css) => css.replace(/@font-face\s*{[^}]*}/g, (face) => (/font-family:\s*["']?Corral Mono/.test(face) ? face.replace(/src:[^;}]*/, () => 'src:url(/late.ttf);size-adjust:120%') : face));

/* ——— the page, and native commands that need more than the page ——— */

const native = {
  async route({ host, port, secure, timeoutMs, body }, path) {
    if (port === 9900) throw 'unsupported_route';
    try {
      const r = await fetch((secure ? 'https' : 'http') + '://' + host + ':' + port + path, { signal: AbortSignal.timeout(timeoutMs), ...(body === undefined ? {} : { method: 'POST', body, headers: { 'content-type': 'application/json' } }) });
      return { status: r.status, body: await r.text() };
    } catch { throw 'unreachable'; }
  },
  host_whoami: (a) => native.route(a, '/pair/whoami'),
  host_identify: (a) => native.route(a, '/pair/identify'),
  sightings: () => { try { return JSON.parse(readFileSync(current.env.CORRAL_NEARBY_FIXTURE, 'utf8')).sightings; } catch { return []; } },
  save: (a) => new Promise((done) => { pendingSave = { bytes: Buffer.from(a.bytes, 'base64'), done: (r) => done(r.error ? Promise.reject(r.error) : r.value) }; }),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  if (req.method === 'GET') {
    const path = join(current?.site ?? SITE, normalize('/' + decodeURIComponent(req.url.split('?')[0])).replace(/\/$/, '/index.html'));
    const font = current?.font;
    if (font && req.url === '/late-go') { res.end(); font.go(); return; }
    if (font && req.url === '/late-font') { res.end(); font.go(); return; }
    if (font && req.url === '/late.ttf') {
      font.asked ??= Date.now();
      if (font.mode === 'never') return;
      if (font.mode === 'late') await Promise.race([font.gate, real.sleep(250)]);
      font.sent ??= Date.now();
      res.writeHead(200, { 'content-type': 'font/ttf', 'cache-control': 'no-store' }).end(readFileSync(LATE_FONT));
      return;
    }
    if (font?.mode === 'ready' && extname(path) === '.js') await font.gate;
    if (font && extname(path) === '.css') { res.writeHead(200, { 'content-type': TYPES['.css'] }).end(lateCss(readFileSync(path, 'utf8'))); return; }
    if (!existsSync(path)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(readFileSync(path));
    return;
  }
  const parts = [];
  for await (const p of req) parts.push(p);
  try { const { c, a } = JSON.parse(Buffer.concat(parts)); res.end(JSON.stringify({ value: await native[c](a) })); } catch (e) { res.end(JSON.stringify({ error: String(e) })); }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
server.unref();
const ORIGIN = 'http://127.0.0.1:' + server.address().port + '/';

/* Stand-ins: no Windows dialog, permission or lock is exercised by them. */
export const desktop = {
  clipboard: () => current.eval('window.__clip'),
  setClipboard: (v) => current.eval('window.__clip = ' + JSON.stringify(v)),
  saveDialog: async (_, path = '') => {
    const ask = await real.until(() => pendingSave, 'the page to ask for a save', 8000);
    pendingSave = null;
    if (path && !held) writeFileSync(path, ask.bytes);
    ask.done(path && held ? { error: 'save_failed' } : { value: !!path });
    return { proposed: 'Corral-Pairing.png', replaced: held };
  },
  access: async () => ({ me: 'STAND-IN', closed: true, rules: [{ who: 'STAND-IN', kind: 'Allow', rights: '', inherited: false }] }),
  hold: async () => { held = true; return async () => { held = false; }; },
  network: async () => ({ udp: [], programs: [] }),
};

/** scripts: page scripts that run before the app, on every load. */
export class App extends real.App {
  constructor(o) { super({ ...o, exe: 'x' }); this.scripts = o.scripts ?? []; if (o.font) { this.font = { mode: o.font, asked: null, sent: null }; this.font.gate = new Promise((go) => { this.font.go = go; }); this.scripts = [...this.scripts, LATE[o.font] ?? '']; } current = this; }
  savedDevices() { return this.eval('window.__saved()'); }
  async start() { mkdirSync(this.profile, { recursive: true }); await this.launch(); }

  async launch() {
    if (this.debugPort === 9900) throw new Error('refusing port 9900');
    this.child = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + this.debugPort, '--user-data-dir=' + this.profile, '--window-size=1400,860', '--no-first-run', '--no-default-browser-check', '--force-device-scale-factor=' + SCALE,
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-networking', '--disable-component-update',
      '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36', 'about:blank'], { stdio: 'ignore' });
    const target = await real.until(async () => {
      try { return (await (await fetch('http://127.0.0.1:' + this.debugPort + '/json/list')).json()).find((t) => t.type === 'page'); } catch { return null; }
    }, 'Chrome', 20000);
    this.boot = new real.Cdp(target.webSocketDebuggerUrl);
    await this.boot.send('Network.enable');
    await this.boot.send('Network.setBlockedURLs', { urls: ['*:9900/*'] });
    await this.boot.send('Page.enable');
    await this.boot.send('Page.setBypassCSP', { enabled: true });
    const jsqr = needsQr() ? readFileSync(needsQr(), 'utf8') + ';' : '';
    for (const source of [jsqr + '(' + stub + ')(' + JSON.stringify(this.devices) + ',' + JSON.stringify(ORIGIN) + ')', ...this.scripts]) await this.boot.send('Page.addScriptToEvaluateOnNewDocument', { source });
    await this.boot.send('Page.navigate', { url: ORIGIN });
    await real.until(() => this.boot.send('Runtime.evaluate', { expression: "!!document.querySelector('.app-root')", returnByValue: true }).then((r) => r.result.value).catch(() => false), 'the page', 15000);
    await this.attach(target);
    if (await this.eval('document.body.innerText.includes("Cmd+") || !document.querySelector(".is-windows")')) throw new Error('the page does not think it is on Windows');
  }

  async quit() {
    if (!this.child) return;
    this.devices = await this.eval('window.__saved()').catch(() => this.devices);
    this.refused = (this.refused ?? 0) + await this.eval('window.__refused9900').catch(() => 0);
    this.boot.ws.terminate();
    this.cdp?.ws.terminate();
    const gone = once(this.child, 'exit');
    await real.sleep(600); // Chrome saves the last page storage change with a delay
    this.child.kill('SIGTERM');
    await gone;
    this.child = null;
    await real.sleep(300);
  }
  async dispose() { await this.quit(); rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

export const scratch = (name) => mkdtempSync(join(tmpdir(), 'corral-perf-' + name + '-'));

/** Only the pairing-picture checks of Stage 3 need it: npm install --no-save jsqr. */
function needsQr() { try { return createRequire(import.meta.url).resolve('jsqr'); } catch { return null; } }

/* Runs in the page before the app. */
function stub(devices, origin) {
  const WS = window.WebSocket, F = window.fetch;
  window.__refused9900 = 0;
  window.WebSocket = class extends WS { constructor(u, p) { if (new URL(u).port === '9900') { window.__refused9900 += 1; throw new Error('9900 refused'); } super(u, p); } };
  window.fetch = (u, o) => { if (!/:9900/.test(String(u?.url ?? u))) return F(u, o); window.__refused9900 += 1; return Promise.reject(new Error('9900 refused')); };
  const calls = {}; let last = 0, scan = 0;
  const node = async (c, a) => { const r = await (await F(origin, { method: 'POST', body: JSON.stringify({ c, a }) })).json(); if (r.error) throw r.error; return r.value; };
  const text = (bytes) => { let s = ''; for (const x of bytes) s += String.fromCharCode(x); return btoa(s); };
  const decode = async (bytes) => {
    if (bytes.length > 20 << 20) throw 'image_too_large';
    let map;
    try { map = await createImageBitmap(new Blob([bytes])); } catch { throw 'image_unreadable'; }
    if (map.width * map.height > 40e6) throw 'image_too_large';
    const w = map.width, h = map.height, ctx = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d');
    ctx.drawImage(map, 0, 0);
    const part = (x, n) => window.jsQR(ctx.getImageData(x, 0, n, h).data, n, h)?.data;
    return [...new Set((w >= 1.8 * h ? [part(0, w >> 1), part(w >> 1, w >> 1)] : [part(0, w)]).filter(Boolean))];
  };
  const store = { devices };
  window.__saved = () => store.devices;
  window.__clip = {};
  try { Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => window.__clip.text ?? '', writeText: async (t) => { window.__clip = { text: t }; } } }); } catch { /* kept by the browser */ }
  const invoke = async (c, a) => {
    if (c === 'plugin:store|load' || c === 'plugin:store|get_store') return 1;
    if (c === 'plugin:store|get') return [store[a.key] ?? null, a.key in store];
    if (c === 'plugin:store|set') { store[a.key] = a.value; return null; }
    if (c === 'host_whoami' || c === 'host_identify') return node(c, a);
    if (c === 'decode_pairing_qr') return decode(new Uint8Array(a));
    if (c === 'save_pairing_qr') return node('save', { bytes: text(new Uint8Array(a)) });
    if (c === 'start_nearby_scan') {
      const mine = ++scan; let i = 0;
      for (const { delayMs = 0, ...s } of await node('sightings', {})) setTimeout(() => { if (scan === mine) calls[a.onSighting.id]({ message: s, index: i++ }); }, delayMs + 50);
      return mine;
    }
    if (c === 'stop_nearby_scan') { if (a.scanId === scan) scan += 1; return null; }
    if (c === 'read_clipboard_files') return window.__clip.files ?? null;
    if (c === 'check_wsl_environment') return { wsl_installed: false, ubuntu_installed: false, tmux_installed: false, service_installed: false };
    if (/is_maximized|is_fullscreen/.test(c)) return false;
    if (/wsl/.test(c)) throw 'refused';
    return null;
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback: (f) => { calls[++last] = f; return last; }, unregisterCallback() {}, convertFileSrc: (x) => x, invoke,
  };
}

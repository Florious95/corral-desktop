#!/usr/bin/env node
/**
 * Old and new build in turn on one computer (shared:release/paired).
 *
 *   node e2e/perf/paired.spec.mjs --stage trace|noise|bad|pairs|kinds|flags --arms <folder with arms.json> --out <folder>
 *     [--pairs 5] [--window 60] [--actions 40] [--open 8] [--debug-port 34853]
 *
 * One --out folder holds one benchmark: pair-lab.mjs up, then the stages in this
 * order, then pair-lab.mjs down, then judge.mjs. "pairs" and "flags" refuse to
 * start before the noise floor is on disk and every bad sample was caught.
 *
 *   noise  old against old
 *   bad    late answers, another session's screen, a missing last line: each must be caught
 *   pairs  old against new, order turned every time
 *   flags  new against new without the WebView memory flag; a table of its own
 *   trace  not scored, may come first: three warm starts of each build told in order (explain.mjs),
 *          with the service's own times; a scored run never has the tracing on
 *   kinds  after noise: sessions that redraw in other ways (pair-kinds.py), old against old and
 *          old against new; judge.mjs --kinds. They exist during this stage only.
 *
 * After every start the running service must be the one its build brought, by SHA-256.
 * "disk" counts only what reached the disk, apart from "io", and only where a known
 * write was counted right on this computer (facts.disk).
 *
 * One run of a build: cold start, warm start, processor and read/write use while
 * idle, with output in view and with output only behind, then switching, coming
 * back from minimized, resizing, opening sessions, closing splits. An action is
 * over when the session's own first line can be read in its pane, and an opened
 * session must also echo typed text. A failed action stays in the results.
 *
 * --open 1 or 24: the two edge scenes, noise and pairs only, each in a folder and
 * lab of its own ("up --sessions 24"); judge.mjs --table shows them, without a verdict.
 *
 * Isolation: builds with their own identifiers and a private port, a recording
 * wsl.exe that knows one disposable distro, page-level input, window messages
 * to the app's own window only. Port 9900 is looked at (is anyone listening?)
 * and never contacted; a connection to it voids the benchmark.
 *
 * --rehearse old|new: the same code on a Mac with headless Chrome and a scripted
 * host (see chrome.mjs; PERF_SITE, and PERF_SITE_NEW for the second build). It
 * proves the gauge, not Windows; there is no WSL, no minimizing and no read/write count.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as real from '../harness.mjs';
import { explain, tell } from './explain.mjs';
import { compare } from './judge.mjs';

const { sleep, until } = real;
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const rehearse = process.argv.includes('--rehearse'), stage = arg('stage'), out = arg('out') && resolve(arg('out')), folder = arg('arms') && resolve(arg('arms'));
const count = Number(arg('pairs', '5')), windowS = Number(arg('window', '60')), actions = Number(arg('actions', '40')), debugPort = Number(arg('debug-port', '34853')), open = Number(arg('open', '8'));
const file = (n) => join(out, n + '.json');
const stop = (why) => { console.error(why); process.exit(2); };
if (!out || !['trace', 'noise', 'bad', 'pairs', 'kinds', 'flags'].includes(stage) || !(folder || rehearse) || !(count >= 1) || !(windowS >= 1) || !(actions >= 2) || ![1, 8, 24].includes(open) || (open !== 8 && !['noise', 'pairs'].includes(stage)) || !(debugPort > 1024) || debugPort === 9900) stop('usage: see the top of this file');
if (!rehearse && process.platform !== 'win32') stop('needs Windows, or --rehearse');
if (existsSync(file(stage))) stop('this folder already has ' + stage + '.json');
if (!['noise', 'trace'].includes(stage) && !existsSync(file('noise'))) stop('run --stage noise first: the floor is fixed before the new build is seen');
if (open === 8 && ['pairs', 'flags'].includes(stage) && !(existsSync(file('bad')) && JSON.parse(readFileSync(file('bad'), 'utf8')).cases.every((c) => c.red))) stop('run --stage bad first; every bad sample must be caught');
mkdirSync(out, { recursive: true });

/* ——— sessions: eight in three workbenches, two in view; the others are only listed ——— */

const name = (n) => 'PERF-' + n, range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const TABS = open === 1 ? { 'tab-a': [1] } : { 'tab-a': [1, 2], ...Object.fromEntries(range(1, Math.ceil((open - 2) / 3)).map((i) => ['tab-' + 'abcdefghi'[i], range(3 * i, Math.min(3 * i + 2, open))])) };
const FRONT = TABS['tab-a'], BEHIND = range(FRONT.length + 1, open);
const KINDS = { marked: 101, wrap: 102, stages: 103, spin: 104, deaf: 105 };
const [PAGE, TRACE] = ['./pair-page.js', './pair-trace.js'].map((f) => readFileSync(new URL(f, import.meta.url), 'utf8'));

/* ——— the real computer ——— */

class Probe {
  constructor() {
    this.child = spawn(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./pair-win.ps1', import.meta.url))], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    this.waiting = [];
    createInterface({ input: this.child.stdout }).on('line', (line) => { const r = JSON.parse(line), w = this.waiting.shift(); if (r.ok) w.resolve(r.v); else w.reject(new Error(r.error)); });
    this.child.on('exit', () => { for (const w of this.waiting) w.reject(new Error('the window probe ended')); });
  }
  ask(op, more = {}) { return new Promise((resolve_, reject) => { this.waiting.push({ resolve: resolve_, reject }); this.child.stdin.write(JSON.stringify({ op, ...more }) + '\n'); }); }
  close() { this.child.stdin.end(); }
}

/** The harness window without its refusing wsl.exe: here the recording one stands beside the app. */
class WindowsApp extends real.App {
  constructor({ arm, port, probe }) {
    super({ exe: arm.exe, bundle: arm.bundle, debugPort, profile: join(out, 'webview-' + arm.bundle), devices: [{ id: 'local', name: 'Local', url: 'ws://127.0.0.1:' + port + '/ws', token: '' }] });
    Object.assign(this, { probe, dir: dirname(arm.exe) });
  }
  async create() {
    if (!/^com\.corral\.desktop\.test\.perf(old|new|flags)$/.test(this.bundle)) throw new Error('not a test build');
    if (!/^corral-perf-/m.test(readFileSync(join(this.dir, 'wsl-proxy.txt'), 'utf8')) || !existsSync(join(this.dir, 'wsl.exe'))) throw new Error('no recording wsl.exe beside the app');
    for (const path of [...this.data, this.profile]) if (existsSync(path)) throw new Error('profile already exists: ' + path);
    this.owned = true;
    rmSync(join(this.dir, 'service-trace.txt'), { force: true });
    if (stage === 'trace') writeFileSync(join(this.dir, 'trace.on'), ''); else rmSync(join(this.dir, 'trace.on'), { force: true });
    for (const path of [this.data[0], this.profile]) mkdirSync(path, { recursive: true });
    writeFileSync(join(this.data[0], 'devices.json'), JSON.stringify({ devices: this.devices }));
  }
  async launch() {
    if (await fetch('http://127.0.0.1:' + debugPort + '/json/list').catch(() => null)) throw new Error('the debug port is taken');
    const spawned = Date.now();
    this.child = spawn(this.exe, [], { cwd: this.dir, stdio: 'ignore', env: { ...process.env, PATH: this.dir + ';' + process.env.SystemRoot + '\\System32', WEBVIEW2_USER_DATA_FOLDER: this.profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + debugPort + ' --remote-debugging-address=127.0.0.1 --disable-backgrounding-occluded-windows --disable-renderer-backgrounding' } });
    this.target = null;
    for (const end = Date.now() + 25000; !this.target && Date.now() < end; await sleep(20)) {
      if (this.child.exitCode !== null) throw new Error('the app exited early');
      this.target = await fetch('http://127.0.0.1:' + debugPort + '/json/list').then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(t.url))).catch(() => null);
    }
    if (!this.target) throw new Error('no app window');
    await this.attach(this.target);
    return spawned;
  }
  /** Without the network domain: it would copy every byte of output to the gauge. */
  async attach(target) {
    this.cdp = new real.Cdp(target.webSocketDebuggerUrl);
    this.cdp.listeners.set('Runtime.exceptionThrown', ({ exceptionDetails: e }) => this.errors.push(e.exception?.description ?? e.text));
    if (stage === 'trace') await this.eval(TRACE);
    for (const domain of ['Runtime.enable', 'Page.enable']) await this.cdp.send(domain);
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }); // the desktop may be locked
    await until(() => this.eval("!!document.querySelector('.app-root')"), 'the app shell', 15000);
  }
  detach() { this.cdp.ws.terminate(); }
  async tree() { return this.probe.ask('tree', { pid: this.child.pid }); }
  async size() { this.scale ??= await this.probe.ask('dpi', { pid: this.child.pid }) / 96; return this.scale; }
  async resize(w, h) { const s = await this.size(); return this.probe.ask('resize', { pid: this.child.pid, w: Math.round(w * s), h: Math.round(h * s), steps: 20 }); }
  async minimize() { if (!await this.probe.ask('minimize', { pid: this.child.pid })) throw new Error('the window did not minimize'); }
  async restore() { if (!await this.probe.ask('restore', { pid: this.child.pid })) throw new Error('the window did not come back'); }
  /** The service's own times since a point. */
  served(from = 0) { const path = join(this.dir, 'service-trace.txt'); return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').slice(from) : []; }
  /** Kinds and times of the wsl.exe calls since a point. */
  ledger(from = 0) { const path = join(this.dir, 'wsl-ledger.txt'); return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').slice(from).map((l) => { const [at, kind, event] = l.split(' '); return { at: Number(at), kind, event }; }) : []; }
}

/* ——— the rehearsal: headless Chrome and a scripted host ——— */

async function rehearsal() {
  const chrome = await import('./chrome.mjs');
  const HOST = 34855, folderOf = (n) => '/srv/perf-' + ((n - 1) % 3 + 1);
  class Lab extends real.Host {
    did = new Map();
    constructor() {
      super({ id: 'local', name: 'Local', port: HOST, sessions: [...range(1, Math.max(12, open)), ...(stage === 'kinds' ? Object.values(KINDS) : [])].map((n) => real.session(n, name(n), folderOf(n))) });
      this.shown = new Map(); this.tail = new Map(); this.typed = [];
      this.screen = (s, rows, cols) => {
        const kind = Object.keys(KINDS).find((k) => name(KINDS[k]) === s.name), size = kind === 'deaf' ? '40x120' : rows + 'x' + cols;
        return '\x1b[2J\x1b[H' + (this.shown.get(s.name) ?? s.name) + ' ' + size + '\r\n' + (this.tail.get(s.name) ?? '') + (kind ? 'end ' + size + '\r\n' : '') + '$ ';
      };
    }
    reply(conn, type, p) { super.reply(conn, type, p); if (type === 'input' && p.text) this.output(p.ref, p.text); }
    async refs() { return Object.fromEntries(this.sessions.map((s) => [s.name, s.ref])); }
    async cold() {}
    async service() { return null; }
    async digest() { return null; }
    async kinds() {}
    async leaked() { return false; }
    async burst(names, serial, lines, rate, { ahead = 0, keep = true } = {}) {
      const start = Date.now() + ahead * 1000;
      const all = names.map((n) => this.named(n));
      (async () => {
        for (let i = 1; i <= lines; i += 1) { await sleep(Math.max(0, start + i / rate * 1000 - Date.now())); for (const s of all) this.output(s.ref, s.name + ' out ' + serial + ' ' + i + ' ' + 'x'.repeat(60) + '\r\n'); }
        for (const s of all) { this.tail.set(s.name, keep ? 'done ' + serial + ' ' + lines + '\r\n' : ''); this.repaint(s.ref); this.did.set(s.name, [serial, lines]); }
      })();
      return start;
    }
    async volume(names, serial) { return names.reduce((sum, n) => sum + (this.did.get(n)?.[0] === serial ? this.did.get(n)[1] : 0), 0); }
    async pretend(n, other) { this.shown.set(n, other); this.repaint(this.named(n).ref); }
  }
  const lab = new Lab();
  await lab.start();
  class Rehearsed extends chrome.App {
    constructor({ arm }) { super({ debugPort, bundle: 'x', profile: join(out, 'chrome-' + arm.bundle), devices: [lab.device], scripts: stage === 'trace' ? [TRACE] : [] }); this.site = arm.site; }
    async create() { mkdirSync(this.profile, { recursive: true }); }
    async launch() { const spawned = Date.now(); await super.launch(); await this.view({ width: 1400, height: 860, density: 2 }); return spawned; }
    detach() {}
    async tree() {
      const all = spawnSync('ps', ['-axo', 'pid=,ppid=,time=,rss='], { encoding: 'utf8' }).stdout.trim().split('\n').map((l) => l.trim().split(/\s+/));
      const ids = new Set([String(this.child.pid)]);
      for (let grew = true; grew;) { grew = false; for (const [pid, parent] of all) if (ids.has(parent) && !ids.has(pid)) { ids.add(pid); grew = true; } }
      const mine = all.filter(([pid]) => ids.has(pid)), ms = (t) => t.split(':').reduce((sum, x) => sum * 60 + Number(x), 0) * 1000;
      return { at: Date.now(), count: mine.length, cpu: mine.reduce((s, p) => s + ms(p[2]), 0), io: null, memory: mine.reduce((s, p) => s + Number(p[3]) * 1024, 0), reached9900: 0, browser: null };
    }
    async resize(w, h) { const from = this.now ?? [1400, 860]; for (let i = 1; i <= 20; i += 1) { await this.view({ width: Math.round(from[0] + (w - from[0]) * i / 20), height: Math.round(from[1] + (h - from[1]) * i / 20), density: 2 }); await sleep(15); } this.now = [w, h]; return Date.now(); }
    ledger() { return null; }
    served() { return []; }
  }
  const site = process.env.PERF_SITE;
  return { lab, App: Rehearsed, arms: { old: { commit: 'rehearsal', bundle: 'old', site }, new: { commit: 'rehearsal', bundle: 'new', site: process.env.PERF_SITE_NEW ?? site }, flags: { commit: 'rehearsal', bundle: 'flags', site: process.env.PERF_SITE_NEW ?? site } }, facts: { rehearsal: true, node: process.version }, close: () => lab.stop() };
}

async function computer() {
  const { WslLab } = await import('./pair-lab.mjs');
  const plan = JSON.parse(readFileSync(join(folder, 'arms.json'), 'utf8')), lab = new WslLab(out), probe = new Probe();
  if (Object.values(plan.arms).some((a) => !a.exe)) stop('the builds are not finished');
  const facts = { ...await probe.ask('facts'), node: process.version, port: plan.port, disk: { app: await probe.ask('disk-check', { path: join(out, 'disk-check.bin') }), service: await lab.diskCheck() } };
  return { lab, disk: facts.disk, App: WindowsApp, arms: plan.arms, port: plan.port, probe, facts, close: () => probe.close() };
}

/* ——— one run of one build ——— */

let serial = 0;
async function run(world, armName, fault = null) {
  const { lab, App } = world, arm = world.arms[armName];
  const app = new App({ arm, port: world.port, probe: world.probe });
  const r = { arm: armName, startedAt: new Date().toISOString(), samples: {}, failures: [], late: false, reached9900: false, launches: null, volume: 0, memory: 0, notes: {} };
  const add = (id, value) => { (r.samples[id] ??= []).push(Math.round(value * 10) / 10); };
  const fail = (action, why) => { r.failures.push({ action, why }); console.log('  failed: ' + action + ': ' + why); };
  let refs;
  const uid = (n) => 'local::' + refs[name(n)], target = (n) => ({ uid: uid(n), name: name(n) });
  const page = (what, ...args) => app.eval('window.__pair.' + what + '(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
  const ready = () => app.eval(PAGE);
  /** One action: the gauge first, then the act, then what the gauge saw. */
  async function act(id, watch, act_, since) {
    try {
      const seen = page(...watch);
      await sleep(30);
      const from = await act_();
      const got = await seen;
      if (got.wrong) fail(id, 'another session in the pane');
      if (!got.t) { fail(id, 'the content did not come: ' + JSON.stringify(got.seen ?? got)); return null; }
      got.from = from ?? (await app.eval('window.__pair.at'))[since];
      add(id, got.t - got.from);
      if (got.steps) (r.notes[id] ??= []).push(got.steps.map(([t, ...sizes]) => [t - Math.round(got.stopped), ...sizes].join(' ')));
      return got;
    } catch (error) { fail(id, error.message); return null; }
  }
  async function start(id) {
    const from = app.ledger()?.length, spawned = await app.launch();
    await ready();
    if ((await Promise.all(FRONT.map((n) => page('read', target(n))))).every((x) => x.size)) r.late = r.notes.late = true;
    let got = null;
    for (const end = Date.now() + 60000; !got?.t && Date.now() < end;) got = await page('watch', FRONT.map(target), 8000);
    if (!got?.t) throw new Error(id + ': the first screen never came');
    if (got.wrong) fail(id, 'another session in the pane');
    add(id, got.t - spawned);
    const typed = await echo(1);
    if (typed && id === 'launch.warm') add('echo.warm', typed.t - typed.from);
    await sleep(3000); // whatever the start still does belongs to the start
    await own();
    return from === undefined ? null : app.ledger(from).filter((l) => l.event === 'call');
  }
  /** The service that answers must be the one this build brought. */
  async function own() { const got = await lab.digest(); if (arm.service && got !== arm.service) throw new Error('another service is running: ' + got); }
  async function echo(n) {
    const word = 'zq' + ++serial;
    await app.eval("[...document.querySelectorAll('.pane-host')].find((x) => x.dataset.paneUid === " + JSON.stringify(uid(n)) + ").querySelector('.xterm-helper-textarea').focus()");
    return act('echo', ['watch', [{ ...target(n), text: word }], 5000], () => app.insert(word).then(() => null), 'input');
  }
  const point = (css) => until(() => app.eval("(() => { const el = " + css + "; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return b.width ? { x: b.left + Math.min(60, b.width / 2), y: b.top + b.height / 2 } : null; })()"), 'something to click');
  // The random wait keeps presses out of step with the display, or a whole run would sit on the same side of a frame.
  const press = async (p) => { await app.move(p); await sleep(60 + Math.random() * 34); await app.press(p); return null; };
  const tabAt = (id) => point("document.querySelector('.tb-tab[data-tab-uid=\"" + id + "\"]')");
  const go = async (id, tab) => { const p = await tabAt(tab); await app.move(p); return act(id, ['watch', TABS[tab].map(target)], () => press(p), 'pointerdown'); };
  const totals = async () => { const t = await app.tree(); r.memory = Math.max(r.memory, t.memory); r.reached9900 ||= t.reached9900 > 0; r.notes.browser ??= t.browser; return { ...t, service: await lab.service(), served: world.disk?.service ? await lab.disk() : null }; };

  /** Processor time and bytes over the window, with the debugger gone. */
  async function load(id, busy) {
    const mine = ++serial, rate = 25, lines = windowS * rate;
    if (busy.length) await lab.burst(busy.map(name), mine, lines, rate, { ahead: busy.length * 0.4 + 2, keep: fault !== 'drop' });
    app.detach();
    await sleep(busy.length ? busy.length * 400 + 500 : 500);
    const a = await totals();
    await sleep(windowS * 1000 + (busy.length ? 2500 : 0));
    const b = await totals();
    if (!rehearse) { await app.attach(app.target); await ready(); }
    add('cpu.' + id, b.cpu - a.cpu);
    if (id === 'background' && a.service) { add('cpu.service', b.service.cpu - a.service.cpu); add('io.service', b.service.io - a.service.io); }
    if (!busy.length) return;
    r.volume += await lab.volume(busy.map(name), mine);
    r.notes.done = 'done ' + mine + ' ' + lines;
    if (busy === FRONT) await finished(FRONT);
  }
  async function finished(list) {
    for (const n of list) {
      const ok = await until(async () => (await page('read', target(n))).lines.includes(r.notes.done), 'the last line', 3000).catch(() => false);
      if (!ok) fail('output', 'the last line is missing');
    }
  }

  /** Three warm starts, watched from inside. Between the two words the pane is quiet, so the first word's extra wait is the queue. */
  async function traced() {
    r.traces = [];
    await lab.cold();
    await start('launch.cold');
    await app.quit();
    for (let i = 0; i < 3; i += 1) {
      const from = app.served().length;
      await start('launch.warm');
      await sleep(5000);
      await echo(1);
      await sleep(500);
      const events = await app.eval('window.__trace.events'), lines = app.served(from), told = explain(events, lines);
      r.traces.push({ told, events, lines });
      console.log(armName + ', warm start ' + (i + 1) + '\n' + tell(told));
      await app.quit();
    }
    return r;
  }
  async function kinds() {
    const both = async (first, last, act_, since, n) => { const got = await act(first, ['finish', target(n)], act_, since); if (got) add(last, got.final - got.from); };
    await start('launch.warm');
    await app.resize(1400, 860);
    await sleep(1200);
    for (const [kind, n] of Object.entries(KINDS)) {
      const p = await listed(n);
      await sleep(600);
      await both(kind + '.open', kind + '.opened', () => press(p), 'pointerdown', n);
      for (let i = 0; i < 4; i += 1) {
        const [w, h] = i % 2 ? [1400, 860] : [1200, 760];
        await sleep(400);
        if (kind !== 'deaf') { await both(kind + '.resize', kind + '.resized', () => app.resize(w, h), null, n); continue; }
        await app.resize(w, h); // it says nothing new: its picture must only not be lost
        await sleep(1500);
        const seen = await page('read', target(n));
        if (!seen.size || seen.wrong) fail(kind, 'the picture was lost after a new size');
      }
    }
    return r;
  }
  async function listed(n) {
    await press(await point("document.querySelector('.spaces-row[data-space-key=\"all\"]')")); // the list follows the folder in view
    await sleep(300);
    return point("[...document.querySelectorAll('.agents-row')].find((x) => x.dataset.agentKey === " + JSON.stringify(uid(n)) + ')');
  }

  try {
    if (stage === 'kinds') await lab.kinds(true);
    refs = await lab.refs();
    await app.create();
    // The layout goes in through the page's own storage, before the measured starts.
    const leaf = (n) => ({ kind: 'leaf', uid: uid(n) }), split = (axis, first, second) => ({ kind: 'split', axis, ratio: 0.5, first, second });
    const tab = (id, first, root) => ({ id, uid: id, name: id, isCustomTitle: true, pinned: false, isBlank: false, isImplicitBlank: false, activeUid: uid(first), root });
    const layout = JSON.stringify({ version: 2, activeTabId: 'tab-a', tabs: Object.entries(TABS).map(([id, [x, y, z]]) => tab(id, x, !y ? leaf(x) : split('x', leaf(x), !z ? leaf(y) : split(id === 'tab-b' ? 'y' : 'x', leaf(y), leaf(z))))) });
    await app.launch();
    const { identifier } = await app.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('corral.workspace.v2', " + JSON.stringify(layout) + ')' });
    await app.cdp.send('Page.reload');
    await sleep(1000);
    await until(() => ready().catch(() => false), 'the page after its reload', 15000);
    let first = null;
    for (const end = Date.now() + 90000; !first?.t && Date.now() < end;) first = await page('watch', FRONT.map(target), 8000);
    if (!first?.t) throw new Error('the prepared layout never came up');
    await app.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    await sleep(1500);
    await own();
    await app.quit();

    if (stage === 'trace') return await traced();
    if (stage === 'kinds') return await kinds();
    if (!fault) { await lab.cold(); await start('launch.cold'); await app.quit(); }
    const calls = await start('launch.warm');
    if (calls) { r.launches = calls.length; r.notes.calls = calls.map((c) => c.kind); }
    if (fault === 'slow') await page('slow', 150);
    const before = await totals();
    if (!fault) await load('idle', []);
    if (!fault || fault === 'drop') await load('foreground', FRONT);
    if (!fault && BEHIND.length) await load('background', BEHIND);
    if (fault === 'pretend') await lab.pretend(name(3), name(6));

    // The first showing of each workbench is a sample of its own kind; the rest are switches between shown ones.
    const order = Object.keys(TABS);
    for (const id of order.slice(1)) { await go('first', id); if (!fault) await finished(TABS[id]); }
    if (fault !== 'drop' && order.length > 1) for (let i = 0; i < actions; i += 1) { await go('switch', order[i % order.length]); await sleep(250); }
    if (order.length > 1 && (await page('read', target(1))).shown !== true) await go('switch', 'tab-a');
    if (!fault) {
      // Not timed: WebView2 never tells the page that the window is minimized, so the page cannot see it come back.
      if (app.minimize) for (let i = 0; i < 5; i += 1) { await app.minimize(); await sleep(700); await app.restore(); await sleep(300); if (!(await Promise.all(FRONT.map((n) => page('read', target(n))))).every((x) => x.size && !x.wrong)) fail('return', 'wrong content after coming back'); }
      await app.resize(1400, 860);
      await sleep(1200);
      for (let i = 0; i < actions; i += 1) { const [w, h] = i % 2 ? [1400, 860] : [1200, 760]; await act('resize', ['settle', FRONT.map(target), 8000], () => app.resize(w, h)); await sleep(150); }
      if (open === 8) for (const n of range(9, Math.min(12, Object.keys(refs).length))) {
        const p = await listed(n);
        await sleep(600); // two openings must not count as a double click
        await act('open.new', ['watch', [target(n)]], () => press(p), 'pointerdown');
        await echo(n);
      }
      if (open === 8) for (const [id, close, rest] of [['tab-c', 8, [7]], ['tab-b', 5, [4]]]) {
        await go('switch', id);
        await sleep(400);
        const p = await point("[...document.querySelectorAll('.pane-host')].find((x) => x.dataset.paneUid === " + JSON.stringify(uid(close)) + ").querySelector('.pane-close-btn')");
        await act('split', ['settle', rest.map(target)], () => press(p), 'pointerdown');
      }
      const after = await totals();
      if (after.io !== null) add('io.app', after.io - before.io);
      if (world.disk?.app && !before.disk?.missing && after.disk && !after.disk.missing) for (const k of ['read', 'write']) add('disk.app.' + k, after.disk[k] - before.disk[k]);
      if (before.served && after.served) for (const k of ['read', 'write']) add('disk.service.' + k, after.served[k] - before.served[k]);
      if (before.ids) r.notes.endedProcesses = before.ids.filter((id) => !after.ids.includes(id)).length; // what they did is missing from every total
    }
    if (app.errors.length) fail('page', app.errors[0].slice(0, 200));
  } catch (error) { fail('run', error.message); } finally {
    if (stage === 'kinds') await lab.kinds(false);
    r.calls = app.ledger();
    await app.dispose().catch((e) => fail('clean-up', e.message));
    if (app.profile) rmSync(app.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  return r;
}

/* ——— stages ——— */

const world = rehearse ? await rehearsal() : await computer();
const result = { stage, facts: world.facts, commits: Object.fromEntries(Object.entries(world.arms).map(([k, a]) => [k, a.commit])), exes: Object.fromEntries(Object.entries(world.arms).map(([k, a]) => [k, a.sha256 ?? null])), window: windowS, actions, startedAt: new Date().toISOString() };
const say = (n, r) => console.log(n + ' ' + r.arm + ': ' + Object.entries(r.samples).map(([k, v]) => k + ' ' + v.length + 'x' + Math.round([...v].sort((a, b) => a - b)[v.length >> 1])).join(', ') + (r.failures.length ? ' · FAILURES ' + r.failures.length : ''));
let code = 0;
try {
  if (stage === 'trace') {
    result.runs = [await run(world, 'old'), await run(world, 'new')];
    if (result.runs.some((x) => x.failures.length)) code = 1;
  } else if (stage === 'kinds') {
    for (const [set, other] of [['noise', 'old'], ['pairs', 'new']]) {
      result[set] = [];
      for (let n = 1; n <= count; n += 1) {
        const turned = n % 2 === 0, one = await run(world, turned ? other : 'old'), two = await run(world, turned ? 'old' : other);
        const pair = { n, turned, a: turned ? two : one, b: turned ? one : two };
        say(n, pair.a); say(n, pair.b);
        if ([pair.a, pair.b].some((x) => x.failures.length)) code = 1;
        result[set].push(pair);
        writeFileSync(join(out, stage + '.partial.json'), JSON.stringify(result));
      }
    }
  } else if (stage === 'bad') {
    const clean = await run(world, 'old', 'none'), noise = JSON.parse(readFileSync(file('noise'), 'utf8')).pairs;
    result.cases = [];
    for (const [fault, caught] of [
      ['slow', (r) => compare(noise, [{ a: clean, b: r }]).some((x) => x.id === 'switch' && x.stat === 'mean' && x.verdict === 'worse')],
      ['pretend', (r) => r.failures.some((f) => /another session/.test(f.why))],
      ['drop', (r) => r.failures.some((f) => /last line/.test(f.why))],
    ]) { const r = await run(world, 'old', fault); if (fault === 'pretend') await world.lab.pretend(name(3), name(3)); say(fault, r); result.cases.push({ name: fault, red: caught(r), run: r }); }
    result.cases.push({ name: 'nothing wrong', red: clean.failures.length === 0, run: clean }); // the gauge must not cry wolf
    for (const c of result.cases) { console.log((c.red ? 'PASS ' : 'FAIL ') + c.name); if (!c.red) code = 1; }
  } else {
    const [a, b] = { noise: ['old', 'old'], pairs: ['old', 'new'], flags: ['new', 'flags'] }[stage];
    result.pairs = []; result.redone = [];
    for (let n = 1, tries = 0; n <= count;) {
      const turned = n % 2 === 0, one = await run(world, turned ? b : a), two = await run(world, turned ? a : b);
      const pair = { n, turned, a: turned ? two : one, b: turned ? one : two };
      say(n, pair.a); say(n, pair.b);
      if (pair.a.volume !== pair.b.volume && !pair.a.failures.length && !pair.b.failures.length && ++tries <= 3) { result.redone.push(pair); console.log('different output, pair ' + n + ' again'); continue; }
      result.pairs.push(pair); n += 1;
      writeFileSync(join(out, stage + '.partial.json'), JSON.stringify(result)); // a sleeping computer must not cost the finished pairs
    }
    const failures = result.pairs.flatMap((p) => [...p.a.failures, ...p.b.failures]);
    if (failures.length) code = 1;
  }
  result.finishedAt = new Date().toISOString();
  const texts = JSON.stringify(result);
  if (await world.lab.leaked([texts])) throw new Error('the pairing token is in the results; nothing written');
  writeFileSync(file(stage), JSON.stringify(result, null, 1) + '\n');
  rmSync(join(out, stage + '.partial.json'), { force: true });
} finally { await world.close(); }
process.exit(code);

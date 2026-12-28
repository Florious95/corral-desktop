#!/usr/bin/env node
/**
 * The audit fixes of 2026-12-27 in the real Windows window (win:diff/draw/presence_grid,
 * shared:device/entry-form, shared:wsl/handover).
 *
 *   node e2e/audit-fix-w1.spec.mjs --arms <folder built by perf/pair-prep.mjs> --arm old|new --out <new folder>
 *     [--only phone,loopback,tunnel] [--debug-port 34153] [--host-port 39901]
 *
 *   phone     RC-0237: a scripted phone and the desktop on one session of the shipped service: every line that
 *             is printed can be read on the desktop, whoever came first, and what is typed there shows
 *   loopback  RC-1341, RC-1342: two tunnels registered beside Local, a lost connection, a restart, and the
 *             service stopped while a tunnel is online: Local comes back, each host only gets its own token
 *   tunnel    RC-1342: the only saved device has the id "local" and is a tunnel: Local is added beside it
 *
 * Arm "old" is the build before the fixes: it has to fail. Before this, pair-lab.mjs up; after it, down.
 *
 * Isolation: a build with its own identifier and a private service port (pair-prep.mjs refuses one that still
 * dials 9900), the recording wsl.exe that knows the disposable distro only, page-level input, a throwaway
 * profile. The tunnels are scripted hosts on 127.0.0.1, at --host-port and the one after it. Tokens are never
 * printed or saved: the receipt has their owner's name.
 *
 * Exit 0: all passed. 1: a check failed. 2: wrong usage or unsafe environment.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import WebSocket from 'ws';
import { App, Host, Receipt, expect, session, sleep, until } from './harness.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const folder = arg('arms') && resolve(arg('arms')), out = arg('out') && resolve(arg('out')), name = arg('arm');
const debugPort = Number(arg('debug-port', '34153')), hostPort = Number(arg('host-port', '39901')), only = arg('only', 'phone,loopback,tunnel').split(',');
const stop = (why) => { console.error(why); process.exit(2); };
if (!folder || !out || !['old', 'new'].includes(name) || only.some((c) => !['phone', 'loopback', 'tunnel'].includes(c))) stop('usage: see the top of this file');
if (process.platform !== 'win32') stop('the real window needs Windows');
if (existsSync(out)) stop('--out must be a new folder');
const plan = JSON.parse(readFileSync(join(folder, 'arms.json'), 'utf8')), arm = plan.arms[name], ports = { a: hostPort, b: hostPort + 1 };
if (!arm?.exe || createHash('sha256').update(readFileSync(arm.exe)).digest('hex') !== arm.sha256) stop('not the program pair-prep.mjs built');
if (!/^com\.corral\.desktop\.test\.perf(old|new)$/.test(arm.bundle) || !/^corral-perf-/.test(plan.distro)) stop('not a test build');
if (new Set([9900, plan.port, debugPort, ports.a, ports.b]).size < 5) stop('the ports must differ, and none may be 9900');
const dir = dirname(arm.exe);
if (!existsSync(join(dir, 'wsl.exe')) || readFileSync(join(dir, 'wsl-proxy.txt'), 'utf8').split('\n')[1]?.trim() !== plan.distro) stop('no recording wsl.exe beside the app');
mkdirSync(out, { recursive: true });
const receipt = new Receipt({ arm: name, commit: arm.commit, exe: arm.sha256, port: plan.port });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ——— the disposable distro ——— */

function distro(user, ...command) {
  const run = spawnSync(join(process.env.SystemRoot, 'System32', 'wsl.exe'), ['-d', plan.distro, '-u', user, '--cd', '/', '--exec', ...command], { encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, WSL_UTF8: '1' } });
  if (run.status !== 0) throw new Error('the distro refused ' + command.slice(0, 3).join(' '));
  return run.stdout.trim();
}
const lab = (...args) => distro('root', 'bash', '/opt/perf/pair-distro.sh', ...args.map(String));
const serviceToken = () => distro('perf', 'sh', '-c', 'cat "$HOME/.config/corral/token"');

/** A phone as the service sees one. */
class Phone {
  constructor(token) { this.token = token; this.text = ''; }
  async watch(ref) {
    this.ws = new WebSocket('ws://127.0.0.1:' + plan.port + '/ws');
    this.ws.on('error', () => {});
    this.ws.on('message', (raw, binary) => {
      if (binary) this.text += raw.subarray(5 + raw[4]).toString('utf8');
      else if (JSON.parse(String(raw)).payload?.ok) this.ready = true;
    });
    await until(() => this.ws.readyState === 1, 'the service to answer the phone', 8000);
    this.send('auth', { token: this.token });
    await until(() => this.ready, 'the phone to be let in', 8000);
    this.send('subscribe', { ref, rows: 44, cols: 46, client_type: 'mobile' });
    await until(() => this.text, 'the picture on the phone', 8000);
  }
  send(type, payload) { this.ws.send(JSON.stringify({ v: 1, type, payload })); }
  leave() { this.ws?.terminate(); }
}

/* ——— the window ——— */

const PROBE = String.raw`(() => {
  const view = (uid) => {
    const host = [...document.querySelectorAll('.pane-host')].find((el) => el.dataset.paneUid === uid)?.querySelector('.terminalpane-host');
    for (let f = host?.[Object.keys(host).find((k) => k.startsWith('__reactFiber$'))]; f; f = f.return)
      for (let h = f.memoizedState; h && typeof h === 'object' && 'next' in h; h = h.next) if (h.memoizedState?.current?.term?.getSelection) return h.memoizedState.current.term;
    return null;
  };
  window.__audit = {
    screen: (uid) => { const t = view(uid), b = t?.buffer.active; return b ? Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) ?? '').join('') : null; },
    devices: () => [...document.querySelectorAll('.dp-row')].filter((el) => el.querySelector('.dp-name-text')).map((el) => ({ name: el.querySelector('.dp-name-text').textContent, online: !!el.querySelector('.dp-dot-on') })),
  };
  return true;
})()`;

/** The harness window, but WSL works here: through the recording wsl.exe, in the disposable distro. */
class Window extends App {
  async start() {
    for (const path of [...this.data, this.profile]) if (existsSync(path)) throw new Error('profile already exists: ' + path);
    this.owned = true;
    for (const path of [this.data[0], this.profile]) mkdirSync(path, { recursive: true });
    writeFileSync(join(this.data[0], 'devices.json'), JSON.stringify({ devices: this.devices }));
    await this.launch();
  }
  async launch() {
    const pages = () => fetch('http://127.0.0.1:' + debugPort + '/json/list').then((r) => r.json()).catch(() => null);
    if (await pages()) throw new Error('the debug port is taken');
    this.child = spawn(this.exe, [], { cwd: dir, stdio: 'ignore', env: {
      ...process.env, PATH: dir + ';' + process.env.SystemRoot + '\\System32', WEBVIEW2_USER_DATA_FOLDER: this.profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + debugPort + ' --remote-debugging-address=127.0.0.1 --disable-backgrounding-occluded-windows --disable-renderer-backgrounding',
    } });
    await this.attach(await until(async () => {
      if (this.child.exitCode !== null) throw new Error('the app exited early: ' + this.child.exitCode);
      return (await pages())?.find((t) => t.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(t.url));
    }, 'the app window', 25000));
    this.asked = [];
    this.cdp.listeners.set('Network.webSocketFrameSent', ({ response }) => {
      if (response.opcode !== 1) return;
      const { type, payload } = JSON.parse(response.payloadData);
      if (['subscribe', 'resize'].includes(type)) this.asked.push({ ref: payload.ref, size: payload.cols + 'x' + payload.rows });
    });
    await this.eval(PROBE);
  }
  screen(uid) { return this.eval('window.__audit.screen(' + JSON.stringify(uid) + ')'); }
  async card() {
    await this.click({ css: '.sidebar-devices' });
    await until(() => this.call('has', '.dp'), 'the device card');
  }
  /** What the device card says; it is closed again. */
  async devicesShown() {
    await this.card();
    const shown = await this.eval('window.__audit.devices()');
    await this.escape();
    if (await this.call('has', '.dp')) await this.press({ x: 700, y: 400 });
    return shown;
  }
  online(...names) { return until(async () => { const shown = await this.devicesShown(); return names.every((n) => shown.some((d) => d.name === n && d.online)) && shown; }, names.join(', ') + ' to be online', 120000); }
  async register(label, url, token) {
    await this.card();
    await this.click({ css: '.dp-add:not(.dp-pair)' });
    await until(() => this.call('has', '#add-url'), 'the form');
    for (const [css, value] of [['#add-name', label], ['#add-url', url], ['#add-token', token]]) { await this.click({ css }); await this.insert(value); }
    await this.click({ css: '.chr-btn-primary', text: '添加' });
    await until(async () => !(await this.call('has', '#add-url')), 'the form to close');
  }
}

/* ——— the cases ——— */

let serial = Math.floor(Date.now() / 1000) % 100000;
/** The session prints sixteen lines in eight seconds: the ones that never showed on the desktop. */
async function lost(app, title, uid) {
  const n = ++serial, waiting = new Set(Array.from({ length: 16 }, (_, i) => title + ' out ' + n + ' ' + (i + 1) + ' '));
  lab('order', title, ['burst', n, (Date.now() / 1000 + 1).toFixed(3), 16, 2, 1].join(' '));
  for (const end = Date.now() + 14000; waiting.size && Date.now() < end; await sleep(100)) {
    const text = await app.screen(uid) ?? '';
    for (const line of waiting) if (text.includes(line)) waiting.delete(line);
  }
  return [...waiting];
}

async function phone({ app, step }) {
  await until(async () => (await app.rows()).length > 0, 'the sessions of the service', 120000);
  const refs = Object.fromEntries(lab('refs').split('\n').map((l) => l.trim().split(' ')).map(([s, socket, pane]) => [s.replace('perf', 'PERF'), socket + '\x1f' + pane]));
  const token = serviceToken(), uid = (title) => 'local::' + refs[title];
  const shows = async (title) => { const missing = await lost(app, title, uid(title)); return expect(missing.length === 0, 'lines the desktop never showed', missing); };
  const sizes = (title, from) => app.asked.slice(from).filter((x) => x.ref === refs[title]).map((x) => x.size);
  for (const [title, first] of [['PERF-1', 'the desktop'], ['PERF-2', 'the phone']]) {
    const guest = new Phone(token), when = first + ' came first';
    try {
      let from = app.asked.length;
      if (first === 'the phone') { await guest.watch(refs[title]); await sleep(1500); }
      await app.openTab(uid(title));
      await sleep(2500);
      if (first === 'the desktop') {
        await step(when + ' · alone, every line shows', () => shows(title));
        from = app.asked.length;
        await guest.watch(refs[title]);
        await sleep(2500);
        await step(when + ' · the desktop asks once for the size of the phone', async () => expect(same(sizes(title, from), ['46x44']), 'asked for', sizes(title, from)));
      } else await step(when + ' · the desktop ends at the size of the phone', async () => expect(sizes(title, from).at(-1) === '46x44' && sizes(title, from).filter((s) => s === '46x44').length === 1, 'asked for', sizes(title, from)));
      await step(when + ' · with the phone, every line shows', () => shows(title));
      await app.shot(join(out, 'phone-' + title + '.png'));
      await step(when + ' · what is typed shows on both', async () => {
        guest.text = '';
        await app.click({ pane: uid(title) });
        await app.type('zq7');
        const seen = await until(async () => (await app.screen(uid(title)))?.includes('zq7') && guest.text.includes('q'), 'the typed text', 5000).catch(() => false);
        return expect(seen, 'typed zq7', { desktop: (await app.screen(uid(title)))?.includes('zq7') ?? null, phone: guest.text.includes('q') });
      });
      await step(when + ' · in another tab and back, every line shows', async () => {
        const from = app.asked.length, { id } = (await app.tabs()).at(-1);
        await app.click({ tab: (await app.tabs())[0].id });
        await sleep(2000);
        await app.click({ tab: id });
        await sleep(1500);
        await shows(title);
        return expect(sizes(title, from).every((s) => s === '46x44'), 'asked for', sizes(title, from));
      });
      from = app.asked.length;
      guest.leave();
      await sleep(2500);
      await step(when + ' · the phone leaves: the desktop takes its own size back once', async () => { const asked = sizes(title, from); return expect(asked.length === 1 && asked[0] !== '46x44', 'asked for', asked); });
      await step(when + ' · the phone has left, every line shows', () => shows(title));
    } finally { guest.leave(); }
  }
}

const serviceUrl = 'ws://127.0.0.1:' + plan.port + '/ws';
const tunnel = (id, label) => new Host({ id, name: label, port: ports[id], token: 'e2e-token-of-' + id, sessions: [session(1, 'behind-' + id, '/srv/' + id)] });
/** The devices on disk, each token by the name of its owner. */
const saved = async (app, owners) => (await app.savedDevices()).map((d) => ({ name: d.name, port: Number(new URL(d.url).port), token: d.token ? owners.get(d.token) ?? 'unknown' : 'none' }));
/** What reached a host that belongs to somebody else. */
const leaks = (host) => host.visits.filter((v) => v.leaked).map((v) => v.kind);

async function loopback({ app, step, hosts: [a, b] }) {
  await app.online('Local');
  const token = serviceToken(), owners = new Map([[token, 'WSL'], [a.token, 'a'], [b.token, 'b']]);
  a.secrets = [token, b.token];
  b.secrets = [token, a.token];
  const before = (await app.savedDevices()).find((d) => d.url === serviceUrl);
  const intact = async () => {
    const now = await saved(app, owners), local = (await app.savedDevices()).find((d) => d.url === serviceUrl);
    expect(same(now, [{ name: 'Local', port: plan.port, token: 'WSL' }, { name: 'Tunnel A', port: ports.a, token: 'a' }, { name: 'Tunnel B', port: ports.b, token: 'b' }]) && same(local, before), 'the saved devices', now);
    const got = { a: leaks(a), b: leaks(b) };
    return expect(got.a.length + got.b.length === 0, 'a host was sent the token of another', got);
  };
  await app.register('Tunnel A', a.url('127.0.0.1'), a.token);
  await app.register('Tunnel B', b.url('127.0.0.1'), b.token);
  await step('two tunnels are registered: three devices online, Local as it was', async () => { await app.online('Local', 'Tunnel A', 'Tunnel B'); return intact(); });
  await app.card();
  await app.shot(join(out, 'loopback-three.png'));
  await app.escape();
  await step('a tunnel is lost and found: it only gets its own token', async () => {
    const mark = b.mark();
    b.drop();
    await until(() => b.since(mark, 'auth').length, 'the tunnel to be called again', 30000);
    await app.online('Local', 'Tunnel A', 'Tunnel B');
    return intact();
  });
  await step('the service is stopped while the tunnels are online: the app starts it again', async () => {
    distro('root', 'pkill', '-x', 'agentmirrord');
    await until(async () => (await app.devicesShown()).some((d) => d.name === 'Local' && !d.online), 'Local to be lost', 20000);
    await app.online('Local', 'Tunnel A', 'Tunnel B');
    return intact();
  });
  await step('after a restart: the same three devices online', async () => { await app.restart(); await app.online('Local', 'Tunnel A', 'Tunnel B'); return intact(); });
}

async function onlyTunnel({ app, step, hosts: [a] }) {
  await until(async () => (await app.rows()).length > 0, 'the session behind the tunnel', 60000);
  for (const when of ['at the start', 'after a restart']) {
    await step(when + ': Local is beside the tunnel with the token of the service, the tunnel is as it was', async () => {
      if (when === 'after a restart') await app.restart();
      const shown = await until(async () => { const d = await app.devicesShown(); return d.length > 1 && d.every((x) => x.online) && d; }, 'both devices to be online', 120000);
      const owners = new Map([[serviceToken(), 'WSL'], [a.token, 'a']]), now = await saved(app, owners);
      expect(same(now, [{ name: 'Tunnel A', port: ports.a, token: 'a' }, { name: 'Local', port: plan.port, token: 'WSL' }]), 'the saved devices', now);
      expect((await app.savedDevices())[0].id === 'local', 'the tunnel keeps its id', now);
      const refused = a.log.filter((f) => f.type === 'auth' && !f.payload.ok).length;
      return expect(refused === 0, 'the tunnel was sent a token that is not its own', { refused, shown });
    });
  }
}

const cases = {
  phone: { hosts: () => [], run: phone },
  loopback: { hosts: () => [tunnel('a', 'Tunnel A'), tunnel('b', 'Tunnel B')], run: loopback },
  tunnel: { hosts: () => [tunnel('a', 'Tunnel A')], known: ([a]) => [{ ...a.device, id: 'local' }], run: onlyTunnel },
};
for (const wanted of only) {
  const { hosts: make, known = () => [], run } = cases[wanted], hosts = make(), profile = join(out, 'webview-' + wanted);
  const app = new Window({ exe: arm.exe, bundle: arm.bundle, debugPort, profile, devices: known(hosts) });
  const step = (title, body) => receipt.step(wanted + ' · ' + title, body);
  try {
    for (const host of hosts) await host.start();
    await app.start();
    receipt.meta.environment ??= await app.environment();
    await run({ app, step, hosts });
    await step('no page error, and port 9900 was never contacted', async () => {
      const bad = app.sockets.filter((url) => new URL(url).port === '9900');
      return expect(app.errors.length + bad.length === 0, 'unexpected', { errors: app.errors, bad });
    });
  } catch (error) {
    receipt.steps.push({ name: wanted + ' · stopped', ok: false, error: error.message });
    console.log('FAIL ' + wanted + ' · stopped — ' + error.message);
  } finally {
    if (app.cdp) await app.shot(join(out, wanted + '-end.png')).catch(() => {});
    await app.dispose().catch((error) => receipt.steps.push({ name: wanted + ' · clean-up', ok: false, error: error.message }));
    for (const host of hosts) await host.stop();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}
const failed = receipt.write(join(out, 'audit-fix-w1.json'));
console.log(receipt.steps.length - failed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

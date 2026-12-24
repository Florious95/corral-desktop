#!/usr/bin/env node
/**
 * The real service, a real tmux and programs that redraw in their own way after
 * a size change (shared:release/redraw).
 *
 *   node e2e/perf/redraw.spec.mjs --daemon <agentmirrord> --runtime <folder with nodeprobe, its two tables and extension> \
 *     --commit <what the service was built from> --out <new folder> [--expect red|green] [--rounds 3] [--port 34861]
 *
 * macOS or Linux, Node 22, tmux, Python 3. Everything lives in a folder of its own under
 * /tmp: home, state, tmux socket. The service reaches tmux through a small script that
 * refuses every other socket and keeps a ledger of starts and ends. On macOS the service
 * is confined to loopback; on Linux run this in a network of its own (pair-distro.sh redraw).
 * Port 9900 is refused. Nothing here says when a Windows window shows a picture.
 *
 * Kinds of checks and exit codes are those of counts.spec.mjs: --expect red exits 0
 * when every target fails while the guards and controls pass.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const daemon = arg('daemon') && resolve(arg('daemon')), runtime = arg('runtime') && resolve(arg('runtime')), out = arg('out') && resolve(arg('out'));
const wanted = arg('expect', 'green'), rounds = Number(arg('rounds', '3')), port = Number(arg('port', '34861')), commit = arg('commit');
if (!daemon || !existsSync(daemon) || !runtime || !existsSync(runtime) || !out || existsSync(out) || !commit || !['red', 'green'].includes(wanted) || !(rounds >= 1) || !(port > 1024 && port < 65536) || port === 9900) {
  console.error('usage: see the top of this file');
  process.exit(2);
}
if (process.platform === 'linux' && Object.keys(networkInterfaces()).some((n) => n !== 'lo')) { console.error('refusing: this network is not private'); process.exit(2); }
mkdirSync(out, { recursive: true });

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CAP = 800, OLD = [40, 120], NEW = [30, 100];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms)), now = () => performance.now(), round = (n) => Math.round(n);
async function until(read, label, ms = 5000) {
  for (const end = now() + ms; ; await sleep(5)) { const v = await read(); if (v) return v; if (now() > end) throw new Error('timed out: ' + label); }
}

const checks = [];
function check(kind, id, label, value, ok, want) {
  checks.push({ kind, id, label, value, want, ok: !!ok });
  console.log([ok ? 'PASS' : 'FAIL', kind.padEnd(7), id.padEnd(4), label, '=', JSON.stringify(value), '(want ' + want + ')'].join(' '));
}

/* ——— the private machine ——— */

const root = realpathSync(mkdtempSync('/tmp/corral-redraw-')), at = (...p) => join(root, ...p);
for (const dir of ['bin', 'a/b/c/d', 'home', 'state', 'uploads', 'work', 'tmux-' + process.getuid()]) mkdirSync(at(dir), { recursive: true, mode: 0o700 });
const socket = at('tmux-' + process.getuid(), 'default'), ledger = at('ledger'), conf = at('tmux.conf');
const real = execFileSync('/bin/sh', ['-c', 'command -v tmux']).toString().trim();
// The service lists known programs only, by their file name: the stand-ins run in a copy of Python called "codex".
const [prefix, base] = execFileSync('python3', ['-c', 'import sys; print(sys.base_prefix); print(sys._base_executable)']).toString().trim().split('\n');
const python = at('a/b/c/d', 'codex'), mac = join(prefix, 'Resources/Python.app/Contents/MacOS/Python');
copyFileSync(existsSync(mac) ? mac : realpathSync(base), python);
chmodSync(python, 0o755);
if (existsSync(mac)) symlinkSync(join(prefix, 'Python3'), at('Python3')); // it looks for its library four folders up
writeFileSync(conf, 'set -g status off\nset -g history-limit 2000\n');
writeFileSync(at('bin', 'tmux'), '#!/bin/sh\ncase "$1 $2" in "-S ' + root + '/"*) ;; *) exit 1 ;; esac\nfor a; do case "$a" in %[0-9]*) break ;; esac; a=-; done\necho "+ $$ $PPID $3 $a" >> ' + ledger + '\n"' + real + '" "$@"\ncode=$?\necho "- $$" >> ' + ledger + '\nexit $code\n');
chmodSync(at('bin', 'tmux'), 0o755);
const env = { PATH: at('bin') + ':/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: at('home'), LANG: 'en_US.UTF-8', TERM: 'xterm-256color', TMUX_TMPDIR: root };
const tmux = (...args) => execFileSync(real, ['-S', socket, '-f', conf, ...args.map(String)], { env }).toString();

const token = randomBytes(18).toString('hex');
let service;
async function serve() {
  const pick = (name) => [join(runtime, name), join(runtime, name + '-linux-amd64')].find(existsSync);
  const args = ['-listen', '127.0.0.1:' + port, '-token', token, '-state-dir', at('state'), '-upload-dir', at('uploads')];
  const confined = '(version 1)(allow default)(deny network*)(allow network* (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))(allow network* (local unix-socket))(allow network* (remote unix-socket))(allow process-exec (with no-sandbox) (literal "/bin/ps"))'; // ps is setuid: a confined program may not start it
  const [cmd, ...rest] = process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', '-p', confined, daemon, ...args] : [daemon, ...args];
  service = spawn(cmd, rest, { stdio: ['ignore', 'ignore', 'pipe'], env: { ...env, AGENTMIRROR_NODEPROBE_BIN: pick('nodeprobe'), NODEPROBE_FIXTURES: pick('nodeprobe-titles.tsv'), NODEPROBE_PROVIDERS: pick('nodeprobe-providers.tsv'), AGENTMIRROR_NODEPROBE_PI_EXTENSION: pick('nodeprobe-pi-activity.js') } });
  let said = '';
  service.stderr.on('data', (d) => { said = (said + d).slice(-200000); });
  service.log = () => said.replaceAll(token, '[token]');
  await until(async () => {
    if (service.exitCode !== null) throw new Error('the service ended: ' + service.log().slice(-800));
    return fetch('http://127.0.0.1:' + port + '/pair/whoami').then((r) => r.ok).catch(() => false);
  }, 'the service', 15000);
}

let born = 0;
/** One program in a session, and so a window, of its own, 40 rows by 120 columns. */
async function program(kind) {
  const n = ++born, name = 'PERF-' + n, log = at('log-' + n);
  const run = kind === 'unmarked' ? [python, join(HERE, 'pair-agent.py'), name] : [python, join(HERE, 'pair-kinds.py'), name, kind, log];
  tmux('new-session', '-d', '-s', 'perf-' + n, '-x', OLD[1], '-y', OLD[0], '-c', at('work'), 'PYTHONHOME=' + "'" + prefix + "' exec " + run.map((x) => "'" + x + "'").join(' '));
  const pane = tmux('list-panes', '-t', 'perf-' + n, '-F', '#{pane_id}').trim(), p = { n, name, kind, log, pane, ref: socket + '\x1f' + pane };
  await until(() => screen(p).includes(name + ' 40x120') && (kind !== 'unmarked' ? screen(p).includes('end 40x120') : true), name + ' to draw');
  return p;
}
const screen = (p) => tmux('capture-pane', '-p', '-t', p.pane);
const size = (p) => tmux('display-message', '-p', '-t', p.pane, '#{pane_height}x#{pane_width}').trim();
const read = (p) => (existsSync(p.log) ? readFileSync(p.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const [t, grid, hex] = l.split(' '); return { t: Number(t), grid, text: Buffer.from(hex, 'hex').toString('latin1') }; }) : []);

/** One app: frames are kept with the time they came in. */
class Client {
  static async open(type = 'desktop') {
    const c = Object.assign(new Client(), { type, frames: [], pictured: {}, req: 0 });
    c.ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    c.ws.binaryType = 'arraybuffer';
    c.ws.onmessage = ({ data }) => {
      const t = now();
      if (typeof data === 'string') { c.frames.push({ t, ...JSON.parse(data) }); return; }
      const b = Buffer.from(data), n = b[4];
      if (b[3] === 1) c.pictured[b.toString('utf8', 5, 5 + n).split('\x1f')[1]] ??= mark();
      c.frames.push({ t, picture: b[3] === 1, delta: b[3] === 2, ref: b.toString('utf8', 5, 5 + n), data: b.subarray(5 + n) });
    };
    await new Promise((done, fail) => { c.ws.onopen = done; c.ws.onerror = fail; });
    c.send('auth', { token });
    await until(() => c.frames.some((f) => f.type === 'auth_ack' && f.payload.ok), 'the service to accept');
    return c;
  }
  send(type, payload) { this.ws.send(JSON.stringify({ v: 1, type, payload })); return now(); }
  subscribe(p, [rows, cols]) { return this.send('subscribe', { ref: p.ref, rows, cols, client_type: this.type, retain_pane_size: false }); }
  resize(p, [rows, cols]) { return this.send('resize', { ref: p.ref, rows, cols }); }
  /** One frame per character, as the app sends typing. */
  type_(p, word) { return [...word].map((ch) => { const id = ++this.req; this.send('input', { req_id: id, ref: p.ref, bytes: Buffer.from(ch).toString('base64') }); return id; }); }
  acks(ids) { return ids.map((id) => this.frames.find((f) => f.type === 'input_ack' && f.payload.req_id === id)); }
  picture(p, from, ms = 4000) { return until(() => this.frames.find((f) => f.picture && f.ref === p.ref && f.t >= from), 'a picture of ' + p.kind, ms); }
  /** The service takes panes of different windows side by side only once its list holds them. */
  async listed(...list) {
    await until(async () => {
      const id = ++this.req;
      this.send('list', { req_id: id });
      const got = await until(() => this.frames.find((f) => f.type === 'listing' && f.payload.req_id === id), 'the list');
      const refs = new Set(got.payload.workspaces.flatMap((w) => w.sessions ?? []).map((s) => s.ref));
      return list.every((p) => refs.has(p.ref)) || sleep(200).then(() => false);
    }, 'the sessions to be listed', 12000);
    return this;
  }
  close() { this.ws.close(); }
}
const plain = (bytes) => bytes.toString('utf8').replace(/\x1b(\[[0-9;?]*[ -/]*[@-~]|[78=>()][0B]?)/g, '');

let views = 0;
/** What an empty terminal shows after the last picture and every change since: another tmux, with nothing else in it. */
async function replay(c, p, [rows, cols]) {
  const mine = c.frames.filter((f) => f.ref === p.ref && (f.picture || f.delta)), last = mine.findLastIndex((f) => f.picture), file = at('view-' + ++views);
  writeFileSync(file, Buffer.concat(mine.slice(last).map((f) => f.data)));
  const view = (...args) => execFileSync(real, ['-S', at('view'), '-f', conf, ...args.map(String)], { env }).toString();
  view('new-session', '-d', '-s', 'v' + views, '-x', cols, '-y', rows, "cat '" + file + "'; exec sleep 60");
  await sleep(300);
  const seen = view('capture-pane', '-p', '-t', 'v' + views);
  view('kill-session', '-t', 'v' + views);
  return seen;
}
const tidy = (text, p) => { const l = text.split('\n').map((x) => x.trimEnd()); if (p.kind === 'spin') l[NEW[0] - 1] = ''; return l.join('\n').trimEnd(); };
const times = (text, part) => text.split(part).length - 1;

/** The most service calls to tmux that were ever running together to open these panes: from a mark on, each pane until its picture came. */
function together(mark, opened) {
  const running = new Set(), verbs = {}; let most = 0;
  readFileSync(ledger, 'utf8').split('\n').filter(Boolean).forEach((line, i) => {
    const [sign, pid, parent, verb, pane] = line.split(' ');
    if (sign === '-') { running.delete(pid); return; }
    if (i < mark || Number(parent) !== service.pid || !(i < opened[pane])) return;
    verbs[verb] = (verbs[verb] ?? 0) + 1;
    running.add(pid);
    most = Math.max(most, running.size);
  });
  return { most, verbs };
}
/** How many of the last n size changes were waiting for their picture at one moment, by the service's own record. */
function waiting(n) {
  const spans = service.log().split('\n').filter((l) => l.includes('msg=perf_reflow ') && l.includes(' resize=true ')).slice(-n).map((l) => { const end = Date.parse(/time=(\S+)/.exec(l)[1]); return [end - Number(/elapsed_ms=(\d+)/.exec(l)[1]), end]; });
  return Math.max(...spans.map(([t]) => spans.filter(([a, b]) => a <= t && t < b).length));
}
const mark = () => readFileSync(ledger, 'utf8').split('\n').length - 1;

/* ——— scenes ——— */

const notes = {};
/** Subscribed at the old size, then one change to the new one. */
async function changed(kind) {
  const p = await program(kind), c = await (await Client.open()).listed(p);
  await c.picture(p, c.subscribe(p, OLD));
  await sleep(300);
  const from = c.resize(p, NEW), first = await c.picture(p, from);
  await sleep(1300);
  const text = plain(first.data), final = await replay(c, p, NEW), pane = screen(p);
  c.close();
  return { p, ms: round(first.t - from), text, final, pane, same: tidy(final, p) === tidy(pane, p), size: size(p) };
}

const scenes = {
  /* each way of redrawing: when the first picture comes, what is on it, and what is there in the end */
  async pictures() {
    const all = {};
    for (const kind of ['unmarked', 'marked', 'wrap', 'stages', 'spin', 'deaf', 'blank']) { all[kind] = []; for (let i = 0; i < rounds; i += 1) all[kind].push(await changed(kind)); }
    const ms = notes.firstPicture = Object.fromEntries(Object.entries(all).map(([k, runs]) => [k, runs.map((r) => r.ms)]));
    check('target', 'E1', 'ms to the first picture, no marks, redraws at once', ms.unmarked, ms.unmarked.every((t) => t < 500), 'under 500 each');
    check('guard', 'E2', 'ms to the first picture, with marks', ms.marked, ms.marked.every((t) => t < 500), 'under 500 each');
    for (const [id, kind] of [['E3', 'wrap'], ['E4', 'spin'], ['E5', 'deaf']]) check('guard', id, 'ms to the first picture, ' + kind, ms[kind], ms[kind].every((t) => t >= CAP - 50 && t < CAP + 500), 'about ' + CAP + ' each');
    const drawn = ['unmarked', 'marked', 'wrap', 'spin'].flatMap((k) => all[k]).map((r) => r.text.includes(r.p.name + ' 30x100') && (r.p.kind === 'unmarked' ? r.text.includes('$ ') : r.text.includes('end 30x100')));
    check('guard', 'E6', 'first pictures that hold the redrawn screen at the new size', drawn.filter(Boolean).length, drawn.every(Boolean), 'all ' + drawn.length);
    check('guard', 'E7', 'first pictures of the program that clears first: they hold its text', all.blank.map((r) => r.text.includes('end 30x100')), all.blank.every((r) => r.text.includes('end 30x100')), 'all');
    const same = Object.fromEntries(Object.entries(all).map(([k, runs]) => [k, runs.filter((r) => r.same && r.size === '30x100').length]));
    check('guard', 'E8', 'runs whose picture and later changes end as the pane itself', same, Object.values(same).every((n) => n === rounds), rounds + ' each');
    const parts = all.stages.map((r) => ['part one', 'part two', 'end 30x100'].map((x) => times(r.final, x)));
    check('guard', 'E9', 'times each part of the two-part screen is there in the end', parts, parts.flat().every((n) => n === 1), '1 each');
    for (const [k, runs] of Object.entries(all)) for (const r of runs) if (!r.same) writeFileSync(join(out, 'differs-' + k + '-' + r.p.n + '.txt'), tidy(r.final, r.p) + '\n=== pane ===\n' + tidy(r.pane, r.p));
  },

  /* eight programs that never fall silent, opened at once at another size */
  async eight() {
    const list = [], took = [], abreast = [];
    for (let i = 0; i < 8; i += 1) list.push(await program('spin'));
    let calls;
    for (let i = 0; i < rounds; i += 1) {
      const c = await (await Client.open()).listed(...list), from = now(), line = mark();
      for (const p of list) c.subscribe(p, NEW);
      const seen = await Promise.all(list.map((p) => c.picture(p, from, 9000)));
      took.push(seen.map((f) => round(f.t - from)));
      const t = together(line, c.pictured);
      calls = { most: Math.max(calls?.most ?? 0, t.most), verbs: t.verbs };
      abreast.push(waiting(8));
      c.close();
      await sleep(1200); // the panes get their own size back
    }
    notes.eight = took; notes.calls = calls; // two at a time would take four waits, 3200 ms, however fast the computer
    check('target', 'E19', 'of eight size changes, most that waited for their picture together', abreast, abreast.every((n) => n >= 6), 'at least 6');
    check('target', 'E10', 'ms until the last of eight first pictures, per round', took.map((t) => Math.max(...t)), took.every((t) => Math.max(...t) < 3 * CAP), 'one wait of ' + CAP + ' and the work itself, not four waits in a row: under ' + 3 * CAP);
    check('guard', 'E11', 'most calls to tmux for opening and resizing running together', calls.most, calls.most <= 2, 'at most 2');
    check('control', 'C1', 'such calls seen at all', calls.verbs, calls.most >= 1, 'at least 1');
  },

  /* typing while a size change waits for its picture, and while a session is opening */
  async typing() {
    const early = [], order = [], grids = [], once = [], opened = [];
    for (let i = 0; i < rounds; i += 1) {
      const p = await program('spin'), c = await (await Client.open()).listed(p), word = 'ab' + i + 'cdefg';
      await c.picture(p, c.subscribe(p, OLD));
      await sleep(300);
      const from = c.resize(p, NEW), ids = c.type_(p, word), first = await c.picture(p, from);
      await until(() => c.acks(ids).every(Boolean), 'every receipt');
      const acks = c.acks(ids);
      early.push(acks.filter((a) => a.payload.ok && a.t < first.t).length);
      await sleep(600);
      const got = read(p), final = await replay(c, p, NEW);
      order.push(got.map((g) => g.text).join('') === word && acks.every((a) => a.payload.ok));
      grids.push([...new Set(got.map((g) => g.grid))].join(' '));
      once.push([times(final, word), times(screen(p), word)]);
      c.close();
      await sleep(300);
      const q = await program('spin'), d = await (await Client.open()).listed(q), other = 'op' + i + 'en';
      d.subscribe(q, NEW);
      const sent = d.type_(q, other);
      await until(() => d.acks(sent).every(Boolean), 'the receipts while opening');
      await sleep(300);
      opened.push(d.acks(sent).every((a) => a.payload.ok) && read(q).map((g) => g.text).join('') === other);
      d.close();
    }
    check('target', 'E12', 'of 8 letters typed during a size change, receipts before the picture', early, early.every((n) => n === 8), '8 each');
    check('guard', 'E13', 'the program got every letter, in order', order, order.every(Boolean), 'all');
    check('guard', 'E14', 'pane size when it read them', grids, grids.every((g) => g === '30x100'), '30x100');
    check('guard', 'E15', 'times the word is on the final screen, app and pane', once, once.flat().every((n) => n === 1), '1 each');
    check('guard', 'E16', 'letters typed while the session opens are accepted and arrive', opened, opened.every(Boolean), 'all');
  },

  /* a phone owns the pane; a connection that ends while waiting leaves nothing behind */
  async others() {
    const p = await program('unmarked'), phone = await (await Client.open('mobile')).listed(p), desk = await Client.open();
    await phone.picture(p, phone.subscribe(p, [20, 60]));
    const phoneSize = size(p);
    await desk.picture(p, desk.subscribe(p, OLD));
    desk.resize(p, NEW);
    await sleep(CAP + 300);
    check('guard', 'E17', 'pane size with a phone there, before and after a desktop asks for another', [phoneSize, size(p)], phoneSize === '20x60' && size(p) === '20x60', '20x60 twice');
    phone.close(); desk.close();
    const a = await program('spin'), b = await program('spin'), gone = await (await Client.open()).listed(a, b);
    for (const x of [a, b]) gone.subscribe(x, NEW);
    await sleep(200);
    gone.close();
    await sleep(100);
    const c = await Client.open(), from = now();
    for (const x of [a, b]) c.subscribe(x, NEW);
    const took = (await Promise.all([a, b].map((x) => c.picture(x, from, 6000)))).map((f) => round(f.t - from));
    check('guard', 'E18', 'ms to open two sessions at once after a connection that ended while waiting', took, took.every((t) => t < 2 * CAP), 'one wait: under ' + 2 * CAP);
    c.close();
  },
};

const only = arg('only', Object.keys(scenes).join(',')).split(',');
try {
  await program('unmarked'); // the server and its socket exist before the service looks for them
  await serve();
  for (const [name, scene] of Object.entries(scenes)) if (only.includes(name)) {
    console.log('— ' + name);
    try { await scene(); } catch (error) { check('guard', 'X', name + ' ran to its end', error.message, false, 'no error'); }
  }
} catch (error) { check('guard', 'X', 'the service started', error.message, false, 'no error'); } finally {
  if (service?.exitCode === null) { const over = new Promise((done) => service.once('exit', done)); service.kill('SIGTERM'); await Promise.race([over, sleep(8000)]); service.kill('SIGKILL'); }
  for (const s of [socket, at('view')]) try { execFileSync(real, ['-S', s, 'kill-server'], { env, stdio: 'ignore' }); } catch { /* not running */ }
  if (service && checks.some((c) => !c.ok)) writeFileSync(join(out, 'service.log'), service.log());
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = (kind) => checks.filter((c) => c.kind === kind && !c.ok).length, count = (kind) => checks.filter((c) => c.kind === kind).length;
const asExpected = failed('guard') + failed('control') === 0 && (wanted === 'green' ? failed('target') === 0 : failed('target') === count('target'));
writeFileSync(join(out, 'redraw.json'), JSON.stringify({ suite: 'win-perf redraw', commit, platform: process.platform + '/' + process.arch, expect: wanted, asExpected, finishedAt: new Date().toISOString(), notes, checks }, null, 2) + '\n');
console.log(['target', 'guard', 'control'].map((k) => k + ' ' + (count(k) - failed(k)) + '/' + count(k)).join(' · ') + ' · expected ' + wanted + ': ' + (asExpected ? 'yes' : 'NO'));
process.exit(asExpected ? 0 : 1);

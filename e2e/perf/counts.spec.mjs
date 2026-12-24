#!/usr/bin/env node
/**
 * Counts the work the Windows page does and should not do (shared:release/counts).
 *
 *   PERF_SITE=<built page> node e2e/perf/counts.spec.mjs --commit <sha> --out <new folder> \
 *     [--expect red|green] [--rounds 5] [--only hidden,columns,split,catalog,open,storage,fonts,load] \
 *     [--debug-port 34843] [--host-port 34845]
 *
 * Real Chrome, headless, saying it is Windows; a scripted host on a private
 * port; page-level pointer and keys. PERF_SITE is a build made with
 * TAURI_ENV_PLATFORM=windows. It proves counts and content, not Windows speed:
 * the milliseconds under "load" only compare two builds on this machine.
 *
 * Every check is one of four kinds:
 *   target   the wave must change it: red on the old build, green on the new
 *   guard    must hold on both
 *   control  shows that a counter is alive, so that a zero means something
 *   known    a fault both builds may have and the wave does not own: printed, never judged
 *
 * --expect green (default): exit 0 when everything passes. --expect red: exit 0
 * when every target fails while guards and controls pass, which is what the old
 * build must give. Exit 1: not as expected. 2: wrong usage or unsafe.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { App, Host, session, sleep, until } from './chrome.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const out = arg('out') && resolve(arg('out')), commit = arg('commit'), wanted = arg('expect', 'green');
const rounds = Number(arg('rounds', '5')), debugPort = Number(arg('debug-port', '34843')), hostPort = Number(arg('host-port', '34845'));
const CASES = ['hidden', 'columns', 'split', 'catalog', 'open', 'storage', 'fonts', 'load'];
const only = arg('only', CASES.join(',')).split(',');
if (!out || existsSync(out) || !/^[0-9a-f]{40}$/.test(commit ?? '') || !['red', 'green'].includes(wanted) || !(rounds >= 1)
    || only.some((c) => !CASES.includes(c)) || [debugPort, hostPort].some((p) => !Number.isInteger(p) || p < 1025 || p === 9900)) {
  console.error('usage: PERF_SITE=<built page> node e2e/perf/counts.spec.mjs --commit <40 hex> --out <new folder> [--expect red|green] [--rounds 5] [--only ' + CASES.join(',') + ']');
  process.exit(2);
}
mkdirSync(out, { recursive: true });

/* ——— results ——— */

const checks = [];
function check(kind, id, label, value, ok, want) {
  checks.push({ kind, id, label, value, want, ok: !!ok });
  console.log([ok ? 'PASS' : kind === 'known' ? 'NOTE' : 'FAIL', kind.padEnd(7), id.padEnd(4), label, '=', JSON.stringify(value), '(want ' + want + ')'].join(' '));
}
const zero = (kind, id, label, n) => check(kind, id, label, n, n === 0, '0');
const sum = (list, pick) => list.reduce((n, x) => n + pick(x), 0);
const middle = (list) => { const s = [...list].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const round = (n) => Math.round(n * 10) / 10;

/* ——— the scene: three workbenches, eight sessions, two panes in view ——— */

const CWD = '/srv/perf';
const names = Array.from({ length: 9 }, (_, i) => 'pane-' + (i + 1)); // the ninth is not open anywhere
const uid = (n) => 'local::' + session(n).ref;
const leaf = (n) => ({ kind: 'leaf', uid: uid(n) });
const split = (axis, first, second) => ({ kind: 'split', axis, ratio: 0.5, first, second });
const tab = (id, first, root) => ({ id, uid: id, name: id, isCustomTitle: true, pinned: false, isBlank: false, isImplicitBlank: false, activeUid: uid(first), root });
const LAYOUT = {
  version: 2, activeTabId: 'tab-a',
  tabs: [tab('tab-a', 1, split('x', leaf(1), leaf(2))), tab('tab-b', 3, split('x', leaf(3), split('y', leaf(4), leaf(5)))), tab('tab-c', 6, split('x', leaf(6), split('x', leaf(7), leaf(8))))],
};
const SEED = "if (!localStorage.getItem('perf.seeded')) { localStorage.setItem('perf.seeded', '1'); localStorage.setItem('corral.workspace.v2', " + JSON.stringify(JSON.stringify(LAYOUT)) + '); }';
const PROBE = readFileSync(new URL('./probe.js', import.meta.url), 'utf8');
const VISIBLE = [1, 2].map(uid), HIDDEN = [3, 4, 5, 6, 7, 8].map(uid);

/** Can stop answering size changes, as a host pane that already has that size does. */
class QuietHost extends Host {
  quiet = false;
  reply(conn, type, p) { if (!(this.quiet && type === 'resize')) super.reply(conn, type, p); }
  relist() { for (const conn of this.conns) this.send(conn, 'listing', { req_id: 1, seq: ++conn.seq, workspaces: this.workspaces() }); }
}

let serial = 0, refused = 0;
// The default letter fonts include ones a Mac has; with none of them the page is left with its own "Corral Mono".
const NO_FONT = "localStorage.setItem('terminal.fontFamily', 'Corral Test None');";
/** One fresh browser profile and host; the body gets both once all eight terminals are subscribed. */
async function scene(body, { probe = true, font } = {}) {
  const host = new QuietHost({ id: 'local', name: 'Perf host', port: hostPort, sessions: names.map((name, i) => session(i + 1, name, CWD)) });
  await host.start();
  const app = new App({ debugPort, bundle: 'perf', profile: join(out, 'profile-' + ++serial), devices: [host.device], font, scripts: [SEED, ...(font ? [NO_FONT] : []), ...(probe ? [PROBE] : [])] });
  try {
    await app.start();
    await until(() => new Set(host.since(0, 'subscribe').map((f) => f.payload.ref)).size === 8, 'eight subscriptions', 15000);
    await sleep(1500); // first fits, fonts and the delayed list settle
    await body(app, host);
    if (app.errors.length) check('guard', 'E', 'page errors in ' + body.name, app.errors.slice(0, 3), false, 'none');
  } finally {
    await app.dispose();
    refused += app.refused ?? 0;
    await host.stop();
  }
}
const read = (app) => app.eval('window.__perf.read()');
const reset = (app) => app.eval('window.__perf.reset()');
const text = async (app, id) => (await app.eval('window.__perf.text(' + JSON.stringify(id) + ')'))?.join('\n') ?? '';
const resizes = (r, after = 0) => r.sends.filter((s) => s.type === 'resize' && s.t >= after);
const refOf = (id) => id.slice('local::'.length);

const divider = (app, axis) => app.eval("(() => { const r = [...document.querySelectorAll('.split-resizer')].find((el) => el.dataset.axis === '" + axis + "').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
async function drag(app, from, to) {
  await app.move(from);
  await app.mouse('mousePressed', from, 'left', 1);
  await app.glide(to);
  await app.release();
  await sleep(1000);
}

const cases = {
  /* B1: eight terminals, six of them never shown yet, all of them receiving. Whether the old build
     wakes them depends on the order of events while it loads, so one load proves nothing. */
  async hidden() {
    const renders = [], draws = [];
    for (let i = 1; i <= rounds; i += 1) await scene(async function hidden(app, host) {
      const start = await read(app), last = i === rounds;
      if (last) check('control', 'C1', 'terminals watched', start.terminals.length, start.terminals.length === 8, '8');
      if (last) check('control', 'C2', 'terminals whose colour style sheet is watched', start.terminals.filter((t) => t.styles === 1).length, start.terminals.every((t) => t.styles === 1), '8');
      await reset(app);
      const mark = host.mark();
      for (let n = 1; n <= 200; n += 1) {
        for (const id of HIDDEN) host.output(refOf(id), 'line ' + n + ' of ' + id.split('%')[1] + '\r\n');
        if (n % 4 === 0) for (const id of VISIBLE) host.output(refOf(id), 'line ' + n + ' of ' + id.split('%')[1] + '\r\n');
        await sleep(20);
      }
      await until(async () => (await app.eval('window.__perf.buffer(' + JSON.stringify(uid(8)) + ')')).some((l) => l === 'line 200 of 8'), 'the last line to be parsed');
      await sleep(300);
      const r = await read(app), of = (ids) => r.terminals.filter((t) => ids.includes(t.uid));
      renders.push(sum(of(HIDDEN), (t) => t.renders));
      draws.push(sum(of(HIDDEN), (t) => t.draws));
      if (!last) return;
      check('target', 'B1a', 'render events of six never-shown terminals under output, per load', renders, renders.every((n) => n === 0), '0 each');
      check('target', 'B1b', 'times their rows changed in the page, per load', draws, draws.every((n) => n === 0), '0 each');
      check('control', 'C3', 'render events of the two shown terminals', sum(of(VISIBLE), (t) => t.renders), of(VISIBLE).every((t) => t.renders > 0), 'more than 0 each');
      const kept = await app.eval(JSON.stringify(HIDDEN) + '.map((u) => window.__perf.buffer(u).map((l) => Number(/^line (\\d+) of /.exec(l)?.[1])).filter(Boolean))');
      check('guard', 'G1', 'lines in memory of each hidden terminal, unbroken up to the last', kept.map((k) => k.length), kept.every((k) => k.length >= 19 && k.every((n, at) => n === 200 - k.length + 1 + at)), 'a full screen each');
      await reset(app);
      for (const [name, ids] of [['tab-b', [3, 4, 5]], ['tab-c', [6, 7, 8]]]) {
        await app.click({ tab: name });
        for (const n of ids) await until(async () => (await text(app, uid(n))).includes('line 200 of ' + n), 'the last line of ' + names[n - 1], 3000).catch(() => {});
      }
      const shown = [];
      for (const n of [6, 7, 8]) shown.push((await text(app, uid(n))).includes('line 200 of ' + n));
      check('guard', 'G2', 'first reveal shows the last line', shown, shown.every(Boolean), 'all');
      check('guard', 'G3', 'new subscriptions and size requests from revealing', host.since(mark, 'subscribe', 'resize').length, host.since(mark, 'subscribe', 'resize').length === 0, '0');
      await app.shot(join(out, 'hidden-revealed.png'));
      await reset(app);
      for (const id of HIDDEN.slice(3)) host.output(refOf(id), 'after reveal\r\n');
      await sleep(300);
      const awake = (await read(app)).terminals.filter((t) => HIDDEN.slice(3).includes(t.uid)).map((t) => t.renders);
      check('control', 'C4', 'render events of the three now shown, from one more line', awake, awake.every((n) => n > 0), 'more than 0 each');
      await reset(app);
      await app.eval('window.__perf.poke()');
      await sleep(100);
      const poked = await read(app);
      check('control', 'C5', 'a deliberate theme change is counted (settings, style rebuilds)', [sum(poked.terminals, (t) => t.options), sum(poked.terminals, (t) => t.rebuilds)], sum(poked.terminals, (t) => t.options) >= 1 && sum(poked.terminals, (t) => t.rebuilds) >= 1, 'at least 1 and 1');
    });
  },

  /* B2: the window gets narrower and stops; the host has nothing new to say */
  async columns() {
    await scene(async function columns(app, host) {
      for (const id of VISIBLE) for (let i = 1; i <= 30; i += 1) host.output(refOf(id), 'kept ' + i + '\r\n');
      await sleep(400);
      host.quiet = true;
      const before = await read(app);
      await reset(app);
      let held = 0;
      for (let w = 1400; w >= 1200; w -= 20) { await app.view({ width: w, height: 860, density: 2 }); await sleep(30); }
      held = resizes(await read(app)).length;
      await sleep(900);
      const r = await read(app), grids = (x) => Object.fromEntries(x.terminals.filter((t) => VISIBLE.includes(t.uid)).map((t) => [t.uid, t.cols]));
      const was = grids(before), now = grids(r);
      check('control', 'C6', 'columns of the two shown terminals before and after', [Object.values(was), Object.values(now)], VISIBLE.every((id) => now[id] < was[id]), 'fewer');
      zero('target', 'B2a', 'terminal settings changes from one column change, shown', sum(r.terminals.filter((t) => VISIBLE.includes(t.uid)), (t) => t.options));
      zero('target', 'B2b', 'style sheets rebuilt by it', sum(r.terminals.filter((t) => VISIBLE.includes(t.uid)), (t) => t.rebuilds));
      zero('guard', 'G4', 'size requests while the window was moving', held);
      const sent = VISIBLE.map((id) => resizes(r).filter((s) => s.ref === refOf(id)).length);
      check('guard', 'G5', 'size requests per shown pane after it stopped', sent, sent.every((n) => n === 1) && resizes(r).length === 2, '1 each, none else');
      zero('guard', 'G6', 'subscriptions sent', r.sends.filter((s) => s.type === 'subscribe').length);
      const kept = [];
      for (const id of VISIBLE) kept.push(/kept 1(\n|$)/.test((await app.eval('window.__perf.buffer(' + JSON.stringify(id) + ')')).join('\n')) && (await text(app, id)).includes('kept 30'));
      check('guard', 'G7', 'old rows still there with no new screen from the host', kept, kept.every(Boolean), 'all');
      // the window shrank while these three were hidden
      const behind = [3, 4, 5].map(uid), late = (x) => x.terminals.filter((t) => behind.includes(t.uid));
      await reset(app);
      await app.click({ tab: 'tab-b' });
      await sleep(900);
      const cut = await app.eval(JSON.stringify(behind) + ".map((u) => { const h = [...document.querySelectorAll('.pane-host')].find((el) => el.dataset.paneUid === u); return Math.max(0, Math.round(h.querySelector('.xterm-screen').getBoundingClientRect().right - h.getBoundingClientRect().right)); })");
      check('known', 'K1', 'px of text cut off at the right of a pane whose window shrank while it was hidden', cut, cut.every((n) => n === 0), '0 each');
      const wide = late(await read(app)).map((t) => t.cols), bar = await divider(app, 'x');
      await reset(app);
      await drag(app, bar, { x: bar.x - 90, y: bar.y });
      const drawn = late(await read(app)), narrow = drawn.map((t) => t.cols);
      check('control', 'C11', 'columns of the three once hidden before and after moving their divider', [wide, narrow], narrow.every((n, i) => n !== wide[i]), 'all different');
      zero('target', 'B2c', 'settings changes and style rebuilds, terminals that were hidden', sum(drawn, (t) => t.options + t.rebuilds));
      const width = async () => app.eval("document.querySelector('.app-left').getBoundingClientRect().width");
      const from = await width();
      await reset(app);
      for (let w = 1196; w >= 1120; w -= 4) { await app.view({ width: w, height: 860, density: 2 }); await sleep(20); }
      await sleep(400);
      const sidebar = (await read(app)).renders.sidebar;
      check('control', 'C7', 'sidebar width did not change', [from, await width()], from === await width(), 'equal');
      zero('target', 'R3', 'sidebar renders over 20 widths that leave it as it is', sidebar);
    });
  },

  /* B7: a closed split is final and need not wait for quiet */
  async split() {
    const waits = [], counts = [], untouched = [];
    for (let i = 0; i < rounds; i += 1) {
      await scene(async function split(app) {
        for (const [name, close, changed, same] of [['tab-a', 2, [1], []], ['tab-c', 8, [7], [6]]]) {
          if (name !== 'tab-a') { await app.click({ tab: name }); await sleep(600); }
          await reset(app);
          const p = await app.eval("(() => { const h = [...document.querySelectorAll('.pane-host')].find((el) => el.dataset.paneUid === " + JSON.stringify(uid(close)) + "); const r = h.querySelector('.pane-close-btn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
          await app.move(p);
          await app.press(p);
          await sleep(1300);
          const r = await read(app);
          for (const n of changed) {
            const mine = resizes(r).filter((s) => s.ref === refOf(uid(n)));
            counts.push(mine.length);
            if (mine[0]) waits.push(round(mine[0].t - r.at.click));
          }
          for (const n of same) untouched.push(resizes(r).filter((s) => s.ref === refOf(uid(n))).length);
        }
      });
    }
    check('target', 'B7a', 'ms from the click to the size request, ' + waits.length + ' closed splits, middle and longest', [middle(waits), Math.max(...waits)], waits.length === counts.length && middle(waits) < 50 && Math.max(...waits) < 100, 'middle under 50, none waits for the 120 ms quiet period');
    check('guard', 'G8', 'size requests per changed pane per closed split', counts, counts.every((n) => n === 1), '1 each');
    check('guard', 'G9', 'size requests of a pane that kept its size', untouched, untouched.every((n) => n === 0), '0 each');
    waits.sort((a, b) => a - b);
    writeFileSync(join(out, 'split.json'), JSON.stringify({ waits, counts, untouched }));
  },

  /* what a catalog, one changed session or a moving divider makes the panes do */
  async catalog() {
    await scene(async function catalog(app, host) {
      const total = (r, kind = 'panes') => sum(Object.values(r.renders[kind]), (n) => n);
      await reset(app);
      for (let i = 0; i < 5; i += 1) { host.relist(); await sleep(250); }
      await sleep(300);
      let r = await read(app);
      zero('target', 'R1', 'pane renders from five identical catalogs, eight panes', total(r));
      r.renders.terminalOnly = total(r, 'terminals');
      console.log('     of these in the terminal component itself: ' + r.renders.terminalOnly);
      await reset(app);
      host.change({ update: [{ ...host.sessions[0], name: 'renamed-1' }] });
      await until(async () => (await app.eval('document.querySelector(".agents-host").innerText')).includes('renamed-1'), 'the new name');
      await sleep(400);
      r = await read(app);
      const others = Object.keys(r.renders.panes).filter((id) => id !== uid(1));
      check('target', 'R2', 'other panes rendered when one session is renamed', others.length, others.length === 0, '0');
      check('control', 'C8', 'a changed session reaches the sidebar', r.renders.sidebar, r.renders.sidebar > 0, 'more than 0');
      await app.click({ tab: 'tab-b' });
      await sleep(600);
      // The first divider move also corrects the estimated size of panes created hidden; measure the second.
      const first = await divider(app, 'y');
      await drag(app, first, { x: first.x, y: first.y - 40 });
      const d = await divider(app, 'y');
      await reset(app);
      const mark = host.mark();
      await app.move(d);
      await app.mouse('mousePressed', d, 'left', 1);
      await sleep(100);
      await reset(app); // pressing itself is not the preview
      await app.glide({ x: d.x, y: d.y + 80 });
      await sleep(200);
      r = await read(app);
      const still = [3, ...[1, 2, 6, 7, 8]].map(uid);
      check('target', 'R4', 'renders of panes a dragged divider does not move (one shown, five hidden)', sum(still, (id) => r.renders.panes[id] ?? 0), still.every((id) => !r.renders.panes[id]), '0');
      zero('guard', 'G10', 'size requests while the divider is held', host.since(mark, 'resize').length);
      await app.release();
      await sleep(1000);
      const after = host.since(mark, 'resize').map((f) => f.payload.ref);
      const per = [4, 5].map((n) => after.filter((ref) => ref === refOf(uid(n))).length);
      check('guard', 'G11', 'size requests per moved pane after letting go', per, per.every((n) => n === 1) && after.length === 2, '1 each, none else');
    });
  },

  /* one click on a session that is open nowhere */
  async open() {
    await scene(async function open(app, host) {
      await app.eval('window.__perf.tag()');
      const order = await app.eval('window.__perf.hosts()');
      await app.point({ row: uid(9) });
      await reset(app);
      const mark = host.mark();
      const p = await app.point({ row: uid(9) });
      await app.move(p);
      await app.press(p);
      await until(async () => (await text(app, uid(9))).includes('pane-9'), 'the new session on screen', 5000);
      await sleep(800);
      const r = await read(app);
      const empty = r.commits.filter((c) => c.row === uid(9) && !c.shown.includes(uid(9))).length;
      check('control', 'C9', 'page updates that show the session as chosen', r.commits.filter((c) => c.row === uid(9)).length, r.commits.some((c) => c.row === uid(9)), 'at least 1');
      zero('target', 'O1', 'page updates that show it as chosen with an empty stage', empty);
      const subs = host.since(mark, 'subscribe').map((f) => f.payload.ref);
      check('guard', 'G12', 'subscriptions from opening', subs.length, subs.length === 1 && subs[0] === refOf(uid(9)), '1, its own');
      const now = await app.eval('window.__perf.hosts()'), fresh = await app.eval('window.__perf.untagged()');
      check('guard', 'G13', 'the eight older panes keep their order and elements', { order: now.filter((id) => id !== uid(9)).length, rebuilt: fresh.length - 1 }, JSON.stringify(now.filter((id) => id !== uid(9))) === JSON.stringify(order) && fresh.length === 1, '8 in order, 0 rebuilt');
      await app.click({ pane: uid(9) });
      await app.type('k');
      const got = await until(() => host.log.slice(mark).filter((f) => ['input', 'keys', 'input_bytes'].includes(f.type)), 'the key to arrive').catch(() => []);
      await until(() => host.log.slice(mark).some((f) => f.type === 'input'), 'typed text', 2000).catch(() => {});
      const refs = [...new Set(host.log.slice(mark).filter((f) => /^input|keys/.test(f.type)).map((f) => f.payload.ref))];
      check('guard', 'G14', 'typed text goes to the new session only', refs.map((x) => x?.split('%')[1]), refs.length === 1 && refs[0] === refOf(uid(9)) && got.length !== undefined, '["9"]');
      writeFileSync(join(out, 'open.json'), JSON.stringify({ commits: r.commits.length, firstContentGateOnly: true }));
    });
  },

  /* repeating a choice writes nothing; a real change is kept twice and survives */
  async storage() {
    await scene(async function storage(app, host) {
      const KEYS = ['corral.workspace.v2', 'corral.workspace.v1'];
      const p = await app.point({ tab: 'tab-a' });
      await app.move(p);
      await app.press(p);
      await sleep(400);
      await reset(app);
      for (let i = 0; i < 100; i += 1) { await app.press(p); await sleep(10); }
      await sleep(400);
      let r = await read(app);
      zero('target', 'S1', 'layout writes from 100 clicks on the chosen tab', sum(KEYS, (k) => r.writes[k] ?? 0));
      await app.click({ tab: 'tab-b' });
      await sleep(400);
      await reset(app);
      const d = await divider(app, 'x');
      await drag(app, d, { x: d.x + 90, y: d.y });
      r = await read(app);
      check('control', 'C10', 'writes per key from one real change', KEYS.map((k) => r.writes[k] ?? 0), KEYS.every((k) => r.writes[k] >= 1), 'at least 1 each');
      const stored = [];
      for (const k of KEYS) stored.push(await app.call('stored', k));
      check('guard', 'G15', 'both keys hold the same layout, with the new ratio', stored.map((s) => s?.length ?? 0), stored[0] === stored[1] && JSON.parse(stored[0]).tabs[1].root.ratio !== 0.5, 'equal');
      const before = await app.panes();
      await app.restart();
      await until(async () => (await app.panes()).length === 3, 'the layout after a restart', 8000);
      await sleep(600);
      const same = JSON.stringify(await app.panes()) === JSON.stringify(before);
      check('guard', 'G16', 'the layout is the same after a restart', same, same, 'true');
      void host;
    });
  },

  /* wave 2: a letter font that comes late must not make eight panes ask for their size twice */
  async fonts() {
    const seen = {};
    for (const font of ['ready', 'late', 'never']) await scene(async function fonts(app, host) {
      const r = await read(app), of = (type) => Object.fromEntries(names.slice(0, 8).map((_, i) => [uid(i + 1), r.sends.filter((s) => s.type === type && s.ref === refOf(uid(i + 1)))]));
      const asks = Object.values(of('subscribe')), host0 = host.since(0, 'subscribe').length;
      seen[font] = {
        subscribes: asks.map((a) => a.length), resizes: Object.values(of('resize')).map((a) => a.length), grids: asks.map((a) => a[0]?.rows + 'x' + a[0]?.cols), ends: r.terminals.map((t) => t.rows + 'x' + t.cols),
        opened: round(Math.min(...asks.map((a) => a[0]?.t))), font: app.font.sent && app.font.asked ? app.font.sent - app.font.asked : null, asked: !!app.font.asked, host: host0,
        shown: (await Promise.all(VISIBLE.map((id) => text(app, id)))).every((t, i) => t.includes(names[i])),
      };
    }, { font });
    writeFileSync(join(out, 'fonts.json'), JSON.stringify(seen, null, 2));
    const { ready, late, never } = seen, same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    check('control', 'C12', 'the font was asked for, and came late', [ready.asked, late.asked, never.asked, late.font], ready.asked && late.asked && never.asked && late.font > 20, 'yes, and more than 20 ms');
    check('control', 'C13', 'first sizes with and without the font', [ready.grids[0], never.grids[0]], ready.grids[0] !== never.grids[0], 'different');
    check('guard', 'G17', 'subscriptions and size changes per pane, font there from the start', [ready.subscribes, ready.resizes], ready.subscribes.every((n) => n === 1) && ready.resizes.every((n) => n === 0), '1 and 0 each');
    check('guard', 'G18', 'subscriptions per pane, font late', late.subscribes, late.subscribes.every((n) => n === 1), '1 each');
    check('target', 'F1', 'size changes per pane, font late', late.resizes, late.resizes.every((n) => n === 0), '0 each');
    check('target', 'F2', 'first sizes with a late font are the final ones', [late.grids, ready.grids], same(late.grids, ready.grids), 'equal');
    check('guard', 'G19', 'without the font the sessions still open', [never.subscribes, never.shown], never.subscribes.every((n) => n === 1) && never.shown, '1 each, shown');
  },

  /* cost of background output on this machine, with the counters left out; information, no verdict */
  async load() {
    const runs = [];
    for (let i = 0; i < 3; i += 1) {
      await scene(async function load(app, host) {
        await app.eval("(() => { window.__long = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ type: 'longtask' }); })()");
        await app.cdp.send('Performance.enable');
        const metrics = async () => Object.fromEntries((await app.cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
        const a = await metrics(), began = Date.now();
        for (let n = 1; Date.now() - began < 6000; n += 1) {
          for (const id of HIDDEN) host.output(refOf(id), ('background ' + n + ' ').repeat(12) + '\r\n');
          if (n % 25 === 0) host.relist();
          await sleep(16);
        }
        await sleep(300);
        const b = await metrics(), ms = (k) => round((b[k] - a[k]) * 1000), long = await app.eval('window.__long');
        runs.push({ task: ms('TaskDuration'), script: ms('ScriptDuration'), layout: ms('LayoutDuration'), style: ms('RecalcStyleDuration'), longTasks: long.length, longMs: round(sum(long, (x) => x)) });
      }, { probe: false });
    }
    const mid = Object.fromEntries(Object.keys(runs[0]).map((k) => [k, middle(runs.map((r) => r[k]))]));
    writeFileSync(join(out, 'load.json'), JSON.stringify({ note: 'macOS Chrome, information only', runs, middle: mid }, null, 2));
    console.log('INFO load, ms over 6 s of background output, middle of 3: ' + JSON.stringify(mid));
  },
};

for (const name of CASES.filter((c) => only.includes(c))) {
  console.log('— ' + name);
  try { await cases[name](); } catch (error) { check('guard', 'X', name + ' ran to its end', error.message, false, 'no error'); }
}
zero('guard', 'G0', 'attempts to reach port 9900', refused);

const failed = (kind) => checks.filter((c) => c.kind === kind && !c.ok).length, count = (kind) => checks.filter((c) => c.kind === kind).length;
const steady = failed('guard') + failed('control') === 0;
const asExpected = steady && (wanted === 'green' ? failed('target') === 0 : failed('target') === count('target'));
writeFileSync(join(out, 'counts.json'), JSON.stringify({ suite: 'win-perf counts', commit, expect: wanted, asExpected, node: process.version, finishedAt: new Date().toISOString(), checks }, null, 2) + '\n');
console.log(['target', 'guard', 'control'].map((k) => k + ' ' + (count(k) - failed(k)) + '/' + count(k)).join(' · ') + ' · expected ' + wanted + ': ' + (asExpected ? 'yes' : 'NO'));
process.exit(asExpected ? 0 : 1);

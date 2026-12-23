#!/usr/bin/env node
/**
 * Stage 1 parity with the Mac app, in the real Windows window.
 *
 * Every case starts the installed app in a fresh throwaway profile against its
 * own scripted hosts, works it with page-level pointer and keys, and judges
 * what the user sees and what reached the hosts.
 *
 *   node e2e/win-parity-s1.spec.mjs --exe <corral-desktop.exe> \
 *     --bundle com.corral.desktop.test.<id> --commit <sha> --out <new folder> \
 *     [--only startup,devices,close,drag,pins,branch,gather,peek,follow,create] \
 *     [--debug-port 32943] [--host-port 32948]
 *
 * Run it in a signed-in desktop session (a window opened from SSH has none).
 * Requirements for the app folder are in harness.mjs.
 *
 * The terminal-folder check against real tmux is separate, because it needs a
 * test-only daemon on a spare port with a shell session already in its catalog:
 *
 *   ... --only tmux --real-url ws://127.0.0.1:<port>/ws --real-token-file <file> \
 *     --real-session <session name> --real-folder <existing folder with another session>
 *
 * Exit 0: all passed. 1: a check failed. 2: wrong usage or unsafe environment.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { App, Host, Receipt, assertIsolated, expect, session, sleep, until } from './harness.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const options = { exe: arg('exe'), bundle: arg('bundle'), commit: arg('commit'), out: arg('out') };
const debugPort = Number(arg('debug-port', '32943'));
const hostPort = Number(arg('host-port', '32948'));

const receipt = new Receipt({ suite: 'win-parity-s1', commit: options.commit, bundle: options.bundle, debugPort, hostPorts: [hostPort, hostPort + 1], input: 'WebView2 remote debugging, page level; page focus emulated' });

/* ——— fixtures ——— */

const ZETA = '/srv/zeta', ALPHA = '/srv/alpha', OMEGA = '/srv/omega';
// On the wire zeta comes first; the sidebar sorts alpha above it.
const hostA = () => new Host({ id: 'local', name: 'Host A', port: hostPort, sessions: [
  session(1, 'zeta-1', ZETA), session(2, 'zeta-2', ZETA),
  session(3, 'alpha-1', ALPHA), session(4, 'alpha-2', ALPHA), session(5, 'alpha-3', ALPHA),
] });
const hostB = () => new Host({ id: 'hostb', name: 'Host B', port: hostPort + 1, sessions: [
  session(1, 'beta-1', ALPHA), session(2, 'omega-1', OMEGA),
] });

const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
const sameRects = (a, b) => a.length === b.length && a.every((p, i) => p.uid === b[i].uid && ['x', 'y', 'w', 'h'].every((k) => near(p.rect[k], b[i].rect[k])));
const keysOf = (items) => items.map((i) => i.key);
const middle = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

async function toast(app, text, from, ms = 4000) {
  return until(async () => (await app.toasts()).slice(from).find((t) => t.text === text), 'the message "' + text + '"', ms);
}
const toastCount = async (app) => (await app.toasts()).length;
const selectedSpace = async (app) => (await app.spaces()).find((s) => s.selected)?.key;
const activeTab = async (app) => (await app.tabs()).find((t) => t.active);
const uidsEqual = async (app, wanted, message) => {
  await until(async () => JSON.stringify(await app.paneUids()) === JSON.stringify(wanted), message).catch(() => {});
  const got = await app.paneUids();
  return expect(JSON.stringify(got) === JSON.stringify(wanted), message, got);
};
const firstBlankFilled = (app) => until(async () => (await app.panes()).length > 0, 'the first pane', 6000);

/** Show both sessions in one tab, left then right, by dragging a row onto the stage. */
async function splitWith(app, uid) {
  await app.reveal(uid);
  const row = (await app.rows()).find((r) => r.key === uid);
  const pane = (await app.panes()).at(-1);
  await app.grab({ row: uid }, [{ x: row.rect.x + row.rect.w + 40, y: middle(row.rect).y }, { x: pane.rect.x + pane.rect.w * 0.9, y: middle(pane.rect).y }]);
  await app.release();
  await until(async () => (await app.paneUids()).includes(uid), 'the dropped session to get a pane');
}

async function toggleDevice(app, name) {
  await app.click({ css: '.sidebar-devices' });
  await app.click(name === 'all' ? { css: 'button.dp-row' } : { css: 'div.dp-row', text: name, part: true });
  await app.press({ x: 900, y: 400 });
  await until(async () => !(await app.call('has', '.dp')), 'the device card to close');
}

async function chooseView(app, label) { await app.click({ css: '[aria-label="视图选项"]' }); await app.choose(label); await app.dismissMenu(); await sleep(400); }

async function askClose(app, uid) {
  await app.rightClick({ row: uid });
  await app.choose('关闭');
  await until(async () => (await app.call('dialog')).includes('关闭 Agent'), 'the close confirmation');
}
async function confirmClose(app, uid) { await askClose(app, uid); await app.click({ css: '.chr-dialog button', text: '关闭 Agent' }); }

async function fillNewAgent(app, name) {
  await app.click({ css: '#new-agent-name' });
  await app.insert(name);
  await app.click({ css: '.chr-dialog button', text: '创建' });
}
async function openNewAgent(app, space) {
  await app.rightClick({ space });
  await app.choose('新建 Agent');
  await until(() => app.call('has', '#new-agent-name'), 'the new agent dialog');
}

/* ——— cases ——— */

const cases = {
  startup: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const u = (name) => a.uid(a.named(name));
    await step('the first session on the wire fills the initial empty stage, not the first sidebar row', async () => {
      await firstBlankFilled(app);
      const panes = await app.paneUids();
      await app.reveal(u('alpha-1')); // the list has followed the opened session
      const rows = keysOf(await app.rows());
      expect(rows[0] !== u('zeta-1'), 'fixture cannot tell the two apart', rows);
      return expect(panes.length === 1 && panes[0] === u('zeta-1'), 'wrong session opened', { panes, firstRow: rows[0] });
    });
    await step('a tab the user opened stays empty when the catalog changes', async () => {
      await app.newTab();
      a.change({ add: [session(9, 'late', ZETA)] });
      await sleep(900);
      return expect((await app.panes()).length === 0, 'the new tab was filled', await app.paneUids());
    });
    await step('Ctrl+T opens an empty tab while the terminal has the focus', async () => {
      const first = (await app.tabs())[0];
      await app.clickApart({ tab: first.id });
      await app.click({ pane: u('zeta-1') });
      const [mark, before] = [a.mark(), (await app.tabs()).length];
      await app.newTabKey();
      await sleep(300);
      const got = { before, after: (await app.tabs()).length, panes: await app.paneUids(), typed: a.since(mark, 'input') };
      if (got.after === before + 1) await app.click({ css: '.tb-tab.is-active .tb-tab-close' }).catch(() => {});
      await app.clickApart({ tab: (await app.tabs()).at(-1).id });
      return expect(got.after === before + 1 && got.panes.length === 0 && got.typed.length === 0, 'no empty tab', got);
    });
    await step('a single click fills the empty tab', async () => {
      const before = (await app.tabs()).length;
      await app.clickApart({ row: u('alpha-1') });
      await uidsEqual(app, [u('alpha-1')], 'the clicked session is not on the stage');
      const after = (await app.tabs()).length;
      return expect(after === before, 'the tab count changed', { before, after });
    });
    await step('a single click on an unopened session only previews it', async () => {
      const [tab, before] = [await activeTab(app), (await app.tabs()).length];
      await app.clickApart({ row: u('alpha-2') });
      await uidsEqual(app, [u('alpha-2')], 'no preview');
      expect((await app.tabs()).length === before, 'the preview made a tab', await app.tabs());
      await app.clickApart({ tab: tab.id });
      await uidsEqual(app, [u('alpha-1')], 'the preview replaced the tab content');
    });
    await step('a single click on an opened session goes to its tab', async () => {
      const before = await activeTab(app);
      await app.clickApart({ row: u('zeta-1') });
      await uidsEqual(app, [u('zeta-1')], 'did not go to the tab that shows it');
      expect((await activeTab(app)).id !== before.id, 'the active tab did not change', before);
    });
    await step('a double click opens one new tab after the pinned tabs and leaves no preview', async () => {
      const first = await activeTab(app);
      await app.rightClick({ tab: first.id });
      await app.choose('固定到最左');
      const before = await app.tabs();
      await app.doubleClick({ row: u('alpha-3') });
      const after = await app.tabs();
      expect(after.length === before.length + 1, 'wrong number of new tabs', { before: before.length, after: after.length });
      const at = after.findIndex((t) => t.active);
      expect(at === after.filter((t) => t.pinned).length, 'the new tab is not right after the pinned ones', after);
      await uidsEqual(app, [u('alpha-3')], 'wrong stage');
      await app.clickApart({ tab: first.id });
      await uidsEqual(app, [u('zeta-1')], 'a preview was left behind');
      return { at, tabs: after.length };
    });
    await step('a double click on an opened session makes no second tab', async () => {
      const before = (await app.tabs()).length;
      await app.doubleClick({ row: u('alpha-3') });
      await uidsEqual(app, [u('alpha-3')], 'did not go to its tab');
      const after = (await app.tabs()).length;
      return expect(after === before, 'a duplicate tab appeared', { before, after });
    });
    await shot('startup');
  } },

  devices: { hosts: () => [hostA(), hostB()], async run({ app, step, shot, hosts: [a, b] }) {
    const zeta = a.uid(a.named('zeta-1')), beta = b.uid(b.named('beta-1'));
    let layout;
    await step('sessions of two hosts share one tab', async () => {
      await firstBlankFilled(app);
      if (!(await app.paneUids()).includes(zeta)) { await app.newTab(); await app.clickApart({ row: zeta }); }
      if (!(await app.paneUids()).includes(beta)) await splitWith(app, beta);
      await app.grab({ css: '.split-resizer' }, [await app.point({ css: '.split-resizer' }).then((p) => ({ x: p.x + 90, y: p.y }))]);
      await app.release();
      layout = await app.panes();
      return expect(layout.length === 2 && !near(layout[0].rect.w, layout[1].rect.w, 40), 'no uneven split', layout);
    });
    await step('unchecking a host disconnects it and keeps its pane in place, without input', async () => {
      await toggleDevice(app, 'Host B');
      await until(() => b.conns.size === 0, 'Host B to be disconnected');
      await until(async () => !(await app.rows()).some((r) => r.key.startsWith('hostb::')), 'its rows to leave');
      const now = await app.panes();
      expect(sameRects(layout, now), 'panes moved', { before: layout, now });
      const [ma, mb] = [a.mark(), b.mark()];
      await app.click({ pane: beta });
      await app.type('q');
      await sleep(300);
      expect(a.since(ma, 'input').length === 0 && b.since(mb).length === 0, 'input went somewhere', { a: a.since(ma), b: b.since(mb) });
      await app.click({ pane: zeta });
      await app.type('q');
      await until(() => a.since(ma, 'input').some((f) => f.payload.ref === a.named('zeta-1').ref), 'the other host to keep taking input');
      await shot('devices-unchecked');
    });
    await step('checking it again reconnects, lists and restores the same pane', async () => {
      const mark = b.mark();
      await toggleDevice(app, 'Host B');
      await until(() => b.since(mark, 'list').length > 0, 'a fresh list request');
      await until(() => b.since(mark, 'subscribe').some((f) => f.payload.ref === b.named('beta-1').ref), 'the pane to subscribe again');
      const now = await app.panes();
      expect(sameRects(layout, now), 'panes moved', { before: layout, now });
      await app.click({ pane: beta });
      await app.type('q');
      await until(() => b.since(mark, 'input').length > 0, 'the pane to take input again');
    });
    await step('a chosen folder whose host is unchecked falls back to all and is not chosen again', async () => {
      await app.click({ space: b.space(OMEGA) });
      expect(await selectedSpace(app) === b.space(OMEGA), 'folder not selected', await selectedSpace(app));
      await toggleDevice(app, 'Host B');
      await until(async () => (await selectedSpace(app)) === 'all', 'the selection to fall back');
      await toggleDevice(app, 'Host B');
      await until(async () => (await app.spaces()).some((s) => s.key === b.space(OMEGA)), 'the folder to return');
      return expect(await selectedSpace(app) === 'all', 'the folder was chosen again', await selectedSpace(app));
    });
    const allOff = async () => {
      expect(a.conns.size + b.conns.size === 0, 'a host is connected', { a: a.conns.size, b: b.conns.size });
      expect((await app.rows()).length === 0, 'rows remain', await app.rows());
      expect(await app.call('has', '.sidebar-devices'), 'no device control', false);
      expect(!/WSL/.test(await app.call('text')), 'a WSL fault is shown', (await app.call('text')).slice(0, 600));
      const now = await app.panes();
      return expect(now.length === 2, 'the workspace is hidden', now);
    };
    await step('with every host unchecked the workspace and the device control stay', async () => {
      await toggleDevice(app, 'all');
      await until(() => a.conns.size + b.conns.size === 0, 'both hosts to be disconnected');
      await sleep(500);
      await shot('devices-none');
      return allOff();
    });
    await step('every host stays unchecked after a restart', async () => {
      const marks = [a.mark(), b.mark()];
      await app.restart();
      await sleep(2500);
      expect(a.since(marks[0]).length + b.since(marks[1]).length === 0, 'an unchecked host was contacted', { a: a.since(marks[0]), b: b.since(marks[1]) });
      return allOff();
    });
  } },

  close: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const open = async (name) => {
      const uid = a.uid(a.named(name));
      if (!(await app.paneUids()).includes(uid)) await app.openTab(uid);
      await uidsEqual(app, [uid], name + ' did not open');
      return uid;
    };
    const kept = async (uid) => {
      await app.reveal(uid);
      expect((await app.paneUids()).includes(uid), 'the pane is gone', await app.paneUids());
    };
    await step('cancelling the confirmation sends nothing', async () => {
      await firstBlankFilled(app);
      const mark = a.mark();
      await askClose(app, a.uid(a.named('zeta-2')));
      await app.click({ css: '.chr-dialog button', text: '取消' });
      await sleep(400);
      return expect(a.since(mark, 'close_session').length === 0, 'a request was sent', a.since(mark));
    });
    for (const [name, resultFirst] of [['zeta-2', true], ['alpha-2', false]]) {
      await step('a close completes only with both the result and the catalog, ' + (resultFirst ? 'result' : 'catalog') + ' first', async () => {
        const target = a.named(name);
        const uid = await open(name);
        const [tabs, from] = [(await app.tabs()).length, await toastCount(app)];
        let request;
        a.onClose = (p) => { request = p; };
        await confirmClose(app, uid);
        await until(() => request, 'the close request');
        expect(request.ref === target.ref, 'wrong session', request);
        const halves = [() => a.broadcast('close_session_result', { req_id: request.req_id, ok: true }), () => a.change({ remove: [target] })];
        if (!resultFirst) halves.reverse();
        halves[0]();
        await sleep(900);
        expect((await app.paneUids()).includes(uid), 'the pane left too early', await app.paneUids());
        expect((await app.toasts()).slice(from).length === 0, 'reported too early', await app.toasts());
        halves[1]();
        await toast(app, 'Agent 已关闭', from);
        await until(async () => !(await app.paneUids()).includes(uid), 'the pane to go');
        const after = (await app.tabs()).length;
        return expect(after === tabs, 'the emptied tab did not stay', { tabs, after });
      });
    }
    await step('a session that only leaves the catalog fades from the list and keeps its pane', async () => {
      const target = a.named('alpha-3');
      const uid = await open('alpha-3');
      const before = await app.panes();
      const frames = app.call('sampleRow', uid, 900);
      a.change({ remove: [target] });
      const seen = await frames;
      const gone = seen.find((f) => f.opacity === null)?.t;
      const faded = seen.some((f) => f.opacity !== null && f.opacity < 0.9);
      const now = await app.panes();
      expect(sameRects(before, now), 'the pane changed', { before, now });
      expect(gone !== undefined && gone >= 100 && gone <= 700 && faded, 'the row did not fade', { gone, faded });
      const mark = a.mark();
      a.change({ add: [target] });
      await until(async () => (await app.rows()).some((r) => r.key === uid), 'the row to return');
      await app.click({ pane: uid });
      await app.type('q');
      await until(() => a.since(mark, 'input').length > 0, 'the pane to work again');
      return { goneAfterMs: gone };
    });
    await step('a typed refusal ends the wait and removes nothing', async () => {
      const uid = await open('alpha-3');
      const from = await toastCount(app);
      a.onClose = (p) => a.broadcast('close_session_result', { req_id: p.req_id, ok: false, reason: 'unsupported_type' });
      await confirmClose(app, uid);
      await toast(app, '远端不支持关闭 Agent；本地工作区保持不变', from);
      await sleep(400);
      await kept(uid);
      await app.rightClick({ row: uid });
      const item = (await app.menu())?.find((i) => i.text === '关闭');
      await app.dismissMenu();
      return expect(item && !item.disabled, 'still waiting', item);
    });
    await step('an untyped error is only a hint; the wait ends after ten seconds', async () => {
      const uid = await open('alpha-3');
      const from = await toastCount(app);
      let sent;
      a.onClose = () => { sent = Date.now(); a.broadcast('error', { code: 'unsupported_type', reason: 'unknown frame type' }); };
      await confirmClose(app, uid);
      await toast(app, '远端可能不支持关闭 Agent；本地工作区保持不变，关闭状态待核', from);
      const late = await toast(app, '关闭请求超时，状态待核', from, 13000);
      await kept(uid);
      return expect(near(late.at - sent, 10000, 1200), 'wrong wait', late.at - sent);
    });
    await step('losing the host while waiting leaves the outcome open', async () => {
      const uid = await open('alpha-3');
      const from = await toastCount(app);
      a.onClose = () => a.drop();
      await confirmClose(app, uid);
      await toast(app, '连接已断开，关闭状态待核', from);
      await until(() => a.conns.size > 0, 'the host to reconnect', 15000);
      await kept(uid);
    });
    await step('a session that comes back under a new id keeps its pane', async () => {
      const old = a.named('alpha-1');
      await open('alpha-1');
      const before = await app.panes();
      const fresh = { ...old, ref: session(30).ref };
      const mark = a.mark();
      a.change({ remove: [old], add: [fresh] });
      await until(async () => (await app.paneUids())[0] === a.uid(fresh), 'the pane to follow the new id');
      const now = await app.panes();
      expect(now.length === 1 && ['x', 'y', 'w', 'h'].every((k) => near(now[0].rect[k], before[0].rect[k])), 'the pane moved', { before, now });
      await until(() => a.since(mark, 'subscribe').some((f) => f.payload.ref === fresh.ref), 'the new id to be subscribed');
    });
    await step('two sessions with the same name are not guessed at', async () => {
      const twins = [session(6, 'twin', ALPHA), session(7, 'twin', ALPHA)];
      a.change({ add: twins });
      const uid = a.uid(twins[0]);
      await app.openTab(uid);
      a.change({ remove: twins, add: [session(60, 'twin', ALPHA), session(70, 'twin', ALPHA)] });
      await sleep(1200);
      return uidsEqual(app, [uid], 'the pane was given to one of them');
    });
    await shot('close');
  } },

  drag: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const u = (name) => a.uid(a.named(name));
    const names = ['zeta-1', 'alpha-1'];
    const edge = async () => { const p = (await app.panes()).at(-1).rect; return { x: p.x + p.w * 0.9, y: p.y + p.h / 2 }; };
    const offTab = async (tab) => { const p = await app.point({ tab }); return { x: p.x, y: p.y + 60 }; };
    let source, home;
    await step('two tabs, one session each', async () => {
      await firstBlankFilled(app);
      source = await activeTab(app);
      await app.openTab(u('alpha-1'));
      home = await activeTab(app);
      return expect(source && home && home.id !== source.id, 'no second tab', await app.tabs());
    });
    await step('dragging another tab to the stage adds its session and leaves that tab as it was', async () => {
      const [mark, tabs] = [a.mark(), (await app.tabs()).length];
      await app.grab({ tab: source.id }, [await offTab(source.id), await edge()], 280);
      await shot('drag-tab');
      await app.release();
      await uidsEqual(app, [u(names[1]), u(names[0])], 'wrong panes');
      expect((await app.tabs()).length === tabs, 'the tab count changed', await app.tabs());
      await app.clickApart({ tab: source.id });
      await uidsEqual(app, [u(names[0])], 'the source tab changed');
      await app.clickApart({ tab: home.id });
      const repeats = a.since(mark, 'subscribe').filter((f) => f.duplicate);
      return expect(repeats.length === 0, 'subscribed twice', repeats);
    });
    await step('the active tab cannot be dropped on its own stage', async () => {
      const before = await app.panes();
      await app.grab({ tab: home.id }, [await offTab(home.id), await edge()], 280);
      await app.release();
      const now = await app.panes();
      return expect(sameRects(before, now), 'the stage changed', now);
    });
    await step('an empty tab cannot be dropped on the stage', async () => {
      await app.newTab();
      const empty = await activeTab(app);
      await app.clickApart({ tab: home.id });
      const before = await app.panes();
      expect(before.length === 2, 'lost the split', before);
      await app.grab({ tab: empty.id }, [await offTab(empty.id), await edge()], 280);
      await app.release();
      const now = await app.panes();
      return expect(sameRects(before, now), 'the stage changed', now);
    });
    await step('moving a divider tells the host nothing until release, then once per session', async () => {
      const before = await app.panes();
      const p = await app.point({ css: '.split-resizer' });
      await sleep(1200);
      const mark = a.mark();
      await app.grab({ css: '.split-resizer' }, [{ x: p.x + 120, y: p.y }, { x: p.x + 70, y: p.y }, { x: p.x + 100, y: p.y }]);
      await sleep(600);
      const held = a.since(mark, 'resize', 'subscribe');
      await app.release();
      await sleep(1200);
      const sent = a.since(mark, 'resize', 'subscribe');
      const now = await app.panes();
      expect(held.length === 0, 'sent while held', held);
      expect(near(now[0].rect.w - before[0].rect.w, 100, 2), 'the divider is not where it was released', { before, now });
      return expect(sent.length === 2 && sent.every((f) => f.type === 'resize') && new Set(sent.map((f) => f.payload.ref)).size === 2, 'not one resize each', sent);
    });
    await step('the divider takes the keyboard and moves one pixel per arrow', async () => {
      const [divider] = await app.call('dividers');
      expect(divider.role === 'separator' && divider.focusable && await app.call('focusDivider'), 'cannot be focused', divider);
      const before = await app.panes();
      await app.arrowRight();
      await sleep(300);
      const now = await app.panes();
      return expect(near(now[0].rect.w - before[0].rect.w, 1, 0.3), 'wrong step', now[0].rect.w - before[0].rect.w);
    });
    await step('a sidebar row dropped on the tab strip opens in the active tab', async () => {
      const tabs = await app.tabs();
      await app.reveal(u('alpha-2'));
      const row = (await app.rows()).find((r) => r.key === u('alpha-2')).rect;
      const strip = tabs.find((t) => t.active).rect;
      await app.grab({ row: u('alpha-2') }, [{ x: row.x + row.w + 40, y: middle(row).y }, middle(strip)]);
      await app.release();
      await until(async () => (await app.paneUids()).includes(u('alpha-2')), 'the dropped session');
      const now = await app.tabs();
      return expect(now.length === tabs.length && now.find((t) => t.active).id === tabs.find((t) => t.active).id, 'opened elsewhere', now);
    });
    await shot('drag');
  } },

  pins: { hosts: () => [hostA(), hostB()], async run({ app, step, shot, hosts: [a, b] }) {
    // Two hosts share the alpha path, so both rows read "srv/alpha" and sort after "omega".
    const [za, aa, ab, ob] = [a.space(ZETA), a.space(ALPHA), b.space(ALPHA), b.space(OMEGA)];
    const order = async (groups) => {
      const flat = groups.map((g) => [].concat(g));
      const fits = (keys) => { let at = 0; return keys.length === flat.flat().length && flat.every((g) => { const part = keys.slice(at, at += g.length); return g.every((k) => part.includes(k)); }); };
      await until(async () => fits(keysOf(await app.spaces())), 'the order').catch(() => {});
      const got = keysOf(await app.spaces());
      return expect(fits(got), 'wrong order', got);
    };
    const labels = async (space) => (await app.menuOf({ space }))?.map((i) => i.text) ?? null;
    const pinnedKeys = async () => (await app.spaces()).filter((s) => s.pinned).map((s) => s.key);
    await step('all spaces and favourites have no menu; a folder offers new agent and pin', async () => {
      await until(async () => (await app.spaces()).length === 6, 'every folder', 6000);
      const got = { all: await labels('all'), fav: await labels('fav'), folder: await labels(za) };
      return expect(got.all === null && got.fav === null && JSON.stringify(got.folder) === JSON.stringify(['新建 Agent', '固定']), 'wrong menus', got);
    });
    await step('pinning moves the folder below favourites, marks it, and stays on this computer', async () => {
      const marks = [a.mark(), b.mark()];
      await app.rightClick({ space: za });
      await app.choose('固定');
      await order(['all', 'fav', za, ob, [aa, ab]]);
      expect(JSON.stringify(await pinnedKeys()) === JSON.stringify([za]), 'wrong mark', await pinnedKeys());
      expect(await app.call('stored', 'corral.pinnedDirectories') === JSON.stringify([ZETA]), 'wrong record', await app.call('stored', 'corral.pinnedDirectories'));
      await sleep(400);
      const wire = [...a.since(marks[0]), ...b.since(marks[1])];
      return expect(wire.length === 0, 'a host was told', wire);
    });
    await step('one path on two hosts is pinned as two rows together, sorted by name', async () => {
      await app.rightClick({ space: aa });
      await app.choose('固定');
      await order(['all', 'fav', [aa, ab], za, ob]);
      const got = await pinnedKeys();
      await shot('pins');
      return expect(got.length === 3 && got.includes(ab), 'the other host was left out', got);
    });
    await step('a pin outlives its sessions and leaves the selection alone', async () => {
      await app.click({ space: 'fav' });
      const [fromA, fromB] = [a, b].map((h) => h.sessions.filter((s) => s.cwd === ALPHA));
      a.change({ remove: fromA });
      b.change({ remove: fromB });
      await order(['all', 'fav', za, ob]);
      expect(await selectedSpace(app) === 'fav', 'selection moved', await selectedSpace(app));
      a.change({ add: fromA });
      b.change({ add: fromB });
      await order(['all', 'fav', [aa, ab], za, ob]);
      return expect((await pinnedKeys()).length === 3 && await selectedSpace(app) === 'fav', 'pin or selection lost', await app.spaces());
    });
    await step('a pin outlives unchecking its host', async () => {
      await toggleDevice(app, 'Host B');
      await order(['all', 'fav', aa, za]);
      await toggleDevice(app, 'Host B');
      await order(['all', 'fav', [aa, ab], za, ob]);
      return expect((await pinnedKeys()).length === 3, 'pin lost', await pinnedKeys());
    });
    await step('a pin outlives a restart', async () => {
      await app.restart();
      await order(['all', 'fav', [aa, ab], za, ob]);
      const menu = await labels(za);
      return expect(JSON.stringify(menu) === JSON.stringify(['新建 Agent', '取消固定']), 'wrong menu', menu);
    });
    await step('bottom-up mirrors the whole list', async () => {
      await chooseView(app, '自下往上');
      await order([ob, za, [aa, ab], 'fav', 'all']);
      await shot('pins-bottom-up');
      await chooseView(app, '自上而下');
    });
    await step('unpinning returns the folder to its sorted place', async () => {
      await app.rightClick({ space: aa });
      await app.choose('取消固定');
      await order(['all', 'fav', za, ob, [aa, ab]]);
      return expect(JSON.stringify(await pinnedKeys()) === JSON.stringify([za]), 'wrong marks', await pinnedKeys());
    });
  } },

  branch: { hosts: () => [new Host({ id: 'local', name: 'Host A', port: hostPort, sessions: ['/w/feature-login', '/w/branch', '/w/main', '/w/feature/main', '/w/plain', '/w/branches'].map((cwd, i) => session(i + 1, 's' + i, cwd)) })], async run({ app, step, shot, hosts: [a] }) {
    await step('branch folders show the branch icon, judged by the last part of the path', async () => {
      await until(async () => (await app.spaces()).length === 8, 'every folder', 6000);
      const got = Object.fromEntries((await app.spaces()).map((s) => [s.key.replace('local::', ''), { icon: s.icon, name: s.name }]));
      await shot('branch');
      const want = { '/w/feature-login': 'branch', '/w/branch': 'branch', '/w/main': 'folder', '/w/feature/main': 'folder', '/w/plain': 'folder', '/w/branches': 'folder' };
      expect(got['/w/feature/main'].name === 'feature/main', 'fixture shows no parent part', got);
      return expect(Object.entries(want).every(([k, v]) => got[k]?.icon === v), 'wrong icons', got);
    });
    await step('the branch icon is drawn, and differs from the folder icon', async () => {
      const got = await app.eval("Object.fromEntries(['branch','folder'].map((k) => { const el = document.querySelector('.spaces-row [data-space-icon=' + k + ']'); const svg = el?.matches('svg') ? el : el?.querySelector('svg'); const r = svg?.getBoundingClientRect(); return [k, svg ? { w: r.width, h: r.height, stroke: getComputedStyle(svg).stroke, shape: svg.innerHTML } : null]; }))");
      return expect(got.branch && got.folder && near(got.branch.w, 15) && near(got.branch.h, 15) && got.branch.shape && got.branch.shape !== got.folder.shape && got.branch.stroke === got.folder.stroke, 'wrong drawing', got);
    });
  } },

  gather: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const u = (name) => a.uid(a.named(name));
    const ADD = '添加到当前标签页';
    const offers = async (name) => (await app.menuOf({ row: u(name) }))?.map((i) => i.text) ?? [];
    let source;
    await step('add to the current tab puts the session right of the focused pane and focuses it', async () => {
      await firstBlankFilled(app);
      source = await activeTab(app);
      await app.openTab(u('alpha-1'));
      const [mark, tabs] = [a.mark(), (await app.tabs()).length];
      expect((await offers('zeta-1'))[0] === ADD, 'not the first item', await offers('zeta-1'));
      await app.rightClick({ row: u('zeta-1') });
      await app.choose(ADD);
      await uidsEqual(app, [u('alpha-1'), u('zeta-1')], 'wrong panes');
      const panes = await app.panes();
      expect(panes[1].active && !panes[0].active, 'the new pane has no focus', panes);
      expect((await app.tabs()).length === tabs, 'the tab count changed', await app.tabs());
      await shot('gather');
      return expect(a.since(mark, 'close_session').length === 0, 'a close was sent', a.since(mark));
    });
    await step('a session already in the tab is not offered again', async () => {
      const got = await offers('zeta-1');
      return expect(got.length > 0 && !got.includes(ADD), 'still offered', got);
    });
    await step('nothing is offered when the window is too narrow', async () => {
      expect((await offers('alpha-2')).includes(ADD), 'not offered at full width', await offers('alpha-2'));
      const { height } = await app.environment();
      await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 400, height, deviceScaleFactor: 0, mobile: false });
      try {
        await sleep(600);
        const got = await offers('alpha-2');
        return expect(got.length > 0 && !got.includes(ADD), 'still offered', got);
      } finally { await app.cdp.send('Emulation.clearDeviceMetricsOverride'); await sleep(600); }
    });
    await step('the tab it came from still shows it', async () => {
      await app.clickApart({ tab: source.id });
      return uidsEqual(app, [u('zeta-1')], 'the source tab changed');
    });
  } },

  peek: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const EXPAND = { css: 'button[aria-label="展开侧栏"]' };
    const floating = () => app.call('matches', '.app-root.is-collapsed .app-left.is-floating');
    const away = { x: 900, y: 500 };
    let before, preferences, mark;
    const hover = async () => { await app.move(away); await sleep(500); await app.move(await app.point(EXPAND)); };
    const show = async () => { await hover(); await until(floating, 'the sidebar to float'); };
    await step('a quick pass over the button does nothing', async () => {
      await firstBlankFilled(app);
      await app.click({ css: 'button[aria-label="折叠侧栏"]' });
      await app.move(away);
      await sleep(900);
      [before, preferences, mark] = [await app.panes(), await app.call('preferences'), a.mark()];
      const p = await app.point(EXPAND);
      await app.move(p);
      await sleep(30);
      await app.move(away);
      await sleep(400);
      return expect(!(await floating()), 'it floated', true);
    });
    await step('resting on the button floats the sidebar over an unmoved stage', async () => {
      await show();
      await sleep(300);
      const rows = await app.rows();
      expect(rows.length > 0, 'the floating sidebar is empty', rows);
      await shot('peek');
      const now = await app.panes();
      expect(sameRects(before, now), 'panes moved', { before, now });
      expect(await app.call('preferences') === preferences, 'a preference was written', await app.call('preferences'));
      return expect(a.since(mark, 'resize', 'subscribe').length === 0, 'the host was told', a.since(mark));
    });
    await step('leaving briefly keeps it; leaving for longer hides it', async () => {
      await show();
      const inside = middle((await app.rows())[0].rect);
      await app.move(inside);
      await app.move(away);
      await sleep(80);
      await app.move(inside);
      await sleep(500);
      expect(await floating(), 'hidden after a brief exit', false);
      await app.move(away);
      const left = Date.now();
      await until(async () => !(await floating()), 'it to hide');
      return expect(Date.now() - left >= 200, 'hidden without grace', Date.now() - left);
    });
    await step('an open menu holds it', async () => {
      await show();
      await app.rightClick({ row: (await app.rows())[0].key });
      expect(await app.menu(), 'no menu', null);
      await app.move(away);
      await sleep(800);
      expect(await floating(), 'hidden under its own menu', false);
      await app.press(away);
      await until(async () => !(await floating()), 'it to hide once the menu closed');
      const now = await app.panes();
      expect(sameRects(before, now), 'panes moved', { before, now });
      return expect(a.since(mark, 'resize', 'subscribe').length === 0, 'the host was told', a.since(mark));
    });
    await step('clicking the button keeps the sidebar open and remembers it', async () => {
      await show();
      await app.press(await app.point(EXPAND));
      await until(async () => !(await app.call('matches', '.app-root.is-collapsed')), 'the sidebar to dock');
      await sleep(500);
      expect(await app.call('stored', 'corral.collapsed') === 'false', 'not remembered', await app.call('stored', 'corral.collapsed'));
      const now = await app.panes();
      return expect(now[0].rect.x > before[0].rect.x + 100, 'the stage did not make room', now);
    });
  } },

  follow: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    const [zeta, alpha] = [a.named('zeta-1'), a.named('alpha-1')];
    const tab = {};
    const shows = async (space, uid) => {
      await until(async () => (await selectedSpace(app)) === space && (await app.rows()).some((r) => r.key === uid && r.active), 'the sidebar').catch(() => {});
      const got = { selected: await selectedSpace(app), active: (await app.rows()).find((r) => r.active)?.key };
      return expect(got.selected === space && got.active === uid, 'the sidebar shows something else', got);
    };
    await step('with default settings the sidebar follows the tab', async () => {
      await firstBlankFilled(app);
      expect(await app.call('stored', 'directoryTracking') !== 'true', 'not the default', await app.call('stored', 'directoryTracking'));
      tab.zeta = (await activeTab(app)).id;
      await app.click({ space: 'all' });
      await app.openTab(a.uid(alpha));
      tab.alpha = (await activeTab(app)).id;
      await shows(a.space(ALPHA), a.uid(alpha));
      await app.clickApart({ tab: tab.zeta });
      return shows(a.space(ZETA), a.uid(zeta));
    });
    await step('a folder chosen by hand survives a refresh', async () => {
      await app.click({ space: a.space(ALPHA) });
      a.change({ update: [{ ...zeta, title: 'refreshed' }] });
      await sleep(900);
      return expect(await selectedSpace(app) === a.space(ALPHA), 'the choice was pulled back', await selectedSpace(app));
    });
    await step('following never opens a closed group', async () => {
      const heads = '.sidebar-group-head-agents .sidebar-group-btn';
      await app.click({ css: heads });
      expect(!(await app.call('has', '.agents-viewport')), 'the group did not close', true);
      await app.clickApart({ tab: tab.alpha });
      await app.clickApart({ tab: tab.zeta });
      await sleep(500);
      const got = { selected: await selectedSpace(app), opened: await app.call('has', '.agents-viewport') };
      await shot('follow-closed-group');
      if (!got.opened) await app.click({ css: heads });
      return expect(!got.opened && got.selected === a.space(ZETA), 'opened or not followed', got);
    });
    const report = async (text) => { await until(() => [...a.conns].some((c) => c.live.has(zeta.ref)), 'a live terminal'); a.output(zeta.ref, '\x1b]7;' + text + '\x07'); await sleep(700); };
    await step('a folder the terminal reports is ignored by default', async () => {
      await app.clickApart({ tab: tab.zeta });
      await report('file://fixture' + ALPHA);
      return shows(a.space(ZETA), a.uid(zeta));
    });
    await step('with folder tracking on, the reported folder holds the session until the next catalog', async () => {
      await app.click({ css: '[aria-label="设置"]' });
      await app.click({ css: '.chr-setting-dir-tracking' });
      await app.click({ css: '[aria-label="关闭设置"]' });
      await app.clickApart({ tab: tab.zeta });
      await report('file://fixture' + ALPHA);
      await shows(a.space(ALPHA), a.uid(zeta));
      await shot('follow-reported');
      a.change({ update: [{ ...a.named('alpha-2'), title: 'next catalog' }] });
      return shows(a.space(ZETA), a.uid(zeta));
    });
  } },

  create: { hosts: () => [hostA()], async run({ app, step, shot, hosts: [a] }) {
    let request;
    const submit = async (space, name) => {
      request = null;
      a.onCreate = (p) => { request = p; };
      await openNewAgent(app, space);
      await fillNewAgent(app, name);
      return until(() => request, 'the create request');
    };
    const accept = (made) => a.broadcast('create_agent_result', { req_id: request.req_id, ok: true, ref: made.ref, name: made.name, naming: 'cli' });
    await step('Ctrl+N opens the dialog for the chosen folder; cancelling sends nothing', async () => {
      await firstBlankFilled(app);
      await app.click({ space: a.space(ALPHA) });
      const mark = a.mark();
      await app.newAgent();
      await until(() => app.call('has', '#new-agent-name'), 'the dialog');
      const text = await app.eval("document.querySelector('.chr-dialog-sub')?.textContent");
      await app.escape();
      await until(async () => !(await app.call('has', '#new-agent-name')), 'the dialog to close');
      expect(text.includes('alpha'), 'wrong folder', text);
      return expect(a.since(mark, 'create_agent').length === 0, 'a request was sent', a.since(mark));
    });
    await step('a new agent opens in its own tab after the pinned ones, once the catalog has it', async () => {
      const pinned = await activeTab(app);
      await app.rightClick({ tab: pinned.id });
      await app.choose('固定到最左');
      const [before, from] = [await app.tabs(), await toastCount(app)];
      const made = session(40, 'made-1', ALPHA);
      await submit(a.space(ALPHA), 'made-1');
      expect(request.workspace === ALPHA && a.sessions.some((s) => s.cwd === ALPHA && s.ref === request.anchor_ref), 'wrong target', request);
      accept(made);
      a.change({ add: [session(41, 'stranger', ALPHA)] });
      await sleep(900);
      expect((await app.tabs()).length === before.length && (await app.toasts()).length === from, 'opened too early', { tabs: await app.tabs(), toasts: await app.toasts() });
      a.change({ add: [made] });
      await toast(app, 'Agent 已创建', from);
      await uidsEqual(app, [a.uid(made)], 'the new agent is not on the stage');
      const after = await app.tabs();
      expect(!(await app.call('has', '#new-agent-name')), 'the dialog stayed', true);
      await shot('create');
      return expect(after.length === before.length + 1 && after.findIndex((t) => t.active) === after.filter((t) => t.pinned).length, 'no tab of its own', after);
    });
    await step('a new agent fills an empty current tab', async () => {
      await app.newTab();
      const before = (await app.tabs()).length;
      const made = session(42, 'made-2', ALPHA);
      await submit(a.space(ALPHA), 'made-2');
      accept(made);
      a.change({ add: [made] });
      await uidsEqual(app, [a.uid(made)], 'the new agent is not on the stage');
      const after = (await app.tabs()).length;
      return expect(after === before, 'a second tab appeared', { before, after });
    });
    await step('losing the host while waiting leaves the outcome open and opens nothing later', async () => {
      const [stage, from] = [await app.paneUids(), await toastCount(app)];
      const made = session(43, 'made-3', ALPHA);
      await submit(a.space(ALPHA), 'made-3');
      a.sessions.push(made);
      a.drop();
      await toast(app, '连接已断开，创建状态待核', from);
      await until(() => a.conns.size > 0, 'the host to reconnect', 15000);
      if (await app.call('has', '#new-agent-name')) await app.escape();
      await app.reveal(a.uid(made));
      await sleep(600);
      return uidsEqual(app, stage, 'the agent was opened anyway');
    });
  } },

  tmux: { real: true, hosts: () => [], async run({ app, step, shot }) {
    const [name, folder] = [arg('real-session'), arg('real-folder')];
    await step('a folder reported inside real tmux: does it reach the app, and does the app follow it', async () => {
      const uid = await until(async () => (await app.eval("[...document.querySelectorAll('.agents-row')].filter((el) => el.textContent.includes(" + JSON.stringify(name) + ")).map((el) => el.dataset.agentKey)"))[0], 'the real session', 10000);
      await app.click({ css: '[aria-label="设置"]' });
      await app.click({ css: '.chr-setting-dir-tracking' });
      await app.click({ css: '[aria-label="关闭设置"]' });
      await app.openTab(uid);
      await app.click({ pane: uid });
      app.bytes.length = 0;
      await app.type("printf '\\033]7;file://localhost" + folder + "\\007E2E%s\\n' SEEN");
      await app.enter();
      await until(() => Buffer.concat(app.bytes).includes('E2ESEEN'), 'the shell to run the command', 8000);
      await sleep(1500);
      const got = { reachedApp: Buffer.concat(app.bytes).includes('\x1b]7;file://localhost' + folder), selected: await selectedSpace(app) };
      await shot('tmux');
      if (!got.reachedApp) receipt.unverified.push('tmux did not pass the folder report on to the app; following it has not been seen with real tmux');
      return expect(got.reachedApp && got.selected?.endsWith('::' + folder), got.reachedApp ? 'received but not followed' : 'the report never reached the app', got);
    });
  } },
};

/* ——— run ——— */

const wanted = arg('only') ? arg('only').split(',') : Object.keys(cases).filter((name) => !cases[name].real);
const realUrl = arg('real-url');
try {
  if (!options.out || !options.commit || wanted.some((name) => !cases[name])) throw new Error('usage: see the top of this file');
  if (existsSync(options.out)) throw new Error('the output folder already exists: ' + options.out);
  if ([debugPort, hostPort, hostPort + 1].some((p) => !Number.isInteger(p) || p < 1025 || p > 65535 || p === 9900)) throw new Error('bad port');
  if (wanted.includes('tmux')) {
    const url = new URL(realUrl ?? 'missing:');
    if (url.hostname !== '127.0.0.1' || !url.port || url.port === '9900' || !arg('real-token-file') || !arg('real-session') || !arg('real-folder')) throw new Error('the tmux case needs a test-only daemon on 127.0.0.1, never port 9900');
  }
  assertIsolated(options);
  mkdirSync(options.out, { recursive: true });
} catch (error) {
  console.error('NOT RUN: ' + error.message);
  process.exit(2);
}

const out = resolve(options.out);
for (const name of wanted) {
  const { hosts: make, run, real } = cases[name];
  const hosts = make();
  const devices = real ? [{ id: 'local', name: 'Real tmux', url: realUrl, token: readFileSync(arg('real-token-file'), 'utf8').trim() }] : hosts.map((h) => h.device);
  const app = new App({ ...options, debugPort, profile: join(out, 'profile-' + name), devices });
  const step = (title, body) => receipt.step(name + ' · ' + title, body);
  let ready = false;
  try {
    ready = await step('the app starts on its test hosts', async () => {
      for (const host of hosts) await host.start();
      await app.start();
      await until(async () => (await app.rows()).length > 0, 'the session list', 15000);
      const environment = await app.environment();
      receipt.meta.environment ??= environment;
      return expect(environment.native, 'not the desktop shell', environment);
    });
    if (ready) await run({ app, hosts, step, shot: (file) => app.shot(join(out, file + '.png')) });
  } catch (error) {
    receipt.steps.push({ name: name + ' · stopped', ok: false, error: error.message });
  } finally {
    if (ready) {
      await step('no page error, and port 9900 was never contacted', async () => {
        const bad = app.sockets.filter((url) => new URL(url).port === '9900');
        return expect(app.errors.length === 0 && bad.length === 0, 'unexpected', { errors: app.errors, bad });
      });
    }
    if (!ready || receipt.steps.at(-1).ok === false) await app.shot(join(out, name + '-end.png')).catch(() => {});
    await app.dispose().catch((error) => receipt.steps.push({ name: name + ' · clean-up', ok: false, error: error.message }));
    for (const host of hosts) await host.stop();
  }
}
const failed = receipt.write(join(out, 'win-parity-s1.json'));
console.log(receipt.steps.length - failed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

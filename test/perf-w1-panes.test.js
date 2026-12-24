// The production App as Windows on real React and real xterm, with in-memory hosts.
// Contracts: win:diff/draw/settling, win:diff/device/{dispatch,reuse}, win:diff/session/{stable,firstgrid},
// win:diff/layout/storage, shared:layout/residency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import * as page from './perf-dom.js';
import { openApp, leaf, split, tab, session, listing, uid, views, SplitPanes, w } from './perf-app.js';
import { createElement, useLayoutEffect } from 'react';
import { DeviceManager } from '../src/core/devices.js';

const refs = (n) => Array.from({ length: n }, (_, i) => `s${i + 1}`);
const A = (ref) => uid('A', ref);
const on = (list) => list.map((ref) => session(ref));
/** One tab whose panes are `list`, side by side in rows. */
const wall = (list) => list.map((ref) => leaf(A(ref))).reduce((x, y, i) => split(i % 2 ? 'x' : 'y', x, y));
/** Runs `act`, waits until the page has caught up, and says what it rendered. */
async function rendering(act) {
  page.elements.length = 0;
  await act();
  await page.sleep(130); // the catalog's own merging window
  await page.settle();
  return { panes: page.renderedPanes(), sidebars: page.countOf('sidebar') };
}

/* ——— a committed split ——— */
const three = () => ({ hosts: { A: on(['a', 'b', 'c']) }, tabs: [tab('one', split('y', split('x', leaf(A('a')), leaf(A('b'))), leaf(A('c'))))] });

test('closing a split resizes each changed pane once without waiting for the drag debounce, and no other', async (t) => {
  const p = await openApp(t, three());
  const [a, c] = [p.resizes(A('a')).length, p.resizes(A('c')).length];
  const subscribed = p.subscribes(A('a')).length;
  p.stage().onClosePane(A('b'));
  await page.settle();
  assert.equal(p.resizes(A('a')).length - a, 1, 'sent at once');
  assert.equal(p.resizes(A('a')).at(-1).cols, Math.floor(900 / 8));
  await page.sleep(300);
  page.laidOut();
  await page.sleep(150);
  assert.equal(p.resizes(A('a')).length - a, 1, 'and never twice');
  assert.equal(p.resizes(A('c')).length - c, 0, 'its size did not change');
  assert.equal(p.subscribes(A('a')).length, subscribed, 'the stream is kept');
});

test('dragging the window sends nothing until it rests, then one resize per pane', async (t) => {
  const p = await openApp(t, three());
  const count = () => ['a', 'b', 'c'].map((r) => p.resizes(A(r)).length);
  const before = count();
  for (let width = 890; width >= 700; width -= 10) {
    page.stage.width = width;
    page.laidOut();
    await page.sleep(4);
    page.laidOut();
  }
  assert.deepEqual(count(), before);
  await page.settle();
  await page.sleep(250);
  assert.deepEqual(count(), before.map((n) => n + 1));
});

test('a window one pixel narrower sends nothing', async (t) => {
  const p = await openApp(t, three());
  await page.sleep(250);
  const count = () => ['a', 'b', 'c'].map((r) => p.resizes(A(r)).length);
  const before = count();
  page.stage.width -= 1;
  page.laidOut();
  await page.settle();
  page.laidOut();
  await page.sleep(250);
  assert.deepEqual(count(), before);
});

test('one size change is measured once per pane', async (t) => {
  const p = await openApp(t, three());
  page.stage.width = 700;
  page.laidOut();
  await page.sleep(10); // the panes have their new rectangles; their observers have not reported yet
  page.stats.hostReads.length = 0;
  page.laidOut();
  const reads = new Map();
  for (const el of page.stats.hostReads) reads.set(el, (reads.get(el) ?? 0) + 1);
  assert.equal(reads.size, 3, 'every pane changed');
  assert.deepEqual([...reads.values()], [1, 1, 1], 'reads of each pane width');
  await page.sleep(250);
  assert.equal(p.terminal(A('c')).cols, Math.floor(700 / 8));
});

/* ——— dividers ——— */
const nested = () => ({
  hosts: { A: on(['a', 'b', 'c', 'd', 'e']) },
  tabs: [tab('one', split('x', leaf(A('a')), split('y', leaf(A('b')), leaf(A('c'))))), tab('two', split('y', leaf(A('d')), leaf(A('e'))))],
});
const press = (node, y) => ({ button: 0, pointerId: 1, clientX: 600, clientY: y, currentTarget: node, target: node, preventDefault() {}, stopPropagation() {} });

test('a divider drag renders only the panes it moves; the release resizes each of them once', async (t) => {
  const p = await openApp(t, nested());
  const bar = p.tree.querySelectorAll('.split-resizer').find((n) => n.getAttribute('data-axis') === 'y');
  const count = () => ['a', 'b', 'c', 'd', 'e'].map((r) => p.resizes(A(r)).length);
  const before = count();
  const height = () => p.host(A('b')).style.height;
  const was = height();
  page.elements.length = 0;
  page.handlers(bar).onPointerDown(press(bar, 300));
  await page.settle();
  for (const y of [320, 340, 360]) {
    page.handlers(bar).onPointerMove(press(bar, y));
    await page.settle(1);
  }
  assert.notEqual(height(), was, 'the preview follows the pointer');
  assert.deepEqual([...new Set(page.renderedPanes())].filter((r) => r !== 'b' && r !== 'c'), [], 'rendered though its rectangle stayed');
  assert.deepEqual(count(), before, 'nothing is sent while it is held');
  page.handlers(bar).onPointerUp(press(bar, 360));
  await page.settle();
  await page.sleep(300);
  assert.deepEqual(count(), before.map((n, i) => n + (i === 1 || i === 2 ? 1 : 0)));
});

/* ——— frames and presence ——— */
/** Calls into src/ made while `act` runs. */
async function calls(act) {
  const s = new Session();
  s.connect();
  await s.post('Profiler.enable');
  await s.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  await s.post('Profiler.takePreciseCoverage');
  act();
  const { result } = await s.post('Profiler.takePreciseCoverage');
  await s.post('Profiler.stopPreciseCoverage');
  s.disconnect();
  return result.filter((x) => x.url.includes('/tree/src/') || /\/src\/[^/]/.test(x.url) && !x.url.includes('node_modules'))
    .flatMap((x) => x.functions).reduce((n, f) => n + f.ranges[0].count, 0);
}
for (const [what, send] of [
  ['100 frames', (wire) => { for (let i = 0; i < 100; i++) wire.binary('s1', `${i},`); }],
  ['100 presence updates', (wire) => { for (let i = 0; i < 100; i++) wire.receive('presence_update', { ref: 's1', has_mobile: false, mobile_count: 0, desktop_count: 1 }); }],
]) {
  test(`${what} for one session cost the same work with 4 open sessions as with 24`, async (t) => {
    const cost = async (n) => {
      let total;
      await t.test(`${n} sessions`, async (sub) => {
        const p = await openApp(sub, { hosts: { A: on(refs(n)) }, tabs: refs(n).map((r) => tab(r, leaf(A(r)))) });
        total = await calls(() => send(p.wire('A')));
      });
      return total;
    };
    const [few, many] = [await cost(4), await cost(24)];
    assert.ok(few > 0, 'the frames reach the page');
    assert.ok(many - few < 100, `20 more sessions add ${many - few} calls, ${(many - few) / 100} for every one sent`);
  });
}

test('a session on one host gets its own frames in order; the same name on another host gets none', async (t) => {
  const p = await openApp(t, { hosts: { A: on(['s1', 's2']), B: on(['s1']) }, tabs: [tab('one', leaf(A('s1'))), tab('two', split('x', leaf(A('s2')), leaf(uid('B', 's1'))))] });
  for (const [host, ref] of [['A', 's1'], ['A', 's2'], ['B', 's1']]) p.wire(host).snapshot(ref, `${host}-${ref}:`);
  for (let i = 0; i < 40; i++) p.wire('A').binary('s1', `${i},`);
  await page.settle();
  assert.equal(p.text(A('s1')).replaceAll('\n', ''), `A-s1:${Array.from({ length: 40 }, (_, i) => `${i},`).join('')}`, 'hidden or not, it receives');
  assert.equal(p.text(A('s2')), 'A-s2:');
  assert.equal(p.text(uid('B', 's1')), 'B-s1:');
});

test('two receivers of one session are independent, and a second removal does nothing', async (t) => {
  const p = await openApp(t, { hosts: { A: on(['s1', 's2']) }, tabs: [tab('one', split('x', leaf(A('s1')), leaf(A('s2'))))] });
  const { client } = p.pane(A('s1'));
  const got = [[], []];
  const [off0, off1] = got.map((list) => client.onBinary((frame) => list.push(new TextDecoder().decode(frame.data))));
  p.wire('A').binary('s1', '1');
  p.wire('A').binary('s2', 'other');
  off0();
  off0();
  p.wire('A').binary('s1', '2');
  off1();
  p.wire('A').binary('s1', '3');
  assert.deepEqual(got, [['1'], ['1', '2']]);
  p.wire('A').snapshot('s1', 'pane still served');
  await page.settle();
  assert.equal(p.text(A('s1')), 'pane still served');
});

/* ——— what renders ——— */
const eight = () => ({ hosts: { A: on(refs(8)) }, tabs: [tab('one', wall(['s1', 's2'])), ...[3, 5, 7].map((i) => tab(`t${i}`, wall([`s${i}`, `s${i + 1}`])))] });

test('the same catalog again renders none of eight resident panes; a renamed session renders only its own', async (t) => {
  const p = await openApp(t, eight());
  assert.equal(p.tree.querySelectorAll('.pane-host').length, 8);
  assert.deepEqual((await rendering(() => p.wire('A').full(listing(on(refs(8)))))).panes, []);
  const renamed = await rendering(() => p.wire('A').delta({ change: [session('s2', { name: 'renamed' })] }));
  assert.deepEqual([...new Set(renamed.panes)], ['s2']);
});

test('a window width that leaves the sidebar as it is renders neither the sidebar nor a pane', async (t) => {
  const p = await openApp(t, eight());
  const resizeTo = (width) => () => { globalThis.innerWidth = width; window.dispatchEvent(new Event('resize')); };
  t.after(resizeTo(1280));
  assert.deepEqual(await rendering(async () => { for (const x of [1250, 1200, 1100]) { resizeTo(x)(); await page.sleep(5); } }), { panes: [], sidebars: 0 });
  assert.ok((await rendering(resizeTo(500))).sidebars > 0, 'a narrower card is still drawn');
  assert.equal(p.side().cardWidth, 194);
});

test('five changes in one merging window are gathered across hosts once, and the page shows the last of them', async (t) => {
  const p = await openApp(t, { hosts: { A: on(['s1', 's2']), B: on(['s1']) }, tabs: [tab('one', leaf(A('s1')))] });
  const real = Object.getOwnPropertyDescriptor(DeviceManager.prototype, 'workspaces');
  let gathered = 0;
  Object.defineProperty(DeviceManager.prototype, 'workspaces', { ...real, get() { gathered += 1; return real.get.call(this); } });
  t.after(() => Object.defineProperty(DeviceManager.prototype, 'workspaces', real));
  for (const change of [{ add: [session('n1')] }, { add: [session('n2')] }, { remove: ['n1'] }, { change: [session('s2', { name: 'last' })] }, { add: [session('n3')] }]) p.wire('A').delta(change);
  await page.sleep(130);
  await page.settle();
  const shown = p.side().spaces.flatMap((s) => s.sessions).filter((s) => s.deviceId === 'A');
  assert.deepEqual(shown.map((s) => s.ref).sort(), ['n2', 'n3', 's1', 's2']);
  assert.equal(shown.find((s) => s.ref === 's2').name, 'last');
  assert.ok(gathered <= 1, `gathered ${gathered} times`);
});

test('after renders were spared, typing goes to the pane in focus and to the current connection only', async (t) => {
  const p = await openApp(t, { hosts: { A: on(['s1', 's2']) }, tabs: [tab('one', split('x', leaf(A('s1')), leaf(A('s2'))))] });
  const typed = (wire) => wire.sent.filter((f) => JSON.stringify(f).includes('"hello')).map((f) => [f.payload.ref, f.payload.text ?? f.payload.data]);
  await rendering(() => p.wire('A').full(listing(on(['s1', 's2']))));
  p.stage().onFocusPane(A('s2'));
  await page.settle();
  p.terminal(A('s2')).term.input('hello1');
  await page.settle();
  const old = p.wire('A');
  assert.deepEqual(typed(old), [['s2', 'hello1']]);
  old.drop();
  p.terminal(A('s2')).term.input('hello2');
  const next = await p.online('A', on(['s1', 's2']));
  await page.sleep(130);
  await page.settle();
  p.terminal(A('s2')).term.input('hello3');
  await page.settle();
  assert.deepEqual(typed(next), [['s2', 'hello3']], 'nothing typed on the old connection is sent on the new one');
});

/* ——— opening and returning ——— */
test('a ninth session is in the first commit that lays it out; the eight open ones stay mounted, in order', async (t) => {
  const mounts = [];
  const commits = [];
  const Pane = ({ id }) => { useLayoutEffect(() => { mounts.push(id); }, []); return createElement('i', null, id); };
  const order = () => box().querySelectorAll('.pane-host').map((n) => n.getAttribute('data-pane-uid'));
  const Stage = ({ ids }) => {
    useLayoutEffect(() => { commits.push(order()); });
    const tabs = ids.map((id) => tab(id, leaf(id)));
    return createElement(SplitPanes, { root: tabs.at(-1).root, tabs, activeTabId: tabs.at(-1).id, activeUid: ids.at(-1), renderPane: (agent) => createElement(Pane, { id: agent.key }) });
  };
  let shown;
  const box = () => shown?.box ?? document.body;
  Object.assign(page.stage, { width: 900, height: 600 });
  shown = page.show(createElement(Stage, { ids: refs(8) }));
  t.after(() => shown.close());
  await page.settle();
  assert.deepEqual(order(), refs(8));
  mounts.length = commits.length = 0;
  shown.render(createElement(Stage, { ids: refs(9) }));
  await page.settle();
  assert.deepEqual(commits[0], refs(9), 'panes on the page when the new layout is first committed');
  assert.deepEqual(mounts, ['s9'], 'nothing else is built again');
});

test('opening a session subscribes it once; leaving and returning sends nothing', async (t) => {
  const p = await openApp(t, { hosts: { A: on(['s1', 's2', 's3']) }, tabs: [tab('one', wall(['s1', 's2']))] });
  const terminals = views();
  p.side().onOpenAgent(p.side().agents.find((x) => x.ref === 's3').key, 'double');
  await page.settle();
  assert.equal(p.subscribes(A('s3')).length, 1);
  assert.ok(terminals.every((v) => views().includes(v)), 'the open terminals are the same ones');
  await page.sleep(250); // what opening itself sends late has gone out
  const sent = p.wire('A').sent.length;
  const [first, second] = p.bar().tabs.map((x) => x.id);
  for (const id of [first, second, first]) { p.bar().onSelectTab(id); await page.settle(); await page.sleep(150); }
  const geometry = p.wire('A').sent.slice(sent).filter((f) => /subscribe|resize/.test(f.type) && !f.type.startsWith('level2'));
  assert.deepEqual(geometry, []);
});

test('every pane is a direct child of the stage at its own rectangle; a hidden one keeps its split size and takes no input', async (t) => {
  const p = await openApp(t, nested());
  const hosts = p.stageNode().children.filter((n) => n.classList.contains('pane-host'));
  const look = (n) => [n.getAttribute('data-pane-uid').split('::')[1], n.style.left, n.style.top, n.style.width, n.style.height, n.style.visibility, n.style.pointerEvents, n.hasAttribute('inert'), n.getAttribute('aria-hidden'), n.querySelectorAll('.pane-close-btn').length];
  assert.deepEqual(hosts.map(look), [
    ['a', '0px', '0px', '447px', '600px', 'visible', 'auto', false, null, 1],
    ['b', '453px', '0px', '447px', '297px', 'visible', 'auto', false, null, 1],
    ['c', '453px', '303px', '447px', '297px', 'visible', 'auto', false, null, 1],
    ['d', '0px', '0px', '900px', '297px', 'hidden', 'none', true, 'true', 0],
    ['e', '0px', '303px', '900px', '297px', 'hidden', 'none', true, 'true', 0],
  ]);
  assert.deepEqual([p.pane(A('d')).containerWidth, p.pane(A('d')).containerHeight, p.pane(A('d')).isVisible], [900, 297, false]);
});

/* ——— the saved layout ——— */
test('choosing the tab already in front a hundred times writes nothing; a new ratio is written once to each key', async (t) => {
  const p = await openApp(t, nested());
  const keys = [w.MULTI_WORKSPACE_STORAGE_KEY, 'corral.workspace.v1'];
  const writes = () => page.saved.writes.filter((k) => keys.includes(k));
  page.saved.writes.length = 0;
  for (let i = 0; i < 100; i++) { p.bar().onSelectTab('tab-one'); if (i % 25 === 0) await page.settle(1); }
  await page.settle();
  assert.deepEqual(writes(), []);
  p.stage().onSplitResize({ tabId: 'tab-one', path: 'root', ratio: 0.6, startRoot: p.stage().root });
  await page.settle();
  assert.deepEqual(writes().sort(), [...keys].sort());
  assert.equal(page.saved.get(keys[0]), page.saved.get(keys[1]));
  assert.equal(w.loadWorkspaceFromStorage(localStorage).tabs[0].root.ratio, 0.6);
});

// Pure model rules. Contracts: win:diff/layout/storage, win:diff/device/{reuse,dispatch}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeviceManager } from '../src/core/devices.js';
import { Client } from '../src/core/client.js';
import { setGeomTraceEnabled, dumpGeomTrace, resetGeomTrace } from '../src/term/geomTrace.js';
import {
  createMultiWorkspace, saveWorkspaceToStorage, switchWorkspaceTab, smartOpenSession, updateSplitRatio, loadWorkspaceFromStorage,
} from '../src/lib/workspaceLayout.js';
import { MemoryWire, wires, storage } from './stage1-v2-wire-fixture.js';

const [V2, V1] = ['corral.workspace.v2', 'corral.workspace.v1'];
const leaf = (uid) => ({ kind: 'leaf', uid });
const layout = () => createMultiWorkspace({
  tabs: [{ id: 'tab-1', uid: 'tab-1', name: 'one', root: { kind: 'split', axis: 'x', ratio: 0.5, first: leaf('A::1'), second: leaf('A::2') }, activeUid: 'A::1', pinned: false },
    { id: 'tab-2', uid: 'tab-2', name: 'two', root: leaf('A::3'), activeUid: 'A::3', pinned: false }],
  activeTabId: 'tab-1',
});
/** Storage that records every write and can refuse a key or its reads. */
function recording() {
  const mem = storage();
  const r = { writes: [], refuse: null, unreadable: false, value: (k) => mem.getItem(k) };
  r.store = {
    getItem(k) { if (r.unreadable) throw new Error('SecurityError'); return mem.getItem(k); },
    setItem(k, v) { if (r.refuse === k) throw new Error('QuotaExceededError'); r.writes.push(k); mem.setItem(k, v); },
    removeItem: mem.removeItem,
  };
  return r;
}

test('saving an unchanged layout writes nothing; a changed one writes the same text to both keys', () => {
  const r = recording();
  const state = layout();
  saveWorkspaceToStorage(state, r.store);
  assert.deepEqual(r.writes, [V2, V1]);
  saveWorkspaceToStorage(state, r.store);
  saveWorkspaceToStorage(layout(), r.store);
  assert.deepEqual(r.writes, [V2, V1], 'the stored text is already this one');
  saveWorkspaceToStorage(updateSplitRatio(state, { tabId: 'tab-1', path: 'root', ratio: 0.6 }), r.store);
  assert.deepEqual(r.writes, [V2, V1, V2, V1]);
  assert.equal(r.value(V1), r.value(V2));
  assert.equal(loadWorkspaceFromStorage(r.store).tabs[0].root.ratio, 0.6);
});

test('a key that could not be written is tried again at the next save, and only that key', () => {
  const r = recording();
  r.refuse = V1;
  saveWorkspaceToStorage(layout(), r.store);
  assert.deepEqual([r.writes, r.value(V1)], [[V2], null]);
  r.refuse = null;
  saveWorkspaceToStorage(layout(), r.store);
  assert.deepEqual(r.writes, [V2, V1]);
  assert.equal(r.value(V1), r.value(V2));
});

test('a stored value that cannot be read, or that another program changed, is written again', () => {
  const r = recording();
  saveWorkspaceToStorage(layout(), r.store);
  r.store.setItem(V2, 'changed elsewhere');
  r.writes.length = 0;
  saveWorkspaceToStorage(layout(), r.store);
  assert.ok(r.writes.includes(V2));
  r.unreadable = true;
  r.writes.length = 0;
  saveWorkspaceToStorage(layout(), r.store);
  assert.deepEqual(r.writes, [V2, V1]);
});

test('choosing the tab already in front keeps the very same workspace; with a preview open it closes the preview', () => {
  const state = switchWorkspaceTab(layout(), 'tab-2');
  assert.equal(switchWorkspaceTab(state, 'tab-2'), state);
  const previewing = smartOpenSession(state, 'A::9', { gesture: 'single' });
  assert.equal(previewing.previewUid, 'A::9');
  const back = switchWorkspaceTab(previewing, 'tab-2');
  assert.deepEqual([back.previewUid, back.activeUid], [null, 'A::3']);
});

/* ——— the catalog as the page receives it ——— */
async function hosts(t, ids = ['A', 'B', 'C']) {
  const net = wires();
  const models = [];
  const dm = new DeviceManager({
    seedDevices: ids.map((id) => ({ id, name: id, url: `ws://${id.toLowerCase()}.qa.invalid/ws`, token: 'synthetic' })),
    storage: storage(), wsFactory: net.factory, modelDebounceMs: 5, onModelChange: (m) => models.push(m),
  });
  t.after(() => dm.disconnectAll());
  dm.connectAll();
  const spaces = (change = {}) => ['/qa/one', '/qa/two'].map((cwd, k) => ({
    cwd, session_count: 5, sessions: Array.from({ length: 5 }, (_, i) => ({ ref: `%${k * 5 + i}`, cwd, name: `n${i}`, title: 't', rows: 24, cols: 80, provider: 'pi', status: 'idle', ...change[`%${k * 5 + i}`] })),
  }));
  const up = (id) => { const ws = net.last(id); ws.open(); ws.accept(); ws.full(spaces()); return ws; };
  const model = async () => { await new Promise((r) => setTimeout(r, 25)); return models.at(-1); };
  const links = Object.fromEntries(ids.map((id) => [id, up(id)]));
  return { dm, models, model, spaces, up, links, net };
}
const flat = (m) => new Map(m.flatMap((s) => s.sessions.map((x) => [x.uid, x])));

test('the same catalog again gives the page the same list object, and still tells it that the host has listed', async (t) => {
  const h = await hosts(t);
  const first = await h.model();
  assert.equal(flat(first).size, 30);
  const told = h.models.length;
  h.links.B.full(h.spaces());
  const again = await h.model();
  assert.ok(h.models.length > told, 'the page is told');
  assert.equal(again, first);
});

test('one session changing its activity replaces only that session and its directory row', async (t) => {
  const h = await hosts(t);
  const first = await h.model();
  const before = JSON.stringify(first);
  h.links.B.delta({ change: [{ ...h.spaces()[1].sessions[2], status: 'working' }] });
  const next = await h.model();
  assert.equal(flat(next).get('B::%7').status, 'working');
  assert.equal(JSON.stringify(first), before, 'what the page already holds is not changed under it');
  assert.deepEqual([...flat(next)].filter(([uid, x]) => flat(first).get(uid) !== x).map(([uid]) => uid), ['B::%7']);
  assert.deepEqual(next.filter((row, i) => row !== first[i]).map((row) => row.spaceKey), ['B::/qa/two']);
});

test('every field the page shows gives a new session object when it changes, and only then', async (t) => {
  const h = await hosts(t, ['A']);
  let seen = flat(await h.model());
  let fields = {};
  for (const change of [{ name: 'other' }, { title: 'other' }, { provider: 'codex' }, { rows: 30 }, { cols: 100 }]) {
    fields = { ...fields, ...change };
    h.links.A.full(h.spaces({ '%3': fields }));
    const now = flat(await h.model());
    const [key, value] = Object.entries(change)[0];
    assert.equal(now.get('A::%3')[key], value);
    assert.deepEqual([...now].filter(([uid, x]) => seen.get(uid) !== x).map(([uid]) => uid), ['A::%3'], key);
    seen = now;
  }
  h.dm.updateDevice('A', { name: 'renamed host' });
  assert.ok([...flat(await h.model()).values()].every((x) => x.deviceName === 'renamed host'));
});

test('a dropped host turns unknown at once and is itself again after it lists', async (t) => {
  const h = await hosts(t);
  const first = await h.model();
  h.links.C.drop();
  const down = flat(await h.model());
  assert.equal(down.get('C::%0').status, 'unknown');
  assert.equal(down.get('A::%0'), flat(first).get('A::%0'), 'the others are untouched');
  assert.equal(flat(first).get('C::%0').status, 'idle');
});

test('with tracing off a frame looks no session up; turned on, the next frame is traced with its size', (t) => {
  const ws = new MemoryWire('ws://a.qa.invalid/ws');
  const got = [];
  const client = new Client({ url: ws.url, token: 'synthetic', wsFactory: () => ws, onBinary: (f) => got.push(f.ref) });
  t.after(() => { client.disconnect(); setGeomTraceEnabled(false); resetGeomTrace(); });
  client.connect();
  ws.open();
  ws.accept();
  ws.full([{ cwd: '/qa', session_count: 1, sessions: [{ ref: 's1', cwd: '/qa', name: 'n', rows: 31, cols: 97 }] }]);
  const session = client.session;
  let lookups = 0;
  client.session = function (...a) { lookups += 1; return session.apply(this, a); };
  setGeomTraceEnabled(false);
  for (let i = 0; i < 50; i++) ws.binary('s1', 'x');
  assert.deepEqual([got.length, lookups], [50, 0]);
  setGeomTraceEnabled(true);
  ws.binary('s1', 'x');
  assert.deepEqual(dumpGeomTrace().filter((e) => e.event === 'delta').map((e) => [e.ref, e.frame_rows, e.frame_cols]), [['s1', 31, 97]]);
});

/*
 * DeviceManager against the mock daemon over a real WebSocket (node 22 global
 * WebSocket, no fake transport): auth → listing → aggregation → level2 →
 * binary routing → delta/seq recovery → drop & replay → auth rejection.
 *
 * Everything the client must survive is produced by scripts/mock-daemon.mjs,
 * which reproduces the live daemon's quirks (no status in listing, clamped
 * scrollback, silent resize no-op).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DeviceManager, providerOf } from '../src/core/devices.js';
import { SameWidthController } from '../src/term/sameWidth.js';
import * as store from '../src/core/store.js';
import { startMockDaemon, REFS, ADDED_SESSION } from '../scripts/mock-daemon.mjs';

function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

async function waitFor(fn, what, timeoutMs = 4000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** One daemon + one connected DeviceManager; extra devices are added per test. */
async function setup(opts = {}) {
  const daemon = startMockDaemon({ port: 0, level2Ms: 40, deltaMs: 10_000, ...opts.daemon });
  await daemon.ready;
  const toRemoteUrl = (url) => url.replace('127.0.0.1', 'device.invalid');
  const storage = fakeStorage();
  const events = { binary: [], input: [], errors: [], models: 0, devices: 0 };
  const dm = new DeviceManager({
    storage,
    autoLocal: false,
    wsFactory: (url) => new WebSocket(url.replace('device.invalid', '127.0.0.1')),
    backoff: { baseMs: 20, maxMs: 40, factor: 1, jitter: 0 },
    modelDebounceMs: 20,
    onBinary: (e) => events.binary.push(e),
    onInputResult: (e) => events.input.push(e),
    onError: (e) => events.errors.push(e),
    onModelChange: () => { events.models++; },
    onDeviceChange: () => { events.devices++; },
    nativeInvoke: opts.nativeInvoke,
    fetchImpl: opts.fetchImpl,
  });
  const id = dm.addDevice({ name: 'A-mac', url: toRemoteUrl(daemon.url), token: opts.token ?? 'mock-token' });
  dm.connectAll();
  return {
    daemon, dm, id, storage, events,
    async teardown() { dm.disconnectAll(); await daemon.close(); },
  };
}

test('auth → listing → aggregated model carries uid/spaceKey/device name', async () => {
  const t = await setup();
  try {
    const ws = await waitFor(() => (t.dm.workspaces.length === 2 ? t.dm.workspaces : null), 'listing');
    assert.deepEqual(ws.map((w) => w.label), ['a', 'b']);
    assert.deepEqual(ws.map((w) => w.cwd), ['/proj/a', '/proj/b']);
    assert.equal(ws[0].spaceKey, `${t.id}::/proj/a`);
    assert.equal(ws[0].sessionCount, 2);
    assert.equal(ws[0].deviceName, 'A-mac');

    const s = ws[0].sessions[0];
    assert.equal(s.uid, `${t.id}::${REFS.a1}`);
    assert.equal(s.ref, REFS.a1);
    assert.equal(s.provider, 'claude_code');       // compatibility inference; listing has no provider
    assert.equal(s.status, 'unknown');              // never subscribed to level2 → not faked as idle
    assert.equal(s.title, '');
    assert.equal(ws[0].aggregateState, 'unknown');
    assert.equal(t.dm.agent(s.uid).ref, REFS.a1);
    assert.equal(t.dm.space(ws[1].spaceKey).cwd, '/proj/b');

    // Device projection: state visible, token never.
    const [dev] = t.dm.devices;
    assert.deepEqual(Object.keys(dev).sort(), ['checked', 'hostId', 'id', 'lastError', 'name', 'state', 'url']);
    assert.equal(dev.state, 'ready');
    await waitFor(() => t.events.models > 0 && t.events.devices > 0, 'model and device notifications');
    // Tokens live in storage only, never in the published model.
    assert.ok(!JSON.stringify(t.dm.workspaces).includes('mock-token'));
  } finally { await t.teardown(); }
});

test('canonical provider DTO wins over title inference and fails closed', async () => {
  const t = await setup({ daemon: {
    workspaces: [{ cwd: '/prov', session_count: 3, sessions: [
      { ref: 'pi-ref', name: 'codex-title', provider: 'pi', cwd: '/prov', rows: 24, cols: 80 },
      { ref: 'unknown-ref', name: 'codex-title', provider: 'unknown', cwd: '/prov', rows: 24, cols: 80 },
      { ref: 'invalid-ref', name: 'copilot-title', provider: 'not-a-provider', cwd: '/prov', rows: 24, cols: 80 },
    ] }],
    level2: { '/prov': [] },
  } });
  try {
    const w = await waitFor(() => t.dm.workspaces.find((x) => x.cwd === '/prov'), 'canonical provider listing');
    assert.deepEqual(w.sessions.map((s) => s.provider), ['pi', 'unknown', 'unknown']);
  } finally { await t.teardown(); }
});

test('level2 missing provider retains listing DTO while explicit unknown overrides it', async () => {
  const level2 = { '/prov': [{ ref: 'pi-ref', name: 'codex-title', title: 'live', status: 'idle', cwd: '/prov', rows: 24, cols: 80 }] };
  const t = await setup({ daemon: {
    workspaces: [{ cwd: '/prov', session_count: 1, sessions: [
      { ref: 'pi-ref', name: 'codex-title', provider: 'pi', cwd: '/prov', rows: 24, cols: 80 },
    ] }],
    level2,
  } });
  try {
    const spaceKey = `${t.id}::/prov`;
    await waitFor(() => t.dm.space(spaceKey)?.sessions[0]?.provider === 'pi', 'listing provider');
    t.dm.subscribeLevel2(spaceKey);
    await waitFor(() => t.dm.space(spaceKey)?.sessions[0]?.title === 'live', 'level2 frame');
    assert.equal(t.dm.space(spaceKey).sessions[0].provider, 'pi');
    level2['/prov'] = [{ ref: 'pi-ref', name: 'codex-title', title: 'unknown live', status: 'idle', provider: 'unknown', cwd: '/prov', rows: 24, cols: 80 }];
    t.daemon.pushLevel2();
    await waitFor(() => t.dm.space(spaceKey)?.sessions[0]?.title === 'unknown live', 'explicit unknown update');
    assert.equal(t.dm.space(spaceKey).sessions[0].provider, 'unknown');
  } finally { await t.teardown(); }
});

test('providerOf normalizes and recognizes pi session even when provider is empty or unknown', () => {
  assert.equal(providerOf('pi'), 'pi');
  assert.equal(providerOf('pi', undefined), 'pi');
  assert.equal(providerOf('pi', null), 'pi');
  assert.equal(providerOf('pi', ''), 'pi');
  assert.equal(providerOf('pi', 'unknown'), 'pi');
  assert.equal(providerOf('pi-session', 'unknown'), 'pi');
  assert.equal(providerOf('pi', 'pi'), 'pi');
  assert.equal(providerOf('codex-session', undefined), 'codex');
  assert.equal(providerOf('codex-session', 'unknown'), 'unknown');
});

test('two devices union, colliding basenames disambiguate; unchecking retires only that link and rechecking authenticates once', async () => {
  const t = await setup();
  const other = startMockDaemon({
    port: 0,
    workspaces: [{ cwd: '/other/a', session_count: 1, sessions: [
      { ref: REFS.b1, name: 'grok', cwd: '/other/a', title: '', rows: 24, cols: 80 }] }],
  });
  await other.ready;
  try {
    const id2 = t.dm.addDevice({ name: 'B-mac', url: other.url.replace('127.0.0.1', 'device.invalid'), token: 'mock-token' });
    t.dm.connectAll();
    const ws = await waitFor(() => (t.dm.workspaces.length === 3 ? t.dm.workspaces : null), 'both listings');

    // Sorted by device name then cwd; same basename on different devices grows a segment.
    assert.deepEqual(ws.map((w) => `${w.deviceName}:${w.label}`), ['A-mac:proj/a', 'A-mac:b', 'B-mac:other/a']);

    const aAuth = t.daemon.count('auth');
    const bAuth = other.count('auth');
    assert.equal(t.dm.setChecked(id2, false), true);
    assert.deepEqual(t.dm.workspaces.map((w) => w.label), ['a', 'b']); // collision gone → back to basename
    assert.deepEqual(store.loadCheckedDevices(t.storage), [t.id]);
    assert.equal(t.dm.isReady(t.id), true, 'A still authenticated');
    assert.equal(t.dm.isReady(id2), false, 'unchecked B not interactive');
    await waitFor(() => other.hub.conns.size === 0, 'unchecked B closed its actual socket');
    assert.equal(t.dm.setChecked(id2, true), true);
    assert.equal(t.dm.setChecked(id2, true), false);
    await waitFor(() => t.dm.workspaces.length === 3, 'fresh rechecked B listing');
    assert.equal(t.daemon.count('auth'), aAuth);
    assert.equal(other.count('auth'), bAuth + 1);
  } finally { await other.close(); await t.teardown(); }
});

test('list_delta applies; a seq gap triggers exactly one automatic re-list', async () => {
  const t = await setup();
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    t.daemon.sendDelta({ added: [ADDED_SESSION], changedWorkspaces: [{ cwd: '/proj/b', session_count: 2 }] });
    const b = await waitFor(() => t.dm.workspaces.find((w) => w.cwd === '/proj/b' && w.sessions.length === 2), 'delta applied');
    assert.equal(b.sessionCount, 2);
    assert.ok(b.sessions.some((s) => s.uid === `${t.id}::${REFS.b2}` && s.provider === 'cursor'));

    const listsBefore = t.daemon.count('list');
    t.daemon.sendDelta({ gap: true, added: [] });
    await waitFor(() => t.daemon.count('list') > listsBefore, 're-list after seq gap');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.daemon.count('list'), listsBefore + 1, 'exactly one re-list — no double list');
    assert.equal(t.dm.workspaces.length, 2);
  } finally { await t.teardown(); }
});

test('level2 fills title/status/provider and drives the client-side aggregate', async () => {
  const t = await setup();
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    const spaceKey = `${t.id}::/proj/a`;
    assert.equal(t.dm.subscribeLevel2(spaceKey), true);
    const a = await waitFor(() => {
      const w = t.dm.space(spaceKey);
      return w && w.aggregateState === 'working' ? w : null;
    }, 'level2 frame');
    assert.equal(a.sessions[0].title, '✳ Thinking…');
    assert.equal(a.sessions[0].status, 'working');
    assert.equal(a.sessions[0].provider, 'claude_code'); // canonical DTO provider
    assert.equal(a.sessions[1].status, 'idle');
    // Unsubscribed spaces stay unknown — never faked as idle.
    assert.equal(t.dm.space(`${t.id}::/proj/b`).aggregateState, 'unknown');

    // Re-subscribing the same cwd must not trigger another full scan.
    const subs = t.daemon.count('level2_subscribe');
    assert.equal(t.dm.subscribeLevel2(spaceKey), true);
    assert.equal(t.daemon.count('level2_subscribe'), subs);

    t.dm.unsubscribeLevel2(t.id);
    assert.equal(t.dm.space(spaceKey).aggregateState, 'unknown');

    // unsubscribeLevel2 with no arguments clears level2 tracking for all devices
    t.dm.subscribeLevel2(spaceKey);
    t.dm.unsubscribeLevel2();
    assert.equal(t.dm.space(spaceKey).aggregateState, 'unknown');
  } finally { await t.teardown(); }
});

test('subscribe routes binary frames with deviceId; input acks; resize no-op stays silent', async () => {
  const t = await setup();
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    const uid = `${t.id}::${REFS.a1}`;
    assert.equal(t.dm.subscribe(uid, 40, 100), true);
    const snap = await waitFor(() => t.events.binary.find((e) => e.frame.kind === 1), 'snapshot');
    assert.equal(snap.deviceId, t.id);
    assert.equal(snap.uid, uid);
    assert.equal(snap.frame.ref, REFS.a1);
    assert.ok(snap.frame.data.length > 0);

    const sent = t.dm.input(uid, 'hello');
    assert.equal(sent.deviceId, t.id);
    const ack = await waitFor(() => t.events.input.find((e) => e.reqId === sent.reqId), 'input_ack');
    assert.equal(ack.ok, true);
    assert.equal(t.dm.keys(uid, 'backspace').deviceId, t.id); // 8-value key set incl. backspace

    // scrollback replies with the server's clamped range, not the requested one.
    const req = t.dm.scrollback(uid, -300, 100);
    const sb = await waitFor(() => t.events.binary.find((e) => e.frame.kind === 3), 'scrollback');
    assert.equal(sb.frame.reqId, req.reqId);
    assert.equal(sb.frame.fromLine, -100);
    assert.equal(sb.frame.lineCount, 50);

    const snaps = () => t.events.binary.filter((e) => e.frame.kind === 1).length;
    const before = snaps();
    t.dm.resize(uid, 40, 100);                 // same geometry → daemon answers nothing
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(snaps(), before);
    t.dm.resize(uid, 30, 80);                  // real reflow → fresh snapshot
    await waitFor(() => snaps() > before, 'snapshot after real resize');

    t.dm.unsubscribe(uid);
    assert.equal(t.dm.input(`${t.id}::nope`, 'x') !== null, true); // unknown ref still routes to the device
  } finally { await t.teardown(); }
});

test('settled terminal geometry sends one subscribe per size and no resize frame', async () => {
  const t = await setup();
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    const uid = `${t.id}::${REFS.a1}`;
    const gate = new SameWidthController();
    const snapshots = () => t.events.binary.filter((e) => e.frame.kind === 1).length;
    const subscribeBefore = t.daemon.count('subscribe');
    const resizeBefore = t.daemon.count('resize');

    const settle = async (rows, cols) => {
      const action = gate.settle(rows, cols);
      if (action.type !== 'subscribe') return action;
      const before = snapshots();
      assert.equal(t.dm.subscribe(uid, action.rows, action.cols, 'settle'), true);
      gate.noteSent(action.rows, action.cols);
      await waitFor(() => snapshots() > before, 'settled snapshot');
      return action;
    };

    assert.deepEqual(await settle(40, 100), { type: 'subscribe', rows: 40, cols: 100 });
    assert.deepEqual(await settle(40, 100), { type: 'none' });
    assert.deepEqual(await settle(30, 80), { type: 'subscribe', rows: 30, cols: 80 });
    assert.equal(t.daemon.count('subscribe'), subscribeBefore + 2);
    assert.equal(t.daemon.count('resize'), resizeBefore);
  } finally { await t.teardown(); }
});

test('uploadAndPreview: one native upload then one attach_preview frame, manual Enter remains separate', async () => {
  const calls = [];
  const t = await setup({ nativeInvoke: async (name, args) => {
    calls.push([name, args]);
    return '/host/uploads/test.png';
  } });
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    const uid = `${t.id}::${REFS.a1}`;
    t.dm.subscribe(uid, 40, 100);
    await waitFor(() => t.events.binary.some((e) => e.frame.kind === 1), 'snapshot');
    const sent = await t.dm.uploadAndPreview(uid, { name: 'test.png', mime: 'image/png', bytes: new Uint8Array([1, 2, 3]) });
    await waitFor(() => t.daemon.count('attach_preview') === 1, 'attach_preview frame');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'upload_http');
    assert.equal(sent.path, '/host/uploads/test.png');
    assert.equal(t.daemon.count('input'), 0);
    assert.equal(t.events.input.length, 0);

    const enter = t.dm.input(uid, '');
    assert.ok(enter);
    await waitFor(() => t.events.input.find((e) => e.reqId === enter.reqId), 'manual Enter input_ack');
    assert.equal(t.daemon.count('input'), 1);
    assert.equal(t.daemon.received.find((f) => f.type === 'input').payload.attachment_path, undefined);
  } finally { await t.teardown(); }
});

test('socket drop → re-auth, subscription and level2 replay', async () => {
  const t = await setup();
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    const uid = `${t.id}::${REFS.a1}`;
    t.dm.subscribe(uid, 40, 100);
    t.dm.subscribeLevel2(`${t.id}::/proj/a`);
    await waitFor(() => t.daemon.count('level2_subscribe') === 1, 'first level2_subscribe');

    const before = { auth: t.daemon.count('auth'), sub: t.daemon.count('subscribe'), lvl: t.daemon.count('level2_subscribe') };
    t.daemon.dropAll();
    await waitFor(() => t.daemon.count('auth') > before.auth, 're-auth');
    await waitFor(() => t.daemon.count('subscribe') > before.sub, 'subscription replay');
    await waitFor(() => t.daemon.count('level2_subscribe') > before.lvl, 'level2 replay');

    const replay = t.daemon.received.filter((f) => f.type === 'subscribe').at(-1);
    assert.deepEqual(replay.payload, { ref: REFS.a1, rows: 44, cols: 46, client_type: 'desktop', retain_pane_size: true }, 'replay uses conservative mobile geometry');
    await waitFor(() => t.dm.isReady(t.id), 'ready again');
    await waitFor(() => t.dm.workspaces.length === 2, 'listing after reconnect');
  } finally { await t.teardown(); }
});

test('bad token stops permanently with a token-free error message', async () => {
  const t = await setup({ token: 'wrong-token' });
  try {
    const dev = await waitFor(() => {
      const d = t.dm.devices[0];
      return d.state === 'stopped' && d.lastError ? d : null;
    }, 'permanent stop');
    assert.match(dev.lastError, /token/);
    assert.ok(!dev.lastError.includes('wrong-token'));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(t.daemon.count('auth'), 1, 'no reconnect loop on a rejected token');
    assert.equal(t.dm.isReady(t.id), false);
  } finally { await t.teardown(); }
});

test('storage: devices persist, corrupt data falls back, removeDevice forgets favourites and panes', async () => {
  const t = await setup();
  try {
    await waitFor(() => t.dm.workspaces.length === 2, 'listing');
    assert.deepEqual(store.loadDevices(t.storage).map((d) => d.name), ['A-mac']);
    assert.equal(store.loadDevices(t.storage)[0].token, 'mock-token');

    store.saveFavorites([store.favKey(t.id, '/proj/a', 'claude'), 'other-device::/x::y'], t.storage);
    store.saveUi({ ...store.DEFAULT_UI, panes: [`${t.id}::${REFS.a1}`], activePane: `${t.id}::${REFS.a1}` }, t.storage);

    t.dm.removeDevice(t.id);
    assert.deepEqual(store.loadFavorites(t.storage), ['other-device::/x::y']);
    assert.deepEqual(store.loadUi(t.storage).panes, []);
    assert.equal(store.loadUi(t.storage).activePane, null);
    assert.deepEqual(store.loadDevices(t.storage), []);
    assert.deepEqual(t.dm.workspaces, []);

    // Corrupt / partial data must not throw and must not be half-restored.
    const bad = fakeStorage();
    bad.setItem(store.KEYS.devices, '{not json');
    bad.setItem(store.KEYS.ui, 'null');
    assert.deepEqual(store.loadDevices(bad), []);
    assert.deepEqual(store.loadUi(bad), store.DEFAULT_UI);
    bad.setItem(store.KEYS.devices, JSON.stringify([{ id: 'x', name: 'n', url: 'ws://h/ws' }]));
    assert.deepEqual(store.loadDevices(bad), [], 'a device without a token is dropped whole');
  } finally { await t.teardown(); }
});

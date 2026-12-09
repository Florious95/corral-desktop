/*
 * S02 · Who may remove a session from the workspace (Mac c1ea1bf parity).
 *
 * Listing changes, filters, reconnects and unrelated hosts never delete a saved
 * pane. Only this close request's ok result AND its own host's catalog dropping
 * the exact ref (either order, on the connection the request was written on)
 * report 'closed', and only 'closed' edits the workspace.
 *
 * DeviceManager cases run against real mock daemons over real WebSockets; each
 * host lists the same full wire ref R so host isolation is exercised.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DeviceManager } from '../src/core/devices.js';

const CLOSE_MAYBE_UNSUPPORTED = 'close_maybe_unsupported';
import { startMockDaemon } from '../scripts/mock-daemon.mjs';
import {
  createMultiWorkspace,
  createWorkspaceTab,
  openSessionInActiveTab,
  smartOpenSession,
  closeWorkspacePane,
  removeSessionFromWorkspace,
  getLeaves,
} from '../src/lib/workspaceLayout.js';

const R = '/tmp/tmux-1000/default\x1f%0'; // identical full ref on every host
const S = '/tmp/tmux-1000/default\x1f%1'; // sentinel that is never closed
const session = (ref, i) => ({ ref, name: `agent-${i}`, cwd: '/proj/s02', title: '', rows: 24, cols: 80 });
const catalog = (refs) => [{ cwd: '/proj/s02', session_count: refs.length, sessions: refs.map(session) }];

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, timeoutMs = 3000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await settle(10);
  }
}

function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

/** Two hosts (A, B) listing R and S; close_session / create_agent are held for the test to answer. */
async function rig({ lifecycleTimeoutMs = 10_000 } = {}) {
  const held = [];
  const daemons = {};
  for (const h of ['A', 'B']) {
    daemons[h] = startMockDaemon({
      port: 0, deltaMs: 40, level2Ms: 60_000, workspaces: catalog([R, S]),
      onControl: (conn, type, payload) => {
        if (type !== 'close_session' && type !== 'create_agent' && !(type === 'list' && daemons[h].holdList)) return false;
        held.push({ host: h, conn, type, payload });
        return true;
      },
    });
    await daemons[h].ready;
  }
  const outcomes = [];
  const errors = [];
  const inputs = [];
  const binaries = [];
  const dm = new DeviceManager({
    storage: fakeStorage(),
    autoLocal: false,
    wsFactory: (url) => new WebSocket(url.replace('device.invalid', '127.0.0.1')),
    backoff: { baseMs: 20, maxMs: 40, factor: 1, jitter: 0 },
    modelDebounceMs: 10,
    lifecycleTimeoutMs,
    onCloseOutcome: (o) => outcomes.push(o),
    onError: (e) => errors.push(e),
    onInputResult: (e) => inputs.push(e),
    onBinary: (e) => binaries.push(e),
  });
  const ids = {};
  for (const h of ['A', 'B']) {
    ids[h] = dm.addDevice({ name: h, url: daemons[h].url.replace('127.0.0.1', 'device.invalid'), token: 'mock-token' });
  }
  dm.connectAll();
  const uid = (h, ref = R) => `${ids[h]}::${ref}`;
  await waitFor(() => ['A', 'B'].every((h) => dm.agent(uid(h)) && dm.agent(uid(h, S))), 'both catalogs');

  const t = {
    dm, ids, daemons, held, outcomes, errors, inputs, binaries, uid,
    closed: () => outcomes.filter((o) => o.outcome === 'closed'),
    /** Send one control frame on host h's live connection. */
    send(h, type, payload) { for (const c of daemons[h].hub.conns) c.send(type, payload); },
    /** Request a close of R on host h and return the request the daemon received. */
    async close(h, ref = R) {
      const result = dm.closeSession(uid(h, ref));
      assert.ok(result, 'close request written');
      const req = await waitFor(() => held.find((x) => !x.seen && x.host === h && x.type === 'close_session' && x.payload.req_id === result.reqId), 'close_session on the wire');
      req.seen = true;
      assert.equal(req.payload.ref, ref);
      return result.reqId;
    },
    ok(h, reqId) { t.send(h, 'close_session_result', { req_id: reqId, ok: true }); },
    removeR(h) { daemons[h].sendDelta({ removedRefs: [R] }); },
    readdR(h) { daemons[h].sendDelta({ added: [session(R, 0)] }); },
    /** Replace host h's catalog and make the client fetch it as a full listing. */
    async relist(h, refs) {
      daemons[h].hub.workspaces = catalog(refs);
      const before = daemons[h].count('list');
      daemons[h].sendDelta({ gap: true });
      await waitFor(() => daemons[h].count('list') > before, 'full re-list');
      await settle(50);
    },
    async teardown() {
      dm.disconnectAll();
      await Promise.all(Object.values(daemons).map((d) => d.close()));
    },
  };
  return t;
}

test('S02 U1: the same full ref on another host neither completes nor is completed by this close', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.removeR('B');                       // B's own R leaves B's catalog
    await waitFor(() => !t.dm.agent(t.uid('B')), 'B catalog applied');
    t.send('B', 'close_session_result', { req_id: reqA, ok: true }); // same number, wrong host
    t.ok('A', reqA);
    await settle(250);
    assert.deepEqual(t.closed(), [], 'A is still listed on A: nothing is confirmed yet');

    t.removeR('A');
    const [closed] = await waitFor(() => (t.closed().length ? t.closed() : null), 'A closed');
    assert.equal(closed.uid, t.uid('A'));
    assert.equal(closed.deviceId, t.ids.A);
    await settle(150);
    assert.equal(t.outcomes.length, 1, 'B never produced an outcome for its own vanished R');
  } finally { await t.teardown(); }
});

test('S02 U2 + H1: deselection is not close evidence; it retires the outstanding request, not the leaf', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    const original = [...t.daemons.A.hub.conns][0];
    t.dm.setChecked(t.ids.A, false);
    assert.equal(t.dm.agent(t.uid('A')), undefined, 'A is absent from the merged projection');
    assert.deepEqual(t.closed(), [], 'projection absence alone never authorizes pruning');
    assert.deepEqual(t.outcomes.map(o=>[o.reqId,o.outcome]), [[reqA,'disconnected']]);
    assert.ok(t.dm.agent(t.uid('B')), 'B stays listed');

    t.dm.setChecked(t.ids.A, true);
    await waitFor(() => t.dm.agent(t.uid('A')) && [...t.daemons.A.hub.conns].some(c=>c!==original), 'fresh A authenticates and lists');
    const reqNew = await t.close('A');
    t.removeR('A');
    await waitFor(() => !t.dm.agent(t.uid('A')), 'actual A catalog removal');
    assert.deepEqual(t.closed(), [], 'no late evidence from the retired request counted');
    t.ok('A', reqNew);
    await waitFor(() => t.closed().length === 1, 'new close and its own evidence complete');
  } finally { await t.teardown(); }
});

test('S02 U3: re-pairing a host carries its open pane subscriptions to the new connection', async () => {
  const t = await rig();
  try {
    t.dm.subscribe(t.uid('A'), 30, 100);
    await waitFor(() => t.daemons.A.received.some((f) => f.type === 'subscribe' && f.payload.ref === R), 'first subscribe');
    const reqA = await t.close('A');
    const subsBefore = t.daemons.A.count('subscribe');
    const old = t.dm._clients.get(t.ids.A);

    t.dm.updateDevice(t.ids.A, { url: `${t.daemons.A.url.replace('127.0.0.1', 'device.invalid')}?repair=1` });
    await waitFor(() => t.daemons.A.count('subscribe') > subsBefore, 'subscription replayed on the replacement connection');
    const frames = await waitFor(() => {
      const n = t.daemons.A.hub.conns.size === 1 && [...t.daemons.A.hub.conns][0];
      return n && n.subs.has(R) ? n : null;
    }, 'replacement connection mirrors R');
    assert.ok(frames);

    // The request written on the replaced connection failed closed, without pruning.
    assert.deepEqual(t.outcomes.map((o) => [o.reqId, o.outcome]), [[reqA, 'disconnected']]);
    // Late events of the replaced object reach nothing: its req ids restart in the successor.
    const inputsBefore = t.inputs.length;
    const binariesBefore = t.binaries.filter((b) => b.uid === t.uid('A')).length;
    old.onInputResult(1, true, null);
    old.onBinary({ kind: 2, ref: R, data: new Uint8Array([0x41]) });
    old.onConnectionIssue('stale close of the replaced socket');
    assert.equal(t.inputs.length, inputsBefore);
    assert.equal(t.binaries.filter((b) => b.uid === t.uid('A')).length, binariesBefore);
    assert.notEqual(t.dm.devices.find((d) => d.id === t.ids.A).lastError, 'stale close of the replaced socket');
    const reqNew = await t.close('A');
    old.onFrame('close_session_result', { req_id: reqNew, ok: true });
    t.removeR('A');
    await settle(250);
    assert.deepEqual(t.closed(), [], 'only the live connection may answer');
    t.ok('A', reqNew);
    await waitFor(() => t.closed().length === 1, 'live answer completes it');
  } finally { await t.teardown(); }
});

test('S02 U4: ok result, then this host drops the ref → closed exactly once', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.ok('A', reqA);
    await settle(250);
    assert.deepEqual(t.outcomes, [], 'an ok result alone proves nothing');
    t.removeR('A');
    await waitFor(() => t.closed().length === 1, 'closed');
    t.ok('A', reqA);
    t.removeR('A');
    await settle(200);
    assert.equal(t.outcomes.length, 1, 'duplicates are ignored');
  } finally { await t.teardown(); }
});

test('S02 U5: this host drops the ref first; the ok result arriving past 190 ms completes it', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.removeR('A');
    await waitFor(() => !t.dm.agent(t.uid('A')), 'removal applied');
    await settle(300);
    assert.deepEqual(t.outcomes, [], 'catalog removal alone proves nothing');
    t.ok('A', reqA);
    const [closed] = await waitFor(() => (t.closed().length ? t.closed() : null), 'closed');
    assert.equal(closed.reqId, reqA);
  } finally { await t.teardown(); }
});

test('S02 U6: ok while still listed times out without closing; later removal cannot revive it', async () => {
  const t = await rig({ lifecycleTimeoutMs: 400 });
  try {
    const reqA = await t.close('A');
    t.ok('A', reqA);
    await waitFor(() => t.outcomes.length === 1, 'timeout');
    assert.equal(t.outcomes[0].outcome, 'timeout');
    t.removeR('A');
    t.ok('A', reqA);
    await settle(250);
    assert.deepEqual(t.closed(), []);
  } finally { await t.teardown(); }
});

test('S02 U7: a refused close fails; the session vanishing afterwards is not a close', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.send('A', 'close_session_result', { req_id: reqA, ok: false, reason: 'target_not_found' });
    await waitFor(() => t.outcomes.length === 1, 'failure');
    assert.deepEqual([t.outcomes[0].outcome, t.outcomes[0].reason], ['failed', 'target_not_found']);
    t.removeR('A');
    await settle(250);
    assert.deepEqual(t.closed(), []);
  } finally { await t.teardown(); }
});

test('S02 U8: foreign, stale and duplicate results cannot complete or disturb a pending close', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.send('B', 'close_session_result', { req_id: reqA, ok: true });          // other host, same number
    t.send('A', 'close_session_result', { req_id: reqA + 1000, ok: true });   // this host, never issued
    t.send('A', 'close_session_result', { req_id: reqA + 1001, ok: false, reason: 'target_not_found' });
    t.removeR('A');
    await settle(250);
    assert.deepEqual(t.outcomes, [], 'no stale evidence answered this request');
    t.ok('A', reqA);
    await waitFor(() => t.closed().length === 1, 'genuine result completes it');
    t.ok('A', reqA);
    await settle(150);
    assert.equal(t.outcomes.length, 1);
  } finally { await t.teardown(); }
});

test('S02 U9: losing the originating connection fails the close; the next connection cannot finish it', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.daemons.A.dropAll();
    await waitFor(() => t.outcomes.length === 1, 'fail closed on disconnect');
    assert.deepEqual([t.outcomes[0].reqId, t.outcomes[0].outcome], [reqA, 'disconnected']);
    await waitFor(() => t.dm.isReady(t.ids.A), 'reconnected');
    t.ok('A', reqA);                       // late answer to the old request
    await t.relist('A', [S]);              // and R really is gone now
    await settle(150);
    assert.deepEqual(t.closed(), [], 'old request stays failed');
    assert.ok(t.dm.agent(t.uid('B')), 'B unaffected throughout');
  } finally { await t.teardown(); }
});

test('S02 U10: only a typed unsupported result ends a close; an unnumbered error is at most a warning', async () => {
  const t = await rig();
  try {
    const warned = (reqId) => t.errors.some((e) => e.deviceId === t.ids.A && e.code === CLOSE_MAYBE_UNSUPPORTED && e.reqId === reqId);
    const reqA = await t.close('A');
    t.send('B', 'error', { code: 'unsupported_type', reason: 'unknown frame type' });
    await waitFor(() => t.errors.some((e) => e.deviceId === t.ids.B && e.code === 'unsupported_type'), 'B error stays B diagnostic');
    await settle(100);
    assert.deepEqual(t.outcomes, [], "B's error does not touch A's close");
    assert.equal(warned(reqA), false);

    // Bare generic error while this close is A's only request awaiting a typed result.
    t.send('A', 'error', { code: 'unsupported_type', reason: 'unknown frame type' });
    await waitFor(() => warned(reqA), 'qualified warning');
    await settle(100);
    assert.deepEqual(t.outcomes, [], 'the close stays pending');

    t.send('A', 'close_session_result', { req_id: reqA, ok: false, reason: 'unsupported_type' });
    await waitFor(() => t.outcomes.length === 1, 'typed refusal');
    assert.deepEqual([t.outcomes[0].reqId, t.outcomes[0].outcome], [reqA, 'unsupported']);
    assert.ok(t.dm.agent(t.uid('A')), 'the live session stays listed (not hidden)');

    // A create also awaits its typed result on A: the bare error is only a diagnostic.
    const create = t.dm.createAgent({ deviceId: t.ids.A, workspace: '/proj/s02', anchorRef: S, provider: 'pi', name: 'probe' });
    await waitFor(() => t.held.some((x) => x.type === 'create_agent' && x.payload.req_id === create.reqId), 'create on the wire');
    const reqA2 = await t.close('A');
    const before = t.errors.length;
    t.send('A', 'error', { code: 'unsupported_type', reason: 'unknown frame type' });
    await waitFor(() => t.errors.length > before, 'diagnostic');
    assert.equal(t.errors.at(-1).code, 'unsupported_type');
    assert.equal(warned(reqA2), false);
    await settle(100);
    assert.equal(t.outcomes.length, 1, `close ${reqA2} still pending`);
  } finally { await t.teardown(); }
});

test('S02 U13: a ref that reappears before a delayed ok is not closed by the contradicted absence', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.removeR('A');
    await waitFor(() => !t.dm.agent(t.uid('A')), 'gone');
    t.readdR('A');
    await waitFor(() => t.dm.agent(t.uid('A')), 'back');
    t.ok('A', reqA);
    await settle(250);
    assert.deepEqual(t.outcomes, [], 'the session is present again');

    await t.relist('A', [S]);   // a full listing that omits R from every workspace
    await waitFor(() => t.closed().length === 1, 'fresh authoritative absence completes it');
  } finally { await t.teardown(); }
});

test('S02 U14: full listings count only when they omit the ref from every workspace and answer a later list', async () => {
  const t = await rig();
  try {
    // A list sent before the close is answered (late) after it: that reply predates the close.
    t.daemons.A.holdList = true;
    t.daemons.A.sendDelta({ gap: true });
    const list = await waitFor(() => t.held.find((x) => x.host === 'A' && x.type === 'list'), 'held list');
    t.daemons.A.holdList = false;
    const reqA = await t.close('A');
    t.ok('A', reqA);
    list.conn.send('listing', { req_id: list.payload.req_id, seq: ++list.conn.seq, workspaces: catalog([S]) });
    await settle(250);
    assert.deepEqual(t.outcomes, [], 'pre-request catalog is not evidence');

    // R merely moved to another workspace: still present on the host.
    t.daemons.A.hub.workspaces = [...catalog([S]), { cwd: '/proj/moved', session_count: 1, sessions: [{ ...session(R, 0), cwd: '/proj/moved' }] }];
    t.daemons.A.sendDelta({ gap: true });
    await waitFor(() => t.dm.agent(t.uid('A'))?.cwd === '/proj/moved', 'moved');
    await settle(150);
    assert.deepEqual(t.outcomes, []);

    await t.relist('A', [S]);
    await waitFor(() => t.closed().length === 1, 'absent from all workspaces');
  } finally { await t.teardown(); }
});

test('S02 U15: a regressed full snapshot cannot evict a ref a newer delta re-added', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    // A list sent after the close whose reply comes back late and stale.
    t.daemons.A.holdList = true;
    t.daemons.A.sendDelta({ gap: true });
    const list = await waitFor(() => t.held.find((x) => x.host === 'A' && x.type === 'list'), 'held list');
    t.daemons.A.holdList = false;
    assert.ok(list.payload.req_id > reqA, 'requested after the close');
    t.removeR('A');                                   // seq n+1
    await waitFor(() => !t.dm.agent(t.uid('A')), 'removed');
    const staleSeq = list.conn.seq;
    t.readdR('A');                                    // seq n+2
    await waitFor(() => t.dm.agent(t.uid('A')), 're-added');
    t.ok('A', reqA);
    await settle(150);
    list.conn.send('listing', { req_id: list.payload.req_id, seq: staleSeq, workspaces: catalog([S]) });
    await settle(250);
    assert.deepEqual(t.outcomes, [], 'stale snapshot is not evidence');
    assert.ok(t.dm.agent(t.uid('A')), 'and does not rewrite the model either');

    t.removeR('A');                                   // a fresh removal still completes it
    await waitFor(() => t.closed().length === 1, 'fresh removal');
  } finally { await t.teardown(); }
});

test('S02 U16: a pre-close list folded into a post-close scan cannot confirm; ok asks once for a fresh catalog', async () => {
  const t = await rig();
  try {
    t.daemons.A.holdList = true;
    t.daemons.A.sendDelta({ gap: true });
    const list = await waitFor(() => t.held.find((x) => x.host === 'A' && x.type === 'list'), 'held list');
    t.daemons.A.holdList = false;
    const reqA = await t.close('A');
    assert.ok(list.payload.req_id < reqA, 'requested before the close');
    t.daemons.A.hub.workspaces = catalog([S]);         // the host has closed R; no delta follows
    list.conn.send('listing', { req_id: list.payload.req_id, seq: ++list.conn.seq, workspaces: catalog([S]) });
    await waitFor(() => !t.dm.agent(t.uid('A')), 'model follows the listing');
    await settle(150);
    assert.deepEqual(t.outcomes, [], 'pre-close request cannot prove removal');
    const lists = t.daemons.A.count('list');
    t.ok('A', reqA);
    await waitFor(() => t.closed().length === 1, 'fresh post-close catalog confirms');
    assert.equal(t.daemons.A.count('list'), lists + 1, 'exactly one bounded re-list');
  } finally { await t.teardown(); }
});

test('S02 U16b: any accepted listing that still shows the ref vetoes an earlier removal, whatever it answered', async () => {
  const t = await rig();
  try {
    t.daemons.A.holdList = true;
    t.daemons.A.sendDelta({ gap: true });
    const list = await waitFor(() => t.held.find((x) => x.host === 'A' && x.type === 'list'), 'held list');
    t.daemons.A.holdList = false;
    const reqA = await t.close('A');
    t.removeR('A');
    await waitFor(() => !t.dm.agent(t.uid('A')), 'removed');
    list.conn.send('listing', { req_id: list.payload.req_id, seq: ++list.conn.seq, workspaces: catalog([R, S]) });
    await waitFor(() => t.dm.agent(t.uid('A')), 'listed again');
    t.ok('A', reqA);
    await settle(250);
    assert.deepEqual(t.outcomes, [], 'R is currently listed');
    t.removeR('A');
    await waitFor(() => t.closed().length === 1, 'later removal completes it');
  } finally { await t.teardown(); }
});

test('S02 U17: a retired socket of the same Client cannot touch the successor connection', async () => {
  const t = await rig();
  try {
    const client = t.dm._clients.get(t.ids.A);
    const oldWs = client.ws;
    const oldOnMessage = oldWs.onmessage;
    t.daemons.A.dropAll();
    await waitFor(() => client.ws && client.ws !== oldWs && t.dm.isReady(t.ids.A), 'automatic reconnect');
    await waitFor(() => t.dm.agent(t.uid('A')), 'fresh catalog');
    assert.equal(t.dm._clients.get(t.ids.A), client, 'same Client object, new socket');
    const reqA = await t.close('A');
    t.ok('A', reqA);
    await settle(150);
    const retired = { v: 1, type: 'list_delta', payload: { seq: client.lastSeq + 1, added_sessions: [], removed_refs: [R], changed_sessions: [], changed_workspaces: [] } };
    oldOnMessage({ data: JSON.stringify(retired) });
    await settle(250);
    assert.deepEqual(t.closed(), [], 'the retired socket supplies neither half');
    assert.ok(t.dm.agent(t.uid('A')), 'nor rewrites the catalog');
    t.removeR('A');
    await waitFor(() => t.closed().length === 1, 'the current socket still completes it');
  } finally { await t.teardown(); }
});

test('S02 U18: an unrelated same-host unsupported_type after ok does not abort a close awaiting its directory', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.ok('A', reqA);
    await settle(150);
    t.send('A', 'error', { code: 'unsupported_type', reason: 'unknown frame type: scroll_wheel' });
    await waitFor(() => t.errors.some((e) => e.deviceId === t.ids.A), 'surfaced as an ordinary error');
    await settle(100);
    assert.deepEqual(t.outcomes, []);
    t.removeR('A');
    await waitFor(() => t.closed().length === 1, 'still completes');
  } finally { await t.teardown(); }
});

test('S02 U19: pending creates retire on typed refusal, deadline or disconnect, never on an unnumbered error', async () => {
  const t = await rig({ lifecycleTimeoutMs: 800 });
  try {
    const probe = async (name) => {
      const c = t.dm.createAgent({ deviceId: t.ids.A, workspace: '/proj/s02', anchorRef: S, provider: 'pi', name });
      await waitFor(() => t.held.some((x) => x.type === 'create_agent' && x.payload.req_id === c.reqId), 'create sent');
      return c;
    };
    const bare = async () => {
      const n = t.errors.length;
      t.send('A', 'error', { code: 'unsupported_type', reason: 'unknown frame type' });
      await waitFor(() => t.errors.length > n, 'error surfaced');
      return t.errors.at(-1);
    };

    // An unnumbered error does not retire the create: the next close stays ambiguous.
    const c1 = await probe('c1');
    assert.equal((await bare()).code, 'unsupported_type');
    const r1 = await t.close('A');
    assert.equal((await bare()).code, 'unsupported_type', 'create still pending: diagnostic only');
    // Its typed refusal retires it: now the bare error qualifies as a warning for r1.
    t.send('A', 'create_agent_result', { req_id: c1.reqId, ok: false, reason: 'provider_unavailable' });
    await settle(50);
    assert.deepEqual([(await bare()).code, t.errors.at(-1).reqId], [CLOSE_MAYBE_UNSUPPORTED, r1]);
    await waitFor(() => t.outcomes.length === 1, 'r1 expires');
    assert.deepEqual([t.outcomes[0].reqId, t.outcomes[0].outcome], [r1, 'timeout'], 'never settled by the warning');

    // Deadline: a create with no answer within the deadline stops blocking.
    await probe('c2');
    await settle(900);
    const r2 = await t.close('A');
    assert.deepEqual([(await bare()).code, t.errors.at(-1).reqId], [CLOSE_MAYBE_UNSUPPORTED, r2]);

    // Disconnect: creates written on the lost connection retire with it.
    await probe('c3');
    t.daemons.A.dropAll();
    await waitFor(() => t.outcomes.some((o) => o.reqId === r2 && o.outcome === 'disconnected'), 'r2 fails closed');
    await waitFor(() => t.dm.isReady(t.ids.A) && t.dm.agent(t.uid('A')), 'reconnected');
    const r3 = await t.close('A');
    assert.deepEqual([(await bare()).code, t.errors.at(-1).reqId], [CLOSE_MAYBE_UNSUPPORTED, r3]);
    assert.ok(t.dm.agent(t.uid('A')), 'never hidden');
  } finally { await t.teardown(); }
});

test('S02 U21: unsupported errors racing ahead of ok (scroll_wheel or bare) leave the close to finish', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.send('A', 'error', { code: 'unsupported_type', reason: 'unknown frame type: scroll_wheel' });
    await waitFor(() => t.errors.some((e) => e.deviceId === t.ids.A && e.code === 'unsupported_type'), 'specific reason: diagnostic');
    t.send('A', 'error', { code: 'unsupported_type', reason: 'unknown frame type' });
    await waitFor(() => t.errors.some((e) => e.code === CLOSE_MAYBE_UNSUPPORTED && e.reqId === reqA), 'bare: qualified warning');
    await settle(100);
    assert.deepEqual(t.outcomes, []);
    t.ok('A', reqA);
    t.removeR('A');
    await waitFor(() => t.closed().length === 1, 'genuine ok + removal still closes');
    assert.equal(t.outcomes.length, 1);
  } finally { await t.teardown(); }
});

test('S02 U22: after ok, a repeated or contradictory typed result is ignored and the catalog finishes it', async () => {
  const t = await rig();
  try {
    const reqA = await t.close('A');
    t.ok('A', reqA);
    await settle(100);
    t.send('A', 'close_session_result', { req_id: reqA, ok: false, reason: 'target_not_found' });
    t.send('A', 'close_session_result', { req_id: reqA, ok: false, reason: 'unsupported_type' });
    t.ok('A', reqA);
    await settle(200);
    assert.deepEqual(t.outcomes, []);
    t.removeR('A');
    await waitFor(() => t.closed().length === 1, 'closed');
    await settle(100);
    assert.equal(t.outcomes.length, 1);
  } finally { await t.teardown(); }
});

test('S02 U23: an automatic reconnect judges catalog order by the new socket only', async () => {
  const t = await rig();
  try {
    const client = t.dm._clients.get(t.ids.A);
    for (let i = 0; i < 9; i++) t.daemons.A.sendDelta({});
    await waitFor(() => client.lastSeq === 10, 'old socket at seq 10');
    t.daemons.A.holdList = true;
    t.daemons.A.dropAll();
    const lists = (conn) => t.held.filter((x) => x.type === 'list' && x.conn === conn);
    const fresh = await waitFor(() => {
      const conn = [...t.daemons.A.hub.conns][0];
      return conn && lists(conn).length === 1 ? conn : null;
    }, 'new socket asks for its first listing');
    assert.equal(t.dm._clients.get(t.ids.A), client, 'same Client, new socket');
    // A delta numbered by the new socket arrives before that first listing.
    fresh.send('list_delta', { seq: 2, added_sessions: [], removed_refs: [R], changed_sessions: [], changed_workspaces: [] });
    await waitFor(() => lists(fresh).length === 2, 'early delta left unapplied: resync requested');
    assert.ok(t.dm.agent(t.uid('A')), 'the unapplied delta removed nothing');
    t.daemons.A.holdList = false;
    const N = '/tmp/tmux-1000/default\x1f%9';
    fresh.send('listing', { req_id: lists(fresh)[1].payload.req_id, seq: 2, workspaces: catalog([S, N]) });
    await waitFor(() => t.dm.agent(t.uid('A', N)), 'restored catalog applied');
    assert.equal(t.dm.agent(t.uid('A')), undefined);
    assert.equal(client.lastSeq, 2);
  } finally { await t.teardown(); }
});

test('S02 U20: unlisted owned panes keep title and focus; unowned or closed sessions are not retained', async () => {
  const { projectLayoutAgents, focusedAgent } = await import('../src/lib/layoutAgents.js');
  const agent = (uid, title) => ({ key: uid, uid, title, deviceName: 'A', state: 'idle', status: 'idle' });
  const live1 = new Map([['A::r', agent('A::r', 'pi leader')], ['A::x', agent('A::x', 'never opened')]]);
  let { byKey, known } = projectLayoutAgents(live1, ['A::r'], new Map());
  assert.deepEqual([...known.keys()], ['A::r'], 'only owned sessions are remembered');

  // r leaves the listing (filter, gap, reconnect) while its pane stays.
  ({ byKey, known } = projectLayoutAgents(new Map(), ['A::r'], known));
  assert.equal(byKey.get('A::r').title, 'pi leader', 'Tab title is not the raw uid');
  assert.equal(byKey.get('A::r').status, 'unknown');
  ({ byKey, known } = projectLayoutAgents(new Map(), ['A::r'], known));
  assert.equal(byKey.get('A::r').title, 'pi leader', 'still retained on later renders');
  assert.equal(focusedAgent('A::r', byKey, [agent('A::n', 'neighbour')]).key, 'A::r', 'focus stays on the active pane');
  assert.equal(focusedAgent('A::cold', byKey, [agent('A::n', 'neighbour')]).key, 'A::cold', 'even with no metadata at all');

  // Churn of sessions never owned leaves nothing behind.
  for (let i = 0; i < 50; i++) ({ known } = projectLayoutAgents(new Map([[`A::c${i}`, agent(`A::c${i}`, 'c')]]), ['A::r'], known));
  assert.deepEqual([...known.keys()], ['A::r']);

  // After a confirmed close the uid is no longer owned: a stale model render cannot reinsert it.
  ({ known } = projectLayoutAgents(new Map([['A::r', agent('A::r', 'pi leader')]]), [], known));
  assert.equal(known.size, 0);
  ({ byKey } = projectLayoutAgents(new Map(), ['A::r'], known));
  assert.equal(byKey.has('A::r'), false, 'reopened later without a listing: no stale metadata');
});

/* ——— workspace edits ——— */

const leaf = (uid) => ({ kind: 'leaf', uid });
const split = (axis, ratio, first, second) => ({ kind: 'split', axis, ratio, first, second });

function nestedWorkspace() {
  // Tab 1: A | (B:.30:C), active B.  Tab 2: an unrelated durable session D.  Preview: none.
  let state = createMultiWorkspace();
  state = openSessionInActiveTab(state, 'h::D');
  state = createWorkspaceTab(state);
  const root = split('x', 0.25, leaf('h::A'), split('x', 0.3, leaf('h::B'), leaf('h::C')));
  const tabs = state.tabs.map((tab) => (tab.id === state.activeTabId
    ? { ...tab, root, activeUid: 'h::B', isBlank: false, name: 'kept', pinned: true }
    : tab));
  return { ...state, tabs, root, activeUid: 'h::B' };
}

test('S02 U11: a confirmed remote close promotes the surviving subtree with its own ratio', () => {
  const state = nestedWorkspace();
  const next = removeSessionFromWorkspace(state, 'h::A');
  const tab = next.tabs.find((t) => t.id === state.activeTabId);
  assert.deepEqual(tab.root, split('x', 0.3, leaf('h::B'), leaf('h::C')), 'B:.30:C intact, not re-equalized');
  assert.equal(tab.activeUid, 'h::B');
  assert.deepEqual([tab.name, tab.pinned], ['kept', true]);
  assert.deepEqual(next.tabs.map((t) => t.id), state.tabs.map((t) => t.id), 'tab objects and order kept');
  assert.deepEqual(getLeaves(next.tabs.find((t) => t.id !== state.activeTabId).root), ['h::D']);

  // The local pane close keeps its existing equalization and is a separate path.
  const local = closeWorkspacePane(state, 'h::A');
  assert.equal(local.tabs.find((t) => t.id === state.activeTabId).root.ratio, 0.5);
});

test('S02 U11b: a confirmed close of a target in an inactive tab or preview leaves everything else alone', () => {
  let state = nestedWorkspace();
  state = smartOpenSession(state, 'h::P');               // preview over the active tab
  const inactive = removeSessionFromWorkspace(state, 'h::D');
  const emptied = inactive.tabs.find((t) => t.id !== state.activeTabId);
  assert.ok(emptied, 'emptied tab is kept as a blank tab, not discarded');
  assert.equal(emptied.root, null);
  assert.equal(inactive.previewUid, state.previewUid);
  assert.deepEqual(inactive.tabs.find((t) => t.id === state.activeTabId).root, state.tabs.find((t) => t.id === state.activeTabId).root);

  const preview = removeSessionFromWorkspace(state, state.previewUid);
  assert.equal(preview.previewUid, null);
  assert.deepEqual(preview.tabs.map((t) => t.root), state.tabs.map((t) => t.root));
});

/* ——— App contract: disappearance is not a close ——— */

test('S02 U12: App edits the workspace only on a confirmed close and keeps unlisted panes identifiable', () => {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const calls = app.match(/removeSessionFromWorkspace\(/g) || [];
  assert.equal(calls.length, 1, 'one call site');
  assert.match(app, /if \(outcome === 'closed'\) \{\s*setWorkspace\(\(prev\) => removeSessionFromWorkspace\(prev, uid\)\)/);
  const ghost = app.slice(app.indexOf('const ghostTimers'), app.indexOf('const matchSelected'));
  assert.doesNotMatch(ghost, /setWorkspace|removeSessionFromWorkspace|shims\.current\.delete/, 'a row leaving the list never edits the layout');
  assert.doesNotMatch(app, /dismissedUids|已从工作台移出|awaitingListing/);
  assert.match(app, /const activeAgent = focusedAgent\(activeKey, layoutAgentByKey, panes\)/, 'focus never moves to a neighbour pane');
  assert.match(app, /projectLayoutAgents\(agentByKey, openKeys, knownLayoutAgentsRef\.current\)/, 'metadata kept only for owned panes');
  assert.match(app, /agentsByUid=\{layoutAgentByKey\}/);
  assert.match(app, /agentByKey=\{layoutAgentByKey\}/);
});

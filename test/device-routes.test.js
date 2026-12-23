// One paired host, several addresses: what is stored, proved, dialled, learned and used.
// Contract: win:diff/device/host-proof, shared:device/{host-routes,retry-policy,open-policy}, win:diff/{transport/handshake,transport/settings,input/endpoint}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeviceManager } from '../src/core/devices.js';
import { KEYS, loadDevices } from '../src/core/store.js';
import { sleep } from './stage1-app-fixture.js';
import { MemoryWire, R, CWD, rows, catalog, storage, until } from './stage1-v2-wire-fixture.js';
import { HOST, HOST2, TOKEN, WRONG, LAN, LAN2, TS, ws, ipOf, hostLab } from './stage3-fixture.js';

const paired = (over = {}) => ({ id: 'h', name: 'Studio', url: ws(LAN), token: TOKEN, hostId: HOST, routes: [ws(TS)], ...over });
/** A manager whose hosts and sockets are simulated; `log` is the order of proofs and dials. */
function rig(t, { hosts = [{ at: [LAN, TS] }], devices = [paired()], start = true, ...opts } = {}) {
  const log = [], lab = hostLab(hosts), sockets = [], states = [], data = storage();
  const dm = new DeviceManager({
    storage: data, autoLocal: false, seedDevices: devices, modelDebounceMs: 0,
    backoff: { baseMs: 5, maxMs: 5, factor: 1, jitter: 0 },
    hostProbe: { whoami: lab.whoami, identify: (a) => { log.push(`prove ${a.host}`); return lab.identify(a); } },
    wsFactory: (url) => { const s = new MemoryWire(url); sockets.push(s); log.push(`dial ${ipOf(url)}`); return s; },
    onDeviceChange: (ds) => { const s = ds[0]?.state; if (s && s !== states.at(-1)) states.push(s); },
    ...opts,
  });
  t.after(() => dm.disconnectAll());
  if (start) dm.connectAll();
  const r = {
    dm, lab, log, sockets, states, data,
    at: (ip) => sockets.filter((s) => ipOf(s.url) === ip),
    dialled: (ip, count = 1, ms) => until(() => r.at(ip).length >= count && r.at(ip)[count - 1], `${ip} is dialled`, ms),
    row: () => dm.devices[0],
    saved: () => JSON.parse(data.getItem(KEYS.devices) ?? 'null'),
    /** Lets the host accept; a race may settle a few turns later. */
    async ready(socket) { socket.open(); socket.accept(); await until(() => r.row().state === 'ready' && socket.of('list').length, 'ready'); return socket; },
  };
  return r;
}
const refuse = (socket) => { socket.open(); socket.receive('auth_ack', { ok: false, reason: 'bad token' }); };

/* Stored record */
const read = (record) => { const data = storage(); data.setItem(KEYS.devices, JSON.stringify([record])); return loadDevices(data); };
const four = { id: 'h', name: 'Studio', url: ws(LAN), token: TOKEN };

test('a record keeps its host id and its other routes; an old record reads exactly as before', () => {
  assert.deepEqual(read(paired()), [paired()]);
  assert.deepEqual(read(four), [four]);
});
test('a bad host id drops the routes with it and never the device', () => {
  for (const hostId of ['short', 'has space', 7, '', null]) assert.deepEqual(read(paired({ hostId })), [four], String(hostId));
  assert.deepEqual(read({ ...four, routes: [ws(TS)] }), [four], 'routes without a host id');
});
test('only private routes other than the main address are kept', () => {
  assert.deepEqual(read(paired({ routes: [ws(TS), ws(LAN), ws('8.8.8.8'), 'junk', 7, ws('127.0.0.1'), ws(LAN2), ws(TS)] }))[0].routes, [ws(TS), ws(LAN2)]);
  assert.ok(!read(paired({ routes: 'junk' }))[0].routes?.length);
});
test('the device list names the host id, or null, and still never the token', (t) => {
  const { dm } = rig(t, { devices: [paired(), { ...four, id: 'plain' }], start: false });
  assert.deepEqual(dm.devices.map((d) => d.hostId), [HOST, null]);
  assert.ok(!JSON.stringify(dm.devices).includes(TOKEN));
});

/* Registration */
test('registering the same host again updates its record and connects again; another host is a new record', async (t) => {
  const r = rig(t, { devices: [], hosts: [{ at: [LAN, TS] }] });
  const id = r.dm.addDevice({ name: 'Studio', url: ws(LAN), token: WRONG, hostId: HOST, routes: [ws(LAN)] });
  assert.equal(typeof id, 'string');
  await until(() => r.row().state === 'stopped' && r.lab.asked('identify').length, 'the wrong token is refused');
  r.dm.setChecked(id, false);
  assert.equal(r.dm.addDevice({ name: 'Studio 2', url: ws(LAN), token: TOKEN, hostId: HOST, routes: [ws(LAN), ws(TS)] }), id);
  assert.deepEqual(r.dm.devices.map((d) => [d.id, d.name, d.checked, d.hostId]), [[id, 'Studio 2', true, HOST]]);
  assert.deepEqual(r.saved(), [{ id, name: 'Studio 2', url: ws(LAN), token: TOKEN, hostId: HOST, routes: [ws(TS)] }]);
  await r.dialled(TS);
  assert.notEqual(r.dm.addDevice({ name: 'Other', url: ws(LAN2), token: TOKEN, hostId: HOST2 }), id);
  assert.equal(r.dm.devices.length, 2);
});
test('devices without a host id are never merged, even with one address', (t) => {
  const { dm } = rig(t, { devices: [], start: false });
  const ids = [1, 2].map(() => dm.addDevice({ name: 'x', url: ws(LAN), token: TOKEN }));
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(dm.devices.map((d) => d.hostId), [null, null]);
});

/* Dialling */
test('a route is dialled only after it proved itself, Tailscale first, and the token goes only into that socket', async (t) => {
  const r = rig(t);
  const socket = await r.dialled(TS);
  assert.deepEqual(r.log, [`prove ${TS}`, `dial ${TS}`]);
  await r.ready(socket);
  assert.deepEqual(socket.sent.map((m) => m.type), ['auth', 'list']);
  assert.equal(socket.sent[0].payload.token, TOKEN);
  assert.ok(!JSON.stringify(r.lab.calls).includes(TOKEN));
  await sleep(60);
  assert.equal(r.at(LAN).length, 0, 'the other route was not needed');
});
test('a wrong token is refused by the proof: nothing is dialled, and it is not tried again', async (t) => {
  const r = rig(t, { devices: [paired({ token: WRONG })] });
  await until(() => r.lab.asked('identify').length === 2 && r.row().state === 'stopped', 'every route refused');
  assert.ok(r.row().lastError);
  await sleep(80);
  assert.deepEqual([r.sockets.length, r.lab.asked('identify').length, r.row().state], [0, 2, 'stopped']);
});
test('another host at the address, or none, is worth another try and gets no token', async (t) => {
  for (const [what, hosts] of [['another host', [{ at: [LAN, TS], hostId: HOST2 }]], ['nobody', []]]) {
    await t.test(what, async (t) => {
      const r = rig(t, { hosts });
      await until(() => r.lab.asked('identify').length >= 6, 'it keeps trying');
      assert.equal(r.sockets.length, 0);
      assert.notEqual(r.row().state, 'stopped');
      r.lab.hosts.splice(0, 9, { at: [LAN, TS] });
      await r.ready(await r.dialled(TS));
    });
  }
});
test('one refusing and one unreachable route is not a refusal', async (t) => {
  const r = rig(t, { hosts: [{ at: [TS], token: WRONG }] });
  await until(() => r.lab.asked('identify').length >= 6, 'it keeps trying');
  assert.notEqual(r.row().state, 'stopped');
});
test('the connection is refused only when the host turns the token down on every route', async (t) => {
  const r = rig(t);
  refuse(await r.dialled(TS));
  refuse(await r.dialled(LAN));
  await until(() => r.row().state === 'stopped', 'refused');
  await sleep(60);
  assert.equal(r.sockets.length, 2);
});
test('a preferred route that drops hands over at once; the device shows one connection throughout', async (t) => {
  const r = rig(t);
  const first = await r.dialled(TS), begin = performance.now();
  first.drop();
  await r.ready(await r.dialled(LAN));
  assert.ok(performance.now() - begin < 700, 'without waiting for the head start');
  assert.equal(r.states.filter((s) => s === 'ready').length, 1);
  assert.ok(!r.states.slice(r.states.indexOf('connecting') + 1).includes('stopped'), r.states.join());
});
test('a silent preferred route is overtaken after its head start and closed', async (t) => {
  const r = rig(t);
  const silent = await r.dialled(TS);
  silent.open();
  await r.ready(await r.dialled(LAN, 1, 3000));
  await until(() => silent.readyState === MemoryWire.CLOSED, 'the loser is closed');
  assert.deepEqual([r.row().state, silent.sent.some((m) => m.type === 'list')], ['ready', false]);
  await sleep(60);
  assert.equal(r.sockets.length, 2, 'the loser does not dial again by itself');
});
test('losing the route in use races all of them again and restores the subscriptions on the new one', async (t) => {
  const r = rig(t);
  const first = await r.ready(await r.dialled(TS));
  first.full([catalog(rows([R]))]);
  r.dm.subscribe(`h::${R}`, 24, 80);
  r.lab.hosts.splice(0, 9, { at: [LAN] });
  first.drop();
  const next = await r.ready(await r.dialled(LAN, 1, 3000));
  assert.deepEqual(next.of('subscribe').map((s) => s.ref), [R]);
});
test('a device without a host id is dialled as before: one address, no questions', async (t) => {
  const r = rig(t, { devices: [four] });
  assert.deepEqual(r.log, [`dial ${LAN}`]);
  await r.ready(r.sockets[0]);
  await sleep(40);
  assert.equal(r.lab.calls.length, 0);
});
test('a loopback route needs no proof', async (t) => {
  const r = rig(t, { devices: [paired({ url: ws('127.0.0.1'), routes: [] })], hosts: [] });
  await r.dialled('127.0.0.1');
  assert.equal(r.lab.asked('identify').length, 0);
});
test('outside the desktop shell a paired host stays in a failure that can be tried again, and no token leaves', async (t) => {
  const unsupported = async () => { throw 'unsupported_platform: desktop only'; };
  let asked = 0;
  const r = rig(t, { hostProbe: { whoami: unsupported, identify: () => { asked++; return unsupported(); } } });
  await until(() => asked >= 4, 'it keeps trying');
  assert.deepEqual([r.sockets.length, r.row().state === 'stopped'], [0, false]);
});

/* Learning */
test('after connecting, the other addresses of the host are asked for over the current route, proved and stored', async (t) => {
  const IMPOSTOR = '10.9.9.9', OTHER = '10.9.9.8';
  const r = rig(t, {
    devices: [paired({ routes: [] })],
    hosts: [{ at: [LAN, TS], addresses: [LAN, TS, IMPOSTOR, OTHER, '8.8.8.8', '127.0.0.1'] }, { at: [IMPOSTOR], token: WRONG }, { at: [OTHER], hostId: HOST2 }],
  });
  const socket = await r.ready(await r.dialled(LAN));
  await until(() => r.saved()?.[0].routes?.length, 'a route is learned');
  await until(() => r.lab.asked('identify').some((a) => a.host === OTHER), 'every private address is tried');
  await sleep(30);
  assert.deepEqual([...new Set(r.lab.asked('whoami').map((a) => a.host))], [LAN]);
  assert.deepEqual(r.saved(), [paired({ routes: [ws(TS)] })]);
  assert.ok(!r.lab.asked('identify').some((a) => ['8.8.8.8', '127.0.0.1'].includes(a.host)));
  assert.deepEqual([r.sockets.length, r.row().state], [1, 'ready'], 'the connection in use is left alone');
  socket.drop();
  await r.dialled(TS);
});
test('the port in the answer is the port of the learned addresses', async (t) => {
  const r = rig(t, { devices: [paired({ routes: [], url: ws(LAN, 9911) })], hosts: [{ at: [LAN, TS], port: 9911 }] });
  await r.ready(await r.dialled(LAN));
  await until(() => r.saved()?.[0].routes?.length, 'a route is learned');
  assert.deepEqual(r.saved()[0].routes, [ws(TS, 9911)]);
});
test('a failed question changes nothing and is not announced', async (t) => {
  const errors = [];
  const r = rig(t, { devices: [paired({ routes: [] })], onError: (e) => errors.push(e) });
  const socket = await r.dialled(LAN);
  r.lab.hosts.length = 0;
  await r.ready(socket);
  await until(() => r.lab.asked('whoami').length, 'it asked');
  await sleep(30);
  assert.deepEqual([r.row().state, r.row().lastError, errors, r.saved()?.[0].routes?.length ?? 0], ['ready', null, [], 0]);
});
test('a rename made meanwhile is kept; routes proved for an older token are not written', async (t) => {
  for (const [change, check] of [
    [(dm) => dm.renameDevice('h', 'Renamed'), async (r) => { await until(() => r.saved()?.[0].routes?.length, 'learned'); assert.deepEqual(r.saved(), [paired({ name: 'Renamed', routes: [ws(TS)] })]); }],
    [(dm) => dm.updateDevice('h', { token: 'replaced' }), async (r) => { await sleep(60); assert.deepEqual([r.saved()[0].token, r.saved()[0].routes?.length ?? 0], ['replaced', 0]); }],
  ]) {
    let release;
    const gate = new Promise((done) => { release = done; });
    const r = rig(t, { devices: [paired({ routes: [] })], hosts: [{ at: [LAN], addresses: [LAN, TS] }, { at: [TS], proofGate: gate }] });
    await r.ready(await r.dialled(LAN));
    await until(() => r.lab.asked('identify').some((a) => a.host === TS), 'the proof is under way');
    change(r.dm);
    release();
    await check(r);
  }
});

/* Upload */
test('an image is uploaded over the route in use, not the stored main address', async (t) => {
  const uploads = [];
  const r = rig(t, { nativeInvoke: async (cmd, args) => { uploads.push([cmd, args.url]); return '/tmp/x.png'; } });
  const socket = await r.ready(await r.dialled(TS));
  socket.full([catalog(rows([R]), CWD)]);
  await r.dm.uploadAndPreview(`h::${R}`, { name: 'x.png', mime: 'image/png', bytes: new Uint8Array([1]) });
  assert.deepEqual(uploads, [['upload_http', `http://${TS}:9900/upload`]]);
});

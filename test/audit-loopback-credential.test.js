// A loopback address on another port may be a tunnel to another host. Only 127.0.0.1:9900 is this computer's own service.
// Contract: shared:device/entry-form, shared:wsl/handover, shared:device/open-policy, shared:device/nearby-merge,
// win:diff/device/local-service, win:diff/device/pair-source as fixed on 2026-12-27 (RC-1341, RC-1342).
// The page is the production one; the hosts and WSL are simulated, and each host keeps every token it was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktop, HOST, HOST2, LAN, LAN2 } from './stage3-fixture.js';
import { loopbackHosts, wslService } from './stage1-app-fixture.js';
import { until } from './stage1-v2-wire-fixture.js';

const at = (port, host = '127.0.0.1') => `ws://${host}:${port}/ws`;
const WSL = 'token-of-the-wsl-service', A = 'token-of-host-a', B = 'token-of-host-b';
const LOCAL = { id: 'local', name: 'Local', url: at(9900), token: '' };
const TUNNEL = { id: 'tunnel', name: 'Tunnel A', url: at(39901), token: A };

/** The page with these saved devices. This computer's service listens on 9900; hosts A and B are behind 39901 and 39902. */
async function open(t, records, { checked = records.map((d) => d.id), wsl = wslService(WSL), ...options } = {}) {
  const u = await desktop(t, { records, checked, wsl, ...options });
  const hosts = { 9900: { token: WSL, refs: ['local-1'] }, 39901: { token: A, refs: ['a-1'] }, 39902: { token: B, refs: ['b-1'] } };
  const net = loopbackHosts(u.f, hosts);
  const all = () => u.devices().map(({ id, name, url, checked: on }) => ({ id, name, url, checked: on, token: u.f.manager().getDeviceToken(id) }));
  const s = {
    u, wsl, hosts, all,
    at: (port) => all().filter((d) => new URL(d.url).port === String(port)),
    wait: (cond, label) => until(() => { net.serve(); return cond(); }, label, 6000),
    /** Connected, with its sessions listed. */
    online(port) {
      const d = u.devices().find((x) => new URL(x.url).port === String(port));
      const listed = u.f.side().spaces.flatMap((sp) => sp.sessions.map((x) => x.uid));
      return d?.state === 'ready' && hosts[port].refs.every((ref) => listed.includes(`${d.id}::${ref}`));
    },
    allOnline: (...ports) => s.wait(() => ports.every(s.online), `${ports.join(', ')} online`),
    async reconnect(port) {
      const { calls } = hosts[port];
      net.drop(port);
      await s.wait(() => hosts[port].calls > calls && s.online(port), `${port} online again`);
    },
    register(name, url, token) {
      u.openAdd();
      u.set(u.input('add-name'), name);
      u.set(u.input('add-url'), url);
      u.set(u.input('add-token'), token);
      u.submit();
    },
    /** Every token that reached each host. */
    sent: () => Object.fromEntries(Object.entries(hosts).map(([port, h]) => [port, [...new Set(h.got)]])),
    /** The token of WSL has been read and has reached a host. */
    delivered: () => s.wait(() => wsl.calls.includes('token') && Object.values(s.sent()).flat().includes(WSL), 'the token of WSL is sent to a host'),
    /** The saved devices and choices, for a page opened later. */
    async leave() {
      await s.wait(() => JSON.stringify(u.saved()?.map((d) => [d.id, d.url, d.token])) === JSON.stringify(all().map((d) => [d.id, d.url, d.token])), 'the devices are saved');
      return [u.saved(), { checked: all().filter((d) => d.checked).map((d) => d.id), data: u.f.mem }];
    },
  };
  return s;
}

test('RC-1341: registering loopback addresses on other ports adds hosts and leaves Local as it was', async (t) => {
  let before, left;
  await t.test('registered, then lost and found again', async (t) => {
    const s = await open(t, []);
    await s.allOnline(9900);
    before = s.at(9900);
    s.register('Host A', at(39901), A);
    s.register('Host B', at(39902, 'localhost'), B);
    assert.deepEqual(s.at(9900), before, 'Local keeps its id, name, address, token and check');
    assert.deepEqual(s.all().map((d) => [d.name, d.url, d.token, d.checked]),
      [['Local', at(9900), WSL, true], ['Host A', at(39901), A, true], ['Host B', at(39902, 'localhost'), B, true]]);
    await s.allOnline(9900, 39901, 39902);
    await s.reconnect(39902);
    await s.reconnect(9900);
    assert.deepEqual([s.at(9900), s.all().length], [before, 3]);
    assert.deepEqual(s.sent(), { 9900: [WSL], 39901: [A], 39902: [B] });
    left = await s.leave();
  });
  await t.test('after a restart', async (t) => {
    assert.ok(left, 'the page before it saved three devices');
    const s = await open(t, ...left);
    await s.allOnline(9900, 39901, 39902);
    assert.deepEqual([s.at(9900), s.all().length], [before, 3]);
    assert.deepEqual(s.sent(), { 9900: [WSL], 39901: [A], 39902: [B] });
  });
});

test('RC-1341: the same port again is the same device, by either loopback name; an empty token replaces the old one', async (t) => {
  // Not on Windows, where the token of WSL would be put back at once.
  const s = await open(t, [{ ...LOCAL, token: 'old' }, TUNNEL], { platform: 'macos', checked: ['tunnel'] });
  s.register('Mine', at(9900, 'localhost'), '');
  const mine = { id: 'local', name: 'Mine', url: at(9900, 'localhost'), token: '', checked: false };
  assert.deepEqual(s.all(), [mine, { ...TUNNEL, checked: true }]);
  s.register('Host A', at(39901, 'localhost'), 'new-token-of-a');
  assert.deepEqual(s.all(), [mine, { id: 'tunnel', name: 'Host A', url: at(39901, 'localhost'), token: 'new-token-of-a', checked: true }]);
});

test('RC-1342: the token of WSL goes to the device at 127.0.0.1:9900, not to the one whose id is local', async (t) => {
  const s = await open(t, [{ ...TUNNEL, id: 'local' }, { id: 'x', name: 'This PC', url: at(9900), token: 'old' }]);
  await s.delivered();
  assert.deepEqual(s.sent()[39901], [A], 'the host behind the tunnel only ever gets its own token');
  await s.allOnline(9900, 39901);
  assert.deepEqual(s.all(), [{ ...TUNNEL, id: 'local', checked: true }, { id: 'x', name: 'This PC', url: at(9900), token: WSL, checked: true }]);
  assert.deepEqual(s.sent()[39901], [A]);
});

test('RC-1342: when the only loopback device is a tunnel, Local is added beside it with the token of WSL', async (t) => {
  let left;
  const same = (s) => {
    assert.deepEqual(s.all()[0], { ...TUNNEL, id: 'local', checked: true }, 'the tunnel is as it was');
    assert.deepEqual(s.all().slice(1).map(({ id, ...d }) => d), [{ name: 'Local', url: at(9900), token: WSL, checked: true }]);
    assert.deepEqual([s.sent()[9900], s.sent()[39901]], [[WSL], [A]]);
  };
  await t.test('at the start, then lost and found again', async (t) => {
    const s = await open(t, [{ ...TUNNEL, id: 'local' }]);
    await s.delivered();
    assert.deepEqual(s.sent()[39901], [A], 'the host behind the tunnel only ever gets its own token');
    await s.allOnline(9900, 39901);
    same(s);
    await s.reconnect(39901);
    await s.reconnect(9900);
    same(s);
    left = await s.leave();
  });
  await t.test('after a restart', async (t) => {
    assert.ok(left, 'the page before it saved both devices');
    const s = await open(t, ...left);
    await s.allOnline(9900, 39901);
    same(s);
  });
});

test('RC-1342: a tunnel that is online does not hide that this computer was lost', async (t) => {
  const s = await open(t, [TUNNEL, { ...LOCAL, token: WSL }]);
  await s.allOnline(9900, 39901);
  const checks = () => s.wsl.calls.filter((c) => c === 'check').length;
  await s.wait(() => s.wsl.calls.at(-1) === 'token', 'the check at the start is over');
  assert.equal(checks(), 1);
  await s.reconnect(39901);
  assert.equal(checks(), 1, 'losing the tunnel is no reason to look at WSL');
  await s.reconnect(9900);
  assert.equal(checks(), 2, 'losing this computer is');
});

test('RC-1342: an error of a tunnel does not end the start of this computer', async (t) => {
  const wsl = wslService(WSL);
  let started;
  wsl.gate = new Promise((done) => { started = done; });
  const s = await open(t, [{ ...TUNNEL, token: 'wrong' }, LOCAL], { wsl });
  const card = () => s.u.f.lookup(s.u.f.WslBootstrapCard);
  await s.wait(() => wsl.calls.includes('start agentmirrord') && s.u.devices()[0].lastError, 'the tunnel is refused while WSL starts');
  assert.deepEqual([card()?.state, card()?.errorMsg], ['starting', '']);
  started();
  await s.allOnline(9900);
});

test('RC-1342: only this computer waits for the token of WSL; a tunnel without a token is connected at once', async (t) => {
  const wsl = wslService(WSL);
  let started;
  wsl.gate = new Promise((done) => { started = done; });
  const s = await open(t, [{ ...TUNNEL, token: '' }, LOCAL], { wsl });
  await s.wait(() => wsl.calls.includes('start agentmirrord'), 'WSL starts');
  await s.allOnline(39901);
  assert.equal(s.hosts[9900].calls, 0);
  started();
  await s.allOnline(9900);
  assert.deepEqual([s.sent()[9900], s.sent()[39901]], [[WSL], ['']]);
});

/** Opens the code for the phone; this computer's service and the hosts behind the tunnels all say who they are. */
async function pair(t, records) {
  const asked = [];
  const s = await open(t, records, { platform: 'macos', fetchImpl: async (url) => {
    asked.push(String(url));
    return { ok: true, json: async () => ({ host_id: new URL(url).port === '9900' ? HOST : HOST2, name: 'who answered', port: 9900 }) };
  } });
  const { default: PairingDialog } = await import('../src/components/chrome/PairingDialog.jsx');
  s.u.f.side().onToggleDevices();
  await s.u.f.lookup(s.u.f.DevicesPopover).onPairMobile();
  const dialog = () => s.u.f.lookup(PairingDialog);
  assert.equal(dialog().open, true);
  assert.deepEqual(asked, ['http://127.0.0.1:9900/pair/whoami'], 'only this computer is asked who it is');
  return Object.assign(s, { dialog });
}

test('RC-1342: the code for the phone is this computer\'s, with a tunnel saved before it', async (t) => {
  const { payload } = (await pair(t, [TUNNEL, { ...LOCAL, token: WSL }])).dialog();
  assert.deepEqual([payload.token, payload.host_id], [WSL, HOST]);
});

test('RC-1342: a code for the host behind a tunnel does not carry the identity of this computer', async (t) => {
  const { payload } = (await pair(t, [LOCAL, TUNNEL])).dialog();
  assert.deepEqual([payload.token, payload.host_id ?? null], [A, null]);
});

test('RC-1342: without any token the draft is this computer\'s, and the typed token is saved for it alone', async (t) => {
  const s = await pair(t, [{ ...TUNNEL, token: '' }, LOCAL]);
  const { payload, onSaveToken } = s.dialog();
  assert.deepEqual([payload.url, payload.token, payload.host_id], [at(9900), '', HOST]);
  onSaveToken('typed');
  assert.deepEqual(s.all().map((d) => d.token), ['', 'typed']);
});

test('RC-1342: looking for nearby hosts leaves out this computer, not the host behind a tunnel', async (t) => {
  const s = await open(t, [TUNNEL, LOCAL], { hosts: [
    { at: ['127.0.0.1', LAN], hostId: HOST, name: 'This computer' },
    { at: ['127.0.0.1'], port: 39901, hostId: HOST2, name: 'Host A' }, { at: [LAN2], hostId: HOST2, name: 'Host A' },
  ] });
  s.u.openAdd();
  s.u.pressPart('发现附近主机');
  await s.wait(() => { s.u.dom(); return s.u.scans.length; }, 'the scan has begun');
  for (const host of [LAN, LAN2]) s.u.scans[0].see({ host });
  await s.wait(() => s.u.lab.asked('whoami').length >= 3 && s.u.says('找到'), 'a host is listed');
  assert.deepEqual(s.u.lab.asked('whoami').filter((q) => q.host === '127.0.0.1').map((q) => q.port), [9900]);
  assert.deepEqual([s.u.says('Host A'), s.u.says('This computer')], [true, false]);
});

// Who may be sent a pairing token: route kinds, dial order and the proof of identity.
// Contract: win:diff/device/host-proof, shared:device/host-routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST, HOST2, TOKEN, WRONG, LAN, TS, ws, hostLab } from './stage3-fixture.js';

const load = () => import('../src/core/hostIdentity.js');
const coded = (code) => (error) => { assert.equal(error?.code, code, String(error?.message ?? error)); return true; };

test('a host id is 8 to 64 letters, digits, underscores or hyphens', async () => {
  const { isHostId } = await load();
  for (const good of ['abcdefgh', 'A_b-C_d-', '01234567', 'x'.repeat(64), HOST]) assert.equal(isHostId(good), true, good);
  for (const bad of ['', 'abcdefg', 'x'.repeat(65), 'with space', 'dotted.name', '主机标识主机标识', 'abcdefgh\n', null, undefined, 12345678, ['abcdefgh']]) assert.equal(isHostId(bad), false, String(bad));
});
test('only plain ws addresses in the private and loopback ranges are routes', async () => {
  const { routeKind } = await load();
  const kinds = {
    tailscale: ['100.64.0.0', '100.90.1.2', '100.127.255.255'],
    lan: ['10.0.0.1', '10.255.1.1', '172.16.0.1', '172.31.255.1', '192.168.0.1', '192.168.255.9'],
    loopback: ['127.0.0.1'],
  };
  for (const [kind, ips] of Object.entries(kinds)) for (const ip of ips) assert.equal(routeKind(ws(ip)), kind, ip);
  assert.equal(routeKind(`wss://${LAN}:443/ws`), 'lan');
  for (const ip of ['100.63.255.255', '100.128.0.0', '172.15.0.1', '172.32.0.1', '192.167.1.1', '192.169.1.1', '11.0.0.1', '8.8.8.8', '0.0.0.0']) assert.equal(routeKind(ws(ip)), null, ip);
  for (const url of [`http://${LAN}:9900/ws`, `ws://${LAN}:9900/`, `ws://${LAN}:9900/ws/`, `ws://${LAN}:9900/other`, `ws://u@${LAN}:9900/ws`, `ws://u:p@${LAN}:9900/ws`,
    `ws://${LAN}:9900/ws?x=1`, `ws://${LAN}:9900/ws#x`, 'ws://studio.local:9900/ws', 'ws://[fd00::1]:9900/ws', '', 'nonsense', null, undefined, 7]) assert.equal(routeKind(url), null, String(url));
});
test('dialling puts Tailscale before the local network, keeps the order inside each, and drops repeats and the rest', async () => {
  const { dialOrder } = await load();
  const given = Object.freeze([ws('10.0.0.5'), ws(TS), ws('8.8.8.8'), ws(LAN), ws('100.64.0.9'), ws('10.0.0.5'), 'nonsense', ws(TS), ws('127.0.0.1')]);
  assert.deepEqual(dialOrder(given), [ws(TS), ws('100.64.0.9'), ws('10.0.0.5'), ws(LAN)]);
  assert.deepEqual(dialOrder([]), []);
});
test('the proof is the HMAC the daemon computes for the published example', async () => {
  const { identifyMac } = await load();
  const example = { token: 'pairing-token', hostId: 'A'.repeat(26), nonce: '00112233445566778899aabbccddeeff', ip: '192.0.2.7', port: 9900 };
  assert.equal(await identifyMac(example), '94a249b0dd5103c27295dcef7d3699659a22ed07f90d8a3e8d33207c45d46e94');
  for (const change of [{ token: 'pairing-tokeN' }, { hostId: 'B'.repeat(26) }, { nonce: 'ff112233445566778899aabbccddeeff' }, { ip: '192.0.2.8' }, { port: 9901 }]) {
    assert.notEqual(await identifyMac({ ...example, ...change }), await identifyMac(example), JSON.stringify(change));
  }
  assert.match(await identifyMac({ ...example, token: '配对令牌' }), /^[0-9a-f]{64}$/, 'the token is keyed as UTF-8 bytes');
});

const route = (over = {}) => ({ url: ws(LAN), hostId: HOST, token: TOKEN, ...over });
/** A probe whose one answer is changed by `edit`. */
const answering = (edit) => {
  const lab = hostLab([{ at: [LAN] }]);
  return { ...lab, identify: async (args) => { const r = await lab.identify(args); return edit(JSON.parse(r.body), r) ?? r; } };
};
test('a host that knows the token proves itself, and the token is in no request', async () => {
  const { proveRoute } = await load();
  const lab = hostLab([{ at: [LAN, TS] }]);
  assert.equal(await proveRoute({ ...route(), probe: lab }), true);
  assert.equal(await proveRoute({ ...route({ url: `wss://${TS}:9900/ws` }), probe: lab }), true);
  const [first, second] = lab.asked('identify');
  assert.deepEqual([first.host, first.port, first.secure, first.timeoutMs], [LAN, 9900, false, 4000]);
  assert.deepEqual([second.host, second.secure], [TS, true]);
  const bodies = [first, second].map((r) => JSON.parse(r.body));
  assert.deepEqual(Object.keys(bodies[0]).sort(), ['dest_ip', 'host_id', 'nonce', 'v']);
  assert.deepEqual([bodies[0].v, bodies[0].host_id, bodies[0].dest_ip], [1, HOST, LAN]);
  for (const { nonce } of bodies) assert.match(nonce, /^[0-9a-f]{32}$/);
  assert.notEqual(bodies[0].nonce, bodies[1].nonce, 'a nonce is never reused');
  assert.ok(!JSON.stringify(lab.calls).includes(TOKEN));
});
test('only a wrong proof counts as a rejection; every other failure has its own code', async () => {
  const { proveRoute } = await load();
  const prove = (probe, over) => proveRoute({ ...route(over), probe });
  await assert.rejects(prove(hostLab([{ at: [LAN], token: WRONG }])), coded('proof_rejected'));
  await assert.rejects(prove(hostLab([{ at: [LAN], hostId: HOST2 }])), coded('identity_mismatch'));
  await assert.rejects(prove(hostLab([{ at: [LAN], hostId: HOST2, token: WRONG }])), coded('identity_mismatch'));
  for (const status of [302, 404, 500]) await assert.rejects(prove(hostLab([{ at: [LAN], status }])), coded('http_status'));
  await assert.rejects(prove(hostLab([])), coded('unreachable'));
});
test('an answer bound to another address or port, or that cannot be read, is no proof and no rejection', async () => {
  const { proveRoute } = await load();
  for (const edit of [
    (b) => ({ status: 200, body: JSON.stringify({ ...b, bound: `${TS}:9900` }) }),
    (b) => ({ status: 200, body: JSON.stringify({ ...b, bound: `${LAN}:9901` }) }),
    () => ({ status: 200, body: 'not json' }),
    () => ({ status: 200, body: 'null' }),
  ]) {
    await assert.rejects(proveRoute({ ...route(), probe: answering(edit) }), (e) => { assert.ok(e?.code && e.code !== 'proof_rejected', String(e?.code)); return true; });
  }
});
test('an address that is not a private route is refused before anything is asked', async () => {
  const { proveRoute } = await load();
  for (const url of [ws('8.8.8.8'), 'ws://studio.local:9900/ws', 'ws://[fd00::1]:9900/ws', `ws://${LAN}:9900/other`]) {
    const lab = hostLab([{ at: [LAN] }]);
    await assert.rejects(proveRoute({ ...route({ url }), probe: lab }), coded('unsupported_route'), url);
    assert.equal(lab.calls.length, 0, url);
  }
});

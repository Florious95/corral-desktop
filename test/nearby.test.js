// Nearby hosts: merging what is seen, and the dialog that connects one. Every source is simulated.
// Contract: shared:device/nearby-merge, win:diff/device/nearby-scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { all, ancestors, text } from './css-cascade.js';
import { fixture } from './stage1-app-fixture.js';
import { until } from './stage1-v2-wire-fixture.js';
import { HOST, HOST2, TOKEN, WRONG, LAN, LAN2, TS, NAME, ws, ipOf, desktop, ui, settle, pairing } from './stage3-fixture.js';

const load = async () => (await import('../src/core/nearby.js')).createNearbyDiscovery;
const answer = (hostId, name, addresses = [], port = 9900) => ({ v: 1, host_id: hostId, name, port, addresses });
const seen = (host, over = {}) => ({ host, port: 9900, advertisedHostId: null, source: 'lan', ...over });
/** Discovery over hand-fed sightings; an unknown address fails its question. */
async function rig(answers, excluded = []) {
  const create = await load(), asked = [], lists = [], scans = [];
  // Usable as an array or as a set: the contract names the option, not its type.
  const excludedHostIds = Object.assign([...excluded], { has: (id) => excluded.includes(id) });
  const d = create({
    start: async (onSighting) => { const scan = { see: onSighting, stops: 0 }; scans.push(scan); return () => { scan.stops++; }; },
    whoami: async (q) => { asked.push(q); const a = answers[`${q.host}:${q.port}`]; if (!a) throw new Error('unreachable'); return typeof a === 'function' ? a() : a; },
    excludedHostIds, onChange: (hosts) => lists.push(structuredClone(hosts)),
  });
  await d.start();
  return { d, asked, lists, scans, last: () => lists.at(-1) ?? [], see: async (...s) => { for (const x of s) scans.at(-1).see(x); await settle(); } };
}

test('one host seen both ways is one entry with both sources and its Tailscale address first', async () => {
  const r = await rig({ [`${LAN}:9900`]: answer(HOST, ' Studio ', [LAN, TS]), [`${TS}:9900`]: answer(HOST, 'Studio', [LAN, TS]) });
  await r.see(seen(LAN, { advertisedHostId: HOST }), seen(TS, { source: 'tailscale' }));
  assert.equal(r.last().length, 1);
  const [h] = r.last();
  assert.deepEqual([h.hostId, h.name, h.port, h.urls, [...h.sources].sort()], [HOST, 'Studio', 9900, [ws(TS), ws(LAN)], ['lan', 'tailscale']]);
});
test('the address it was seen at counts even when the host does not report it', async () => {
  const r = await rig({ [`${LAN2}:9900`]: answer(HOST, 'Studio', [LAN]) });
  await r.see(seen(LAN2));
  assert.deepEqual([...r.last()[0].urls].sort(), [ws(LAN), ws(LAN2)].sort());
});
test('each address and port is asked once, for at most 2.5 seconds', async () => {
  const r = await rig({ [`${LAN}:9900`]: answer(HOST, 'Studio'), [`${LAN}:9901`]: answer(HOST2, 'Other', [], 9901) });
  await r.see(seen(LAN), seen(LAN), seen(LAN, { source: 'tailscale' }), seen(LAN, { port: 9901 }));
  await r.see(seen(LAN));
  assert.deepEqual(r.asked, [9900, 9901].map((port) => ({ host: LAN, port, timeoutMs: 2500 })));
  assert.equal(r.last().length, 2);
});
test('who does not answer, claims another identity or is this computer is not listed', async () => {
  const r = await rig({ [`${LAN}:9900`]: answer(HOST, 'Studio'), [`${LAN2}:9900`]: answer(HOST2, 'Mine') }, [HOST2]);
  await r.see(seen('10.0.0.9'), seen(LAN, { advertisedHostId: HOST2 }), seen(LAN2));
  assert.deepEqual(r.last(), []);
});
test('hosts are sorted by name; one without a name goes by its id', async () => {
  const names = ['beta', 'Alpha', '  ', 'gamma'];
  const r = await rig(Object.fromEntries(names.map((n, i) => [`10.0.0.${i}:9900`, answer(`host-id-${i}`, n)])));
  await r.see(...names.map((_, i) => seen(`10.0.0.${i}`)));
  assert.deepEqual(r.last().map((h) => h.name), ['Alpha', 'beta', 'gamma', 'host-id-2']);
});
test('stopping ends the source; what arrives later changes nothing', async () => {
  let release;
  const r = await rig({ [`${LAN}:9900`]: () => new Promise((done) => { release = () => done(answer(HOST, 'Studio')); }), [`${LAN2}:9900`]: answer(HOST2, 'Other') });
  await r.see(seen(LAN));
  await r.d.stop();
  const before = r.lists.length;
  release();
  await r.see(seen(LAN2));
  assert.deepEqual([r.scans[0].stops, r.lists.length, r.asked.length], [1, before, 1]);
});
test('starting again begins with an empty list and asks again', async () => {
  const r = await rig({ [`${LAN}:9900`]: answer(HOST, 'Studio') });
  await r.see(seen(LAN));
  assert.equal(r.last().length, 1);
  await r.d.stop(); await r.d.start(); await settle();
  assert.deepEqual(r.last(), []);
  await r.see(seen(LAN));
  assert.deepEqual([r.last().length, r.asked.length], [1, 2]);
});

/* Dialog in the production App */
const ENTRY = '发现附近主机', SEARCHING = '正在搜索局域网与 Tailscale 上的 Corral 主机…', PROVING = '正在验证主机身份…', REFUSED = '配对 Token 不正确，或该地址不是这台主机。';
const studio = (over = {}) => ({ at: [LAN, TS], ...over });
/** The first scan has begun; needs no timer, so it also works with a stopped clock. */
async function started(u) { for (let i = 0; i < 400 && !u.scans.length; i++) { await settle(1); u.f.run(); u.dom(); } }
async function open(t, options) {
  const u = await desktop(t, options);
  u.openAdd();
  assert.equal(u.scans.length, 0, 'nothing is scanned before the user asks');
  assert.ok(u.buttons('自动查找局域网与 Tailscale 上的 Corral 主机').length || u.says('自动查找局域网与 Tailscale 上的 Corral 主机'));
  u.pressPart(ENTRY);
  await started(u);
  assert.equal(u.addOpen(), false, 'the form makes room');
  assert.ok(u.dialog(ENTRY), 'the nearby dialog is open');
  assert.equal(u.scans.length, 1);
  const token = () => all(u.dialog(ENTRY) ?? u.dom(), (n) => n.tag === 'input' && n.attrs.type === 'password')[0];
  return Object.assign(u, {
    token,
    scan: () => u.scans.at(-1),
    // The add form shows the same words on its entry.
    isOpen: () => all(u.dom(), (n) => n.attrs.role === 'dialog' && text(n).includes(ENTRY) && !all(n, (x) => x.attrs.id === 'add-url').length).length > 0,
    async found(...sightings) { for (const s of sightings) u.scan().see(s); await until(() => { u.f.run(); return !u.says(SEARCHING); }, 'a host is listed'); },
    choose(name) {
      const label = all(u.dialog(ENTRY), (n) => n.tag === 'label' && text(n).includes(name))[0];
      const radio = label && all(label, (n) => n.tag === 'input' && n.attrs.type === 'radio')[0];
      if (radio) { assert.ok(!radio.props.disabled); radio.props.onChange({ target: { checked: true, value: radio.props.value }, currentTarget: { checked: true } }); u.f.run(); u.dom(); return; }
      const [row] = all(u.dialog(ENTRY), (n) => typeof n.props?.onClick === 'function' && text(n).includes(name) && !all(n, (x) => x !== n && x.props?.onClick && text(x).includes(name)).length);
      u.pressNode(row ?? ancestors(all(u.dialog(ENTRY), (n) => text(n).trim() === name).at(-1)).find((n) => n.props?.onClick), `the row ${name}`);
      u.f.run();
    },
    canConnect: () => { const b = u.button('连接'); assert.ok(b, 'the connect button'); return !b.props.disabled; },
  });
}

test('the entry is not there outside the desktop shell', async (t) => {
  const u = ui(await fixture(t, { nodes: true }));
  u.openAdd();
  assert.deepEqual([u.buttons(ENTRY).length, u.says(ENTRY)], [0, false]);
});
test('a wrong token connects nothing and saves nothing; the right one registers the host with every proved route', async (t) => {
  const u = await open(t, { hosts: [studio()] });
  assert.ok(u.says(SEARCHING));
  const before = u.devices().length;
  await u.found({ host: LAN, advertisedHostId: HOST }, { host: TS, source: 'tailscale' });
  await until(() => u.says('Tailscale') && u.says('局域网') && u.says('找到 1 台主机 · 选择一台以连接'), 'one row with both labels');
  assert.ok(u.says(NAME) && !u.says('已配对'));
  assert.ok(u.token(), 'the only host is chosen, so its token is asked for');
  assert.ok(all(u.dialog(ENTRY), (n) => text(n).includes('粘贴主机的配对 Token') || n.attrs.placeholder === '粘贴主机的配对 Token').length);
  assert.equal(u.canConnect(), false);
  u.set(u.token(), WRONG);
  u.press('连接');
  await until(() => u.says(REFUSED), 'the refusal is explained');
  assert.deepEqual([u.isOpen(), u.devices().length, u.socketsAt(LAN, TS).length], [true, before, 0]);
  assert.ok(!JSON.stringify(u.calls.filter(([c]) => c.startsWith('host_'))).includes(WRONG));
  u.set(u.token(), TOKEN);
  u.press('连接');
  await until(() => !u.isOpen(), 'connected');
  assert.deepEqual([u.devices().length, u.device().name, u.device().checked], [before + 1, NAME, true]);
  await until(() => u.socketsAt(TS).length, 'the Tailscale route is dialled first');
  assert.equal(u.socketsAt(LAN).length, 0);
  await until(() => u.saved()?.some((d) => d.hostId === HOST), 'saved');
  const record = u.saved().find((d) => d.hostId === HOST);
  assert.deepEqual([[record.url, ...record.routes].sort(), record.token], [[ws(TS), ws(LAN)].sort(), TOKEN]);
  await until(() => u.scans[0].stopped, 'the scan is stopped');
});
test('only the addresses that proved themselves become routes', async (t) => {
  const u = await open(t, { hosts: [{ at: [LAN], addresses: [LAN, TS, LAN2] }, { at: [LAN2], token: WRONG }] });
  await u.found({ host: LAN });
  u.set(u.token(), TOKEN);
  u.press('连接');
  await until(() => !u.isOpen() && u.saved()?.some((d) => d.hostId === HOST), 'one proof is enough');
  const record = u.saved().find((d) => d.hostId === HOST);
  assert.deepEqual([record.url, record.routes ?? []], [ws(LAN), []]);
});
test('a paired host needs no token: connecting checks the device that exists', async (t) => {
  const u = await open(t, { hosts: [studio()], seed: [{ id: 'known', name: 'Known', url: ws(LAN), token: TOKEN, hostId: HOST, routes: [ws(TS)] }] });
  assert.equal(u.device().checked, false);
  const before = u.devices().length;
  await u.found({ host: LAN });
  assert.ok(u.says('已配对'));
  assert.equal(u.token(), undefined);
  u.press('连接');
  await until(() => !u.isOpen(), 'connected');
  assert.deepEqual([u.devices().length, u.device().id, u.device().checked], [before, 'known', true]);
  await until(() => u.socketsAt(TS).length, 'and it is dialled');
});
test('with two hosts none is chosen for the user, and a choice survives later finds', async (t) => {
  const u = await open(t, { hosts: [studio({ at: [LAN] }), { at: [LAN2], hostId: HOST2, name: 'Zeta' }, { at: ['10.0.0.3'], hostId: 'third-host-id', name: 'Third' }] });
  for (const host of [LAN, LAN2]) u.scan().see({ host });
  await until(() => { u.f.run(); return u.says('找到 2 台主机'); }, 'both are listed');
  u.choose('Zeta');
  assert.ok(u.token());
  u.set(u.token(), TOKEN);
  u.scan().see({ host: '10.0.0.3' });
  await until(() => { u.f.run(); return u.says('找到 3 台主机'); }, 'the third joins');
  u.press('连接');
  await until(() => !u.isOpen(), 'connected');
  assert.deepEqual([u.device(HOST2)?.name, u.device(HOST)], ['Zeta', undefined]);
});
test('a host nobody can reach any more is named in the message, and the dialog stays', async (t) => {
  const u = await open(t, { hosts: [studio({ name: 'Studio' })] });
  await u.found({ host: LAN });
  u.lab.hosts.length = 0;
  u.set(u.token(), TOKEN);
  u.press('连接');
  await until(() => u.says('无法连接到「Studio」，请确认网络可达后重试。'), 'the failure is explained');
  assert.deepEqual([u.isOpen(), u.device()], [true, undefined]);
});
test('while the identity is checked neither Escape nor any button does anything', async (t) => {
  let release;
  const u = await open(t, { hosts: [studio({ proofGate: new Promise((done) => { release = done; }) })] });
  await u.found({ host: LAN });
  u.set(u.token(), TOKEN);
  u.press('连接');
  assert.ok(u.says(PROVING) && u.says('连接中…'));
  u.key('Escape');
  for (const name of ['连接中…', '重新扫描', '手动添加…', '取消']) {
    const b = u.button(name);
    if (b && !b.props.disabled) { b.props.onClick?.({ preventDefault() {}, stopPropagation() {}, currentTarget: b, target: b }); u.f.run(); }
  }
  await settle();
  assert.deepEqual([u.isOpen(), u.scans.length, u.addOpen()], [true, 1, false]);
  release();
  await until(() => !u.isOpen(), 'connected once');
  assert.equal(u.devices().filter((d) => d.hostId === HOST).length, 1);
});
test('pasted pairing data gives only its token, and only for the chosen host', async (t) => {
  const u = await open(t, { hosts: [studio()] });
  await u.found({ host: LAN });
  u.paste(u.token(), JSON.stringify(pairing({ host_id: HOST2 })));
  assert.equal(u.token().props.value, '', 'another host');
  u.paste(u.token(), JSON.stringify(pairing()));
  assert.equal(u.token().props.value, TOKEN);
});
test('after six seconds without a find the text changes, and a later find still appears', async (t) => {
  const u = await desktop(t, { hosts: [studio()] });
  u.openAdd();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  u.pressPart(ENTRY);
  await started(u);
  t.mock.timers.tick(5900); u.f.run();
  assert.ok(u.says(SEARCHING));
  t.mock.timers.tick(200); u.f.run();
  assert.ok(u.says('未找到可用的主机') && !u.says(SEARCHING));
  assert.equal(u.scans[0].stopped, false, 'only the text changes');
  u.scans[0].see({ host: LAN });
  await settle(20); u.f.run();
  assert.ok(u.says('找到 1 台主机'));
  t.mock.timers.reset();
});
test('scanning again stops the running scan and starts empty', async (t) => {
  const u = await open(t, { hosts: [studio()] });
  await u.found({ host: LAN });
  u.press('重新扫描');
  await until(() => u.scans.length === 2, 'a second scan');
  await settle(); u.f.run();
  assert.deepEqual([u.scans[0].stopped, u.scans[1].stopped, u.says(NAME), u.says(SEARCHING)], [true, false, false, true]);
});
test('adding by hand goes back to the form and ends the scan; so does cancelling, and late finds reopen nothing', async (t) => {
  for (const [name, form] of [['手动添加…', true], ['取消', false]]) {
    await t.test(name, async (t) => {
      const u = await open(t, { hosts: [studio()] });
      u.press(name);
      await settle(); u.f.run();
      assert.deepEqual([u.isOpen(), u.addOpen(), u.scans[0].stopped], [false, form, true]);
      const asked = u.lab.calls.length;
      u.scans[0].see({ host: LAN });
      await settle(); u.f.run();
      assert.deepEqual([u.isOpen(), u.lab.asked('whoami').slice(asked).filter((a) => a.host === LAN).length], [false, 0]);
    });
  }
});
test('the service on this computer is recognised by its id and not offered', async (t) => {
  const u = await open(t, { hosts: [{ at: ['127.0.0.1', LAN2], hostId: HOST2, name: 'This computer' }, studio()] });
  await u.found({ host: LAN2 }, { host: LAN });
  await until(() => { u.f.run(); return u.says('找到 1 台主机'); }, 'one host');
  assert.ok(!u.says('This computer'));
  assert.deepEqual([...new Set(u.lab.asked('identify').map((a) => ipOf(ws(a.host))))], [], 'looking proves nothing yet');
});

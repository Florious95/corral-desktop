// The add device form: pasted pairing data, hand edits and registration, in the production App.
// Contract: shared:device/{entry-form,pair-data,open-policy}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './stage1-v2-wire-fixture.js';
import { HOST, TOKEN, LAN, LAN2, TS, NAME, ws, desktop, pairing } from './stage3-fixture.js';

async function form(t, options) {
  const u = await desktop(t, { hosts: [{ at: [LAN, LAN2, TS] }], ...options });
  u.openAdd();
  return Object.assign(u, {
    before: u.devices().map((d) => d.id),
    pasteIn: (data, id = 'add-url') => u.paste(u.input(id), typeof data === 'string' ? data : JSON.stringify(data)),
    added: () => u.devices().filter((d) => !u.before.includes(d.id)),
    record: async (test) => until(() => u.saved()?.find(test), 'saved'),
  });
}
const routesOf = (d) => [d.url, ...(d.routes ?? [])].sort();

test('data with a host id fills everything, offers no address choice and stores every private address as a route', async (t) => {
  const u = await form(t);
  assert.equal(u.pasteIn(pairing({ candidates: [ws(LAN), ws('127.0.0.1'), ws(LAN2), 'ws://studio.example/ws', ws(TS)] })), true);
  assert.deepEqual([u.value('add-name'), u.value('add-token'), u.input('add-cand')], [NAME, TOKEN, undefined]);
  assert.ok([LAN, LAN2, TS].map((ip) => ws(ip)).includes(u.value('add-url')));
  u.submit();
  assert.equal(u.addOpen(), false);
  assert.deepEqual(u.added().map((d) => [d.name, d.hostId, d.checked]), [[NAME, HOST, true]]);
  const record = await u.record((d) => d.hostId === HOST);
  assert.deepEqual(routesOf(record), [ws(LAN), ws(LAN2), ws(TS)].sort());
  await until(() => u.socketsAt(TS).length, 'Tailscale is dialled first');
  assert.equal(u.socketsAt(LAN, LAN2).length, 0);
});
test('data without a name leaves the typed one', async (t) => {
  const u = await form(t);
  u.set(u.input('add-name'), 'My host');
  u.pasteIn(pairing({ name: undefined }));
  assert.equal(u.value('add-name'), 'My host');
  u.pasteIn(pairing({ name: 'From data' }));
  assert.equal(u.value('add-name'), 'From data');
});
test('data with a host id but no usable address is not filled in', async (t) => {
  const u = await form(t);
  for (const url of ['', 'ws://studio.example/ws', ws('8.8.8.8')]) {
    assert.equal(u.pasteIn(pairing({ url, candidates: url ? [url] : [] })), false, url);
    assert.deepEqual([u.value('add-name'), u.value('add-url'), u.value('add-token')], ['', '', ''], url);
  }
});
test('data without a host id still offers its addresses and becomes a plain device', async (t) => {
  const u = await form(t);
  u.pasteIn(pairing({ host_id: undefined }));
  assert.deepEqual([u.value('add-name'), u.value('add-url')], [NAME, ws(LAN)]);
  u.set(u.input('add-cand'), ws(TS));
  u.submit();
  assert.deepEqual(u.added().map((d) => [d.name, d.url, d.hostId]), [[NAME, ws(TS), null]]);
  const record = await u.record((d) => d.url === ws(TS));
  assert.deepEqual([record.hostId, record.routes], [undefined, undefined]);
  await until(() => u.socketsAt(TS).length, 'dialled');
  assert.equal(u.lab.calls.length, 0, 'no proof without a host id');
});
test('an address changed by hand to one outside the data is a plain registration', async (t) => {
  const u = await form(t);
  u.pasteIn(pairing());
  u.set(u.input('add-url'), ws('10.1.1.1'));
  u.submit();
  assert.deepEqual(u.added().map((d) => [d.url, d.hostId]), [[ws('10.1.1.1'), null]]);
  assert.equal((await u.record((d) => d.url === ws('10.1.1.1'))).routes, undefined);
});
test('moving to another address of the same data keeps the host id and all routes', async (t) => {
  const u = await form(t);
  u.pasteIn(pairing());
  u.set(u.input('add-url'), ws(TS));
  u.submit();
  assert.equal(u.added()[0].hostId, HOST);
  assert.deepEqual(routesOf(await u.record((d) => d.hostId === HOST)), [ws(LAN), ws(TS)].sort());
});
test('pairing the same host again updates its device: same id, new name, token and routes, checked', async (t) => {
  const u = await form(t, { seed: [{ id: 'known', name: 'Old', url: ws(LAN2), token: 'old-token', hostId: HOST }] });
  assert.equal(u.device().checked, false);
  u.pasteIn(pairing());
  u.submit();
  assert.deepEqual([u.added(), u.device().id, u.device().name, u.device().checked], [[], 'known', NAME, true]);
  const record = await u.record((d) => d.hostId === HOST && d.token === TOKEN);
  assert.deepEqual([record.id, routesOf(record)], ['known', [ws(LAN), ws(TS)].sort()]);
  await until(() => u.socketsAt(TS).length, 'and connects with the new routes');
});
test('a loopback address updates the one local record and stores no host id', async (t) => {
  const u = await form(t);
  u.pasteIn(pairing({ url: ws('127.0.0.1'), candidates: [ws('127.0.0.1')] }));
  assert.equal(u.value('add-url'), ws('127.0.0.1'));
  u.submit();
  assert.deepEqual([u.added(), u.device()], [[], undefined]);
  assert.equal(u.f.manager().getDeviceToken('local'), TOKEN);
});
test('a form opened again has forgotten the last data', async (t) => {
  const u = await form(t);
  u.pasteIn(pairing());
  u.press('取消');
  u.openAdd();
  u.set(u.input('add-url'), ws(LAN));
  u.set(u.input('add-token'), TOKEN);
  u.submit();
  assert.deepEqual(u.added().map((d) => d.hostId), [null]);
});

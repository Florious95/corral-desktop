// Pairing by picture: drawing and saving the code, and importing one.
// Contract: win:diff/device/pairing-image, shared:device/{entry-qr-image,pair-qr-export,pair-window}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQrMatrix } from '../src/lib/qr.js';
import { all, text } from './css-cascade.js';
import { fixture } from './stage1-app-fixture.js';
import { override } from './stage1-v2-component-fixture.js';
import { until } from './stage1-v2-wire-fixture.js';
import { HOST, HOST2, TOKEN, LAN, TS, NAME, ws, desktop, ui, settle, pairing } from './stage3-fixture.js';

/* The raster */
const raster = async (...args) => (await import('../src/lib/qr.js')).qrRaster(...args);
/** The modules read back from the pixels; fails on any grey, clear or uneven pixel. */
function modulesOf({ width, height, data }, scale, margin) {
  assert.equal(width, height);
  assert.equal(data.length, width * height * 4);
  const size = (width - 2 * margin) / scale;
  assert.ok(Number.isInteger(size), 'whole modules');
  const cells = Array.from({ length: size }, () => Array(size).fill(null));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4);
      assert.ok((r === 0 || r === 255) && r === g && g === b && a === 255, `pixel ${x},${y} is ${[r, g, b, a]}`);
      const [row, col] = [y, x].map((v) => Math.floor((v - margin) / scale));
      if (row < 0 || col < 0 || row >= size || col >= size) assert.equal(r, 255, `the margin at ${x},${y} is white`);
      else { cells[row][col] ??= r === 0; assert.equal(cells[row][col], r === 0, `module ${row},${col} is one colour`); }
    }
  }
  return cells;
}
test('the picture is the code in black and white: 8 pixels a module and 32 of white around it', async () => {
  const line = JSON.stringify(pairing());
  assert.deepEqual(modulesOf(await raster(line), 8, 32), createQrMatrix(line).modules);
  assert.deepEqual(modulesOf(await raster('x', { scale: 10, margin: 40 }), 10, 40), createQrMatrix('x').modules);
});

/* Saving from the pairing dialog */
const SAVE = '保存二维码', PNG = [137, 80, 78, 71, 13, 10, 26, 10];
/** A canvas that keeps what was painted and encodes to bytes starting with the PNG signature. */
function canvases(t) {
  const painted = [];
  class Canvas {
    constructor(width = 0, height = 0) { this.width = width; this.height = height; }
    getContext() {
      return {
        createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
        putImageData: (image) => { painted.push({ width: image.width, height: image.height, data: Uint8ClampedArray.from(image.data) }); },
      };
    }
    blob() { return new Blob([Uint8Array.from(PNG), new Uint8Array(8)], { type: 'image/png' }); }
    toBlob(done, type = 'image/png') { assert.equal(type, 'image/png'); queueMicrotask(() => done(this.blob())); }
    async convertToBlob() { return this.blob(); }
  }
  t.after(override({ OffscreenCanvas: Canvas, ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height: height ?? data.length / 4 / width }); } } }));
  return { painted, create: (tag) => (tag === 'canvas' ? new Canvas() : null) };
}
async function openPairing(t, { save, prepare } = {}) {
  const canvas = canvases(t);
  const u = await desktop(t, { commands: { save_pairing_qr: save } });
  u.f.doc.createElement = canvas.create;
  prepare?.(u);
  u.f.side().onToggleDevices();
  await u.f.lookup(u.f.DevicesPopover).onPairMobile();
  u.f.run();
  assert.ok(u.dialog('配对移动端'), 'the pairing dialog is open');
  return Object.assign(u, { painted: canvas.painted, toast: () => u.f.lookup(u.f.Toast).message ?? null });
}
test('saving sends the drawn code as raw PNG bytes and says it is saved', async (t) => {
  const u = await openPairing(t, { save: () => true });
  const actions = all(u.dom(), (n) => (n.attrs.class ?? '').includes('pair-actions'))[0];
  const labels = all(actions, (n) => n.tag === 'button').map((n) => text(n).trim());
  assert.equal(Math.abs(labels.findIndex((l) => l.includes('复制')) - labels.indexOf(SAVE)), 1, 'next to copying');
  u.press(SAVE);
  await until(() => u.toast() === '二维码已保存', 'the save is confirmed');
  const [body, ...more] = u.invoked('save_pairing_qr');
  assert.equal(more.length, 0);
  assert.ok(body instanceof Uint8Array || body instanceof ArrayBuffer, 'bytes, not a JSON list');
  assert.deepEqual([...new Uint8Array(body).subarray(0, 8)], PNG);
  assert.ok(u.dialog('配对移动端'), 'the dialog stays');
});
test('the picture is exactly the raster of the line in the dialog', async (t) => {
  const u = await openPairing(t, { save: () => true });
  const line = JSON.stringify(u.f.manager().createPairingPayload());
  u.press(SAVE);
  await until(() => u.painted.length, 'painted');
  const want = await raster(line), got = u.painted.at(-1);
  assert.deepEqual([got.width, got.height], [want.width, want.height]);
  assert.ok(got.data.every((v, i) => v === want.data[i]), 'pixel for pixel');
});
test('while the panel is open the button rests; cancelling says nothing', async (t) => {
  let answer;
  const u = await openPairing(t, { save: () => new Promise((done) => { answer = done; }) });
  u.press(SAVE);
  await until(() => answer, 'the panel is open');
  u.f.run();
  const [button] = all(u.dom(), (n) => n.tag === 'button' && n.props.disabled);
  assert.ok(button, 'the save button is disabled');
  answer(false);
  await settle(); u.f.run();
  assert.equal(u.toast(), null);
  assert.ok(!u.button(SAVE).props.disabled);
});
test('a failed save says so, without the reason', async (t) => {
  const u = await openPairing(t, { save: () => { throw 'save_failed: 5'; } });
  u.press(SAVE);
  await until(() => u.toast() === '保存二维码失败', 'the failure is shown');
  assert.ok(!u.button(SAVE).props.disabled);
});
test('a typed token is stored after a successful save only; without a code there is nothing to save', async (t) => {
  const answers = [() => false, () => { throw 'save_failed'; }, () => true];
  const u = await openPairing(t, { save: () => answers.shift()(), prepare: ({ f }) => { for (const id of ['A', 'B']) f.manager().removeDevice(id); f.run(); } });
  const stored = () => u.f.manager().getDeviceToken('local');
  assert.ok(!u.button(SAVE) || u.button(SAVE).props.disabled, 'no code yet');
  u.set(u.input('pair-host'), LAN);
  u.set(u.input('pair-token'), 'typed-token');
  for (const expected of ['', '', 'typed-token']) {
    const left = answers.length;
    u.press(SAVE);
    await until(() => answers.length < left, 'saved, cancelled or failed');
    await settle(); u.f.run();
    assert.equal(stored(), expected);
  }
});
test('outside the desktop shell neither picture button exists', async (t) => {
  const u = ui(await fixture(t, { nodes: true, fetchImpl: async () => { throw new Error('offline'); } }));
  u.f.side().onToggleDevices();
  await u.f.lookup(u.f.DevicesPopover).onPairMobile(); u.f.run();
  assert.ok(u.dialog('配对移动端'));
  assert.equal(u.buttons(SAVE).length, 0);
  u.f.lookup((await import('../src/components/chrome/PairingDialog.jsx')).default).onCancel();
  u.openAdd();
  assert.equal(u.buttons('导入二维码图片').length, 0);
});

/* Importing into the add device form */
const IMPORT = '导入二维码图片…', INVALID = '无法导入，请选择有效的 Corral 配对二维码';
const PICTURE = Uint8Array.from([1, 2, 3, 250]);
async function openImport(t, decode, options = {}) {
  const u = await desktop(t, { hosts: [{ at: [LAN, TS] }], commands: { decode_pairing_qr: decode }, ...options });
  u.openAdd();
  assert.ok(u.button(IMPORT), 'the import button');
  const file = () => all(u.dom(), (n) => n.tag === 'input' && n.attrs.type === 'file')[0];
  assert.match(file().attrs.accept ?? '', /image/);
  assert.ok(!file().props.multiple, 'one picture');
  return Object.assign(u, {
    before: u.devices().length,
    pick(files = [new File([PICTURE], 'code.png', { type: 'image/png' })]) { const target = { files, value: 'code.png' }; const done = file().props.onChange({ target, currentTarget: target }); u.f.run(); return done; },
  });
}
test('a picture with one pairing code fills the form and registers the host', async (t) => {
  const u = await openImport(t, () => [JSON.stringify(pairing())]);
  u.pick();
  await until(() => !u.addOpen(), 'the form is done');
  assert.deepEqual([u.devices().length, u.device().name, u.device().checked], [u.before + 1, NAME, true]);
  const [body] = u.invoked('decode_pairing_qr');
  assert.ok(body instanceof Uint8Array || body instanceof ArrayBuffer, 'raw bytes, not a JSON list');
  assert.deepEqual([...new Uint8Array(body)], [...PICTURE]);
  await until(() => u.saved()?.some((d) => d.hostId === HOST), 'saved');
  const record = u.saved().find((d) => d.hostId === HOST);
  assert.deepEqual([[record.url, ...record.routes].sort(), record.token], [[ws(TS), ws(LAN)].sort(), TOKEN]);
});
test('no code, several codes or a code that is not a full pairing registers nothing and says so', async (t) => {
  const line = (over) => JSON.stringify(pairing(over));
  for (const [what, decode] of [
    ['none', () => []],
    ['two different', () => [line(), line({ host_id: HOST2 })]],
    ['other text', () => ['https://example.invalid/']],
    ['no host id', () => [line({ host_id: undefined })]],
    ['bad host id', () => [line({ host_id: 'short' })]],
    ['another version', () => [line({ v: 2 })]],
    ['no token', () => [line({ token: '' })]],
    ['no private address', () => [line({ url: 'ws://studio.example/ws', candidates: ['ws://studio.example/ws'] })]],
    ['too large', () => { throw 'image_too_large'; }],
    ['unreadable', () => { throw 'image_unreadable'; }],
  ]) {
    await t.test(what, async (t) => {
      const u = await openImport(t, decode);
      u.pick();
      await until(() => u.says(INVALID), 'the form explains it');
      assert.deepEqual([u.addOpen(), u.devices().length, u.f.sockets.length > 0 && u.socketsAt(LAN, TS).length], [true, u.before, 0]);
      assert.ok(!u.button(IMPORT).props.disabled, 'another picture can be tried');
    });
  }
});
test('choosing nothing does nothing', async (t) => {
  const u = await openImport(t, () => []);
  u.pick([]);
  await settle(); u.f.run();
  assert.deepEqual([u.invoked('decode_pairing_qr').length, u.says(INVALID)], [0, false]);
});
test('while the picture is read the button rests, and an answer after closing is dropped', async (t) => {
  let answer;
  const u = await openImport(t, () => new Promise((done) => { answer = done; }));
  u.pick();
  await until(() => answer, 'reading');
  u.f.run();
  assert.equal(all(u.dom(), (n) => n.tag === 'button' && (text(n).includes('二维码') || n.props.disabled)).some((n) => n.props.disabled), true);
  u.press('取消');
  assert.equal(u.addOpen(), false);
  answer([JSON.stringify(pairing())]);
  await settle(); u.f.run();
  assert.deepEqual([u.devices().length, u.addOpen()], [u.before, false]);
  u.openAdd();
  await settle(); u.f.run();
  assert.deepEqual([u.value('add-url'), u.says(INVALID), Boolean(u.button(IMPORT)?.props.disabled)], ['', false, false]);
});
test('a loopback code registers this computer as a local record, without a host id', async (t) => {
  const u = await openImport(t, () => [JSON.stringify(pairing({ url: ws('127.0.0.1'), candidates: [ws('127.0.0.1')] }))]);
  u.pick();
  await until(() => !u.addOpen(), 'the form is done');
  assert.deepEqual([u.devices().length, u.device()], [u.before, undefined], 'the one local record is updated');
  assert.deepEqual([u.f.manager().getDeviceToken('local'), u.devices().find((d) => d.id === 'local').name], [TOKEN, NAME]);
});

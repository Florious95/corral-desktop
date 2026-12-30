// The settings footer tells what really happened to a change; a failed save keeps the old value.
// Contract: win:diff/chrome/saving, shared:chrome/persist, win:diff/sidebar/tracking.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, leaf, tab, setup, evt, pick } from './stage1-app-fixture.js';
import { R, uid, rows, catalog, storage } from './stage1-v2-wire-fixture.js';
import { override } from './stage1-v2-component-fixture.js';
import { live, screen, inApp } from './live-tree.js';
import { choice } from './conversation-app-fixture.js';
import { MODES, all, byClass, accessibleName, computed, color, contrast, fill, hex, text, toElements } from './css-cascade.js';

const fault = (name, message = 'The operation is insecure at /secret/path terminal.fontSize') => Object.assign(new Error(message), { name });
const REASONS = [
  ['QuotaExceededError', '存储空间已满'], ['NS_ERROR_DOM_QUOTA_REACHED', '存储空间已满'],
  ['SecurityError', '没有写入权限'], ['NotAllowedError', '没有写入权限'], ['InvalidAccessError', '没有写入权限'],
  ['TypeError', '无法写入本机存储'],
];
const settingsModule = () => import('../src/core/settings.js');
/** Storage that fails on demand: `store.fail` is an error to throw, or 'drop' to lose the write. */
function store() {
  const real = storage(), s = { ...real, fail: null, only: null };
  s.setItem = (key, value) => {
    if (s.fail && (!s.only || s.only === key)) { if (s.fail === 'drop') return; throw s.fail; }
    real.setItem(key, value);
  };
  return s;
}

test('every storage error maps to one of three plain reasons', async () => {
  const { saveFailureReason } = await settingsModule();
  assert.equal(typeof saveFailureReason, 'function');
  for (const [name, reason] of REASONS) assert.equal(saveFailureReason(fault(name)), reason, name);
  for (const odd of [null, undefined, 'QuotaExceededError', 5, {}, new Error('QuotaExceededError')]) assert.equal(saveFailureReason(odd), '无法写入本机存储');
});
test('saving returns what was stored and throws when the value did not stick', async (t) => {
  const { saveSetting } = await settingsModule();
  const s = store();
  const restore = override({ localStorage: s });
  t.after(restore);
  assert.deepEqual([saveSetting('terminal.fontSize', 99), saveSetting('themeMode', 'dark'), saveSetting('directoryTracking', true)], [24, 'dark', true]);
  assert.equal(s.getItem('terminal.fontSize'), '24');
  s.fail = 'drop';
  assert.throws(() => saveSetting('terminal.fontSize', 15), undefined, 'the value read back is not the one written');
  s.fail = fault('QuotaExceededError');
  assert.throws(() => saveSetting('themeMode', 'light'), { name: 'QuotaExceededError' });
});
test('saving without local storage is a failure, not a silent success', async (t) => {
  const { saveSetting, saveFailureReason } = await settingsModule();
  t.after(override({ localStorage: undefined }));
  for (const [key, value] of [['terminal.fontSize', 15], ['terminal.fontFamily', 'Menlo'], ['themeMode', 'dark'], ['directoryTracking', true], ['agentOpenMode', 'gui']]) {
    let error = null;
    try { saveSetting(key, value); } catch (e) { error = e; }
    assert.ok(error, key);
    assert.equal(saveFailureReason(error), '无法写入本机存储', key);
  }
});

async function dialog(t, initial = { 'terminal.fontSize': 13, 'terminal.fontFamily': 'Consolas', themeMode: 'light', directoryTracking: false }) {
  const s = store();
  const f = await fixture(t, { data: s });
  for (const [k, v] of Object.entries(initial)) s.setItem(k, String(v));
  const { default: SettingsDialog } = await import('../src/components/chrome/SettingsDialog.jsx');
  const calls = { updated: [], failed: [] };
  let props = {
    open: true, settings: initial, onClose() {},
    onSaveFailed: (reason) => calls.failed.push(reason),
    onUpdateSettings: (k, v) => { calls.updated.push([k, v]); props = { ...props, settings: { ...props.settings, [k]: v } }; },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tree = live(SettingsDialog, props);
  f.cleanup.push(() => tree.unmount());
  const dom = (theme = 'light') => inApp(toElements(tree.run(props)), theme);
  const button = (name) => all(dom(), (n) => n.tag === 'button' && accessibleName(n) === name)[0];
  const footer = () => byClass(dom(), 'settings-footer')[0];
  return {
    store: s, calls, dom, footer, button,
    click: (name) => { button(name).props.onClick(evt(0, 0)); dom(); },
    set: (next) => { props = { ...props, ...next }; },
    wait: (ms) => { t.mock.timers.tick(ms); dom(); },
    note: () => all(footer(), (n) => n.attrs.role === 'status').map((n) => text(n).replace(/\s+/g, ' ').trim()).join('|'),
    icon: () => all(footer(), (n) => n.tag === 'path' || n.tag === 'polyline' || n.tag === 'line' || n.tag === 'circle').map((n) => JSON.stringify([n.tag, n.attrs.d, n.attrs.points])).join(),
    size: () => all(dom(), (n) => n.tag === 'input' && ['终端字号滑块', 'Terminal Font Size'].includes(n.attrs['aria-label'])).map((n) => String(n.attrs.value)),
    preview: () => byClass(dom(), 'settings-preview-sample')[0].attrs.style,
  };
}
const squash = (s) => s.replace(/[\s·:：,，。]/g, '');

test('before any change the footer promises to save, without a tick', async (t) => {
  const d = await dialog(t);
  assert.equal(d.note(), '修改即时保存');
  assert.equal(d.icon(), '');
});
test('a saved change shows 已保存 with a tick for two seconds, counted from the last success', async (t) => {
  const d = await dialog(t);
  d.click('增大字号');
  assert.equal(d.note(), '已保存');
  assert.notEqual(d.icon(), '');
  d.wait(1500);
  d.click('增大字号');
  d.wait(1500);
  assert.equal(d.note(), '已保存', 'the second success restarted the clock');
  d.wait(600);
  assert.equal(d.note(), '修改即时保存');
  assert.equal(d.icon(), '');
  assert.deepEqual(d.calls, { updated: [['terminal.fontSize', 14], ['terminal.fontSize', 15]], failed: [] });
});
for (const [name, reason] of REASONS.filter((_, i) => i % 2 === 0 || i === 5)) {
  test(`a size change that fails with ${name} keeps the old size, says why and stays until the next result`, async (t) => {
    const d = await dialog(t);
    d.click('增大字号');
    d.click('减小字号');
    const tick = d.icon();
    d.calls.updated.length = 0;
    d.store.fail = fault(name);
    assert.doesNotThrow(() => d.click('增大字号'));
    const check = () => {
      assert.equal(squash(d.note()), `未能保存${reason}`);
      assert.notEqual(d.icon(), '', 'a warning icon');
      assert.notEqual(d.icon(), tick, 'not the tick');
      assert.deepEqual(d.size(), ['13', '13']);
      assert.equal(parseFloat(d.preview()['font-size']), 13);
      assert.deepEqual(d.calls, { updated: [], failed: [reason] });
      assert.doesNotMatch(text(d.dom()), /insecure|secret|terminal\.font|Error/);
    };
    check();
    d.wait(3000);
    check();
    d.store.fail = null;
    d.click('增大字号');
    assert.equal(d.note(), '已保存');
    assert.deepEqual(d.calls, { updated: [['terminal.fontSize', 14]], failed: [reason] });
  });
}
test('a value that does not read back counts as a failure', async (t) => {
  const d = await dialog(t);
  d.store.fail = 'drop';
  d.click('增大字号');
  assert.equal(squash(d.note()), '未能保存无法写入本机存储');
  assert.deepEqual(d.size(), ['13', '13']);
  assert.deepEqual(d.calls.updated, []);
});
test('theme, font and tracking controls go back to the saved value when saving fails', async (t) => {
  const d = await dialog(t);
  d.store.fail = fault('QuotaExceededError');
  const state = () => ({
    theme: all(d.dom(), (n) => n.attrs.role === 'radio' && n.attrs['aria-checked'] === 'true').map(text),
    font: all(d.dom(), (n) => n.attrs['aria-pressed'] === 'true').map((n) => text(n).trim()),
    stack: all(d.dom(), (n) => n.attrs['aria-label'] === 'Terminal Font Family').map((n) => n.attrs.value),
    tracking: all(d.dom(), (n) => n.attrs.role === 'switch').map((n) => n.attrs['aria-checked']),
    preview: d.preview(),
  });
  const before = state();
  const tries = [
    () => all(d.dom(), (n) => n.attrs.role === 'radio')[1],
    () => all(d.dom(), (n) => n.attrs['aria-pressed'] === 'false')[0],
    () => all(d.dom(), (n) => n.attrs.role === 'switch')[0],
    () => { const c = choice(d.dom(), '新建 Agent 的打开方式'); assert.ok(c, 'the open mode choice is on screen'); return c.node('图形界面'); },
  ];
  for (const find of tries) {
    find().props.onClick(evt(0, 0));
    assert.deepEqual(state(), before);
  }
  assert.deepEqual(d.calls, { updated: [], failed: ['存储空间已满', '存储空间已满', '存储空间已满', '存储空间已满'] });
});
test('closing the settings forgets the last result', async (t) => {
  const d = await dialog(t);
  d.store.fail = fault('SecurityError');
  d.click('增大字号');
  assert.equal(squash(d.note()), '未能保存没有写入权限');
  d.set({ open: false });
  assert.equal(all(d.dom(), (n) => n.attrs.role === 'dialog').length, 0);
  d.set({ open: true });
  assert.equal(d.note(), '修改即时保存');
});
test('a size clamped to the limit is a success', async (t) => {
  const d = await dialog(t);
  const field = () => all(d.dom(), (n) => n.attrs['aria-label'] === 'Terminal Font Size')[0];
  field().props.onChange({ target: { value: '99' } });
  field().props.onBlur({});
  assert.equal(d.note(), '已保存');
  assert.deepEqual(d.size(), ['24', '24']);
});
test('the failure stands out, its reason is secondary text, and both stay whole on one line', async (t) => {
  const d = await dialog(t);
  d.store.fail = fault('QuotaExceededError');
  d.click('增大字号');
  for (const env of MODES) {
    const status = all(d.dom(env.theme), (n) => n.attrs.role === 'status')[0];
    const own = (word) => all(status, (n) => n.children.some((x) => typeof x === 'string' && x.includes(word)))[0];
    const [label, reason] = [own('未能保存'), own('存储空间已满')];
    const ink = (n) => color(computed(n, env).get('color'));
    assert.equal(hex(ink(reason)), { light: '#55524B', dark: '#B7C0CD' }[env.mode], env.mode);
    assert.notEqual(hex(ink(label)), hex(ink(reason)), 'the label has the warning colour');
    for (const n of [label, reason]) {
      assert.ok(contrast(ink(n), fill(n, env)) >= 4.5, `${env.mode} ${hex(ink(n))}`);
      assert.equal(computed(n, env).get('white-space'), 'nowrap');
      assert.notEqual(computed(n, env).get('text-overflow'), 'ellipsis');
    }
  }
});
test('the tracking switch is described by what it really does', async (t) => {
  const d = await dialog(t);
  const node = all(d.dom(), (n) => n.attrs.role === 'switch')[0];
  const described = all(d.dom(), (n) => n.attrs.id === node.attrs['aria-describedby'])[0];
  assert.equal(text(described), '侧栏始终跟随当前会话；打开后，还采用终端报告的当前目录。');
});

/* ——— the App: the notice at the bottom of the window ——— */

async function app(t) {
  const s = store();
  const f = await fixture(t, { platform: 'windows', nodes: true, data: s, layout: setup([tab('one', leaf(uid('A')))]) });
  f.auth('A', [catalog(rows([R]))]);
  await f.catalogVisible(uid('A'));
  const dom = screen(f);
  const click = (name) => {
    const node = all(dom(), (n) => n.tag === 'button' && accessibleName(n) === name)[0];
    assert.ok(node, name);
    node.props.onClick({ ...evt(0, 0), currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } });
  };
  return { f, store: s, dom, click, toast: () => f.lookup(f.Toast).message };
}
test('a failed settings change also tells the reason at the bottom of the window and changes nothing', async (t) => {
  const { f, store: s, click, toast } = await app(t);
  f.side().onOpenSettings();
  s.fail = fault('QuotaExceededError');
  click('增大字号');
  assert.equal(toast(), '偏好设置保存失败：存储空间已满');
  assert.notEqual(f.terminal(uid('A')).fontSize, 14);
});
test('collapsing the sidebar still works when it cannot be saved, and says so', async (t) => {
  const { store: s, click, dom, toast } = await app(t);
  s.fail = fault('SecurityError');
  click('折叠侧栏');
  assert.equal(byClass(dom(), 'app-root')[0].attrs.class.includes('is-collapsed'), true);
  assert.equal(toast(), '偏好设置保存失败：没有写入权限');
});
for (const [label, key, prop, want] of [['双列', 'corral.sidebarLayout', 'twoColumn', true], ['自下往上', 'corral.sidebarOrder', 'sidebarOrder', 'bottomUp']]) {
  test(`choosing ${label} stays in effect when it cannot be saved, and says so`, async (t) => {
    const { f, store: s, click, toast } = await app(t);
    s.fail = fault('TypeError');
    s.only = key;
    click('视图选项');
    pick(f.lookup(f.ContextMenu).items, label).onClick();
    assert.equal(f.side()[prop], want);
    assert.equal(toast(), '偏好设置保存失败：无法写入本机存储');
  });
}
test('starting with storage that rejects writes raises no notice by itself', async (t) => {
  const s = store();
  s.fail = fault('SecurityError');
  s.only = 'corral.collapsed';
  const f = await fixture(t, { platform: 'windows', nodes: true, data: s });
  f.app?.run?.();
  assert.ok(!f.lookup(f.Toast).message);
});

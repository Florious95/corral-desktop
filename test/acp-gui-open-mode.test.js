// How a new Agent opens: one setting that only preselects. Contract: shared:chrome/startmode, win:diff/conversation/gui.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUI, WINDOWED } from './conversation-fixture.js';
import { chat, all, agentForm, choice, text } from './conversation-app-fixture.js';
import { live, inApp } from './live-tree.js';
import { toElements } from './css-cascade.js';
import { fixture } from './stage1-app-fixture.js';
import { override } from './stage1-v2-component-fixture.js';
import { storage } from './stage1-v2-wire-fixture.js';
import { DEFAULT_SETTINGS, loadSettings, saveSetting } from '../src/core/settings.js';

const GROUP = '新建 Agent 的打开方式', NOT_HERE = '这台设备暂不支持用图形界面打开它';
const launcher = (provider, display_name, more = {}) => ({ provider, display_name, naming: 'cli', supports_bypass: true, ...more });
const LAUNCHERS = [launcher('codex', 'Codex', { supports_gui: true }), launcher('claude_code', 'Claude Code', { supports_gui: true }), launcher('pi', 'Pi'), launcher('terminal', '终端', { naming: 'tmux', supports_bypass: false })];

test('a new install opens Agents in the terminal; only gui is another value, and it stays saved', (t) => {
  const s = storage();
  t.after(override({ localStorage: s }));
  assert.equal(DEFAULT_SETTINGS.agentOpenMode, 'terminal');
  assert.equal(loadSettings().agentOpenMode, 'terminal');
  assert.equal(saveSetting('agentOpenMode', 'gui'), 'gui');
  assert.deepEqual([s.getItem('agentOpenMode'), loadSettings().agentOpenMode], ['gui', 'gui']);
  for (const odd of ['GUI', 'rpc', '', 'true']) { s.setItem('agentOpenMode', odd); assert.equal(loadSettings().agentOpenMode, 'terminal', odd); }
});

/* ——— the form ——— */
const apps = new WeakMap(); // one App a test: its page is taken down once
async function dialog(t, props = {}) {
  if (!apps.has(t)) apps.set(t, fixture(t));
  const f = await apps.get(t);
  const created = [];
  let now = { open: true, spaceName: 'x', launchers: LAUNCHERS, defaultOpenMode: 'gui', guiSupported: (p) => LAUNCHERS.some((l) => l.provider === p && l.supports_gui), onCreate: (v) => created.push(v), onCancel() {}, ...props };
  const tree = live(f.NewAgentDialog, now);
  f.cleanup.push(() => tree.unmount());
  const dom = () => inApp(toElements(tree.run(now)));
  return Object.assign(agentForm(dom), { dom, created, set(next) { now = { ...now, ...next }; dom(); } });
}
test('the setting preselects below the bypass switch, and the terminal is asked for as before', async (t) => {
  for (const [defaultOpenMode, picked] of [['gui', '图形界面'], ['terminal', '终端'], [undefined, '终端']]) {
    const d = await dialog(t, { defaultOpenMode }), mode = d.modes();
    assert.deepEqual([mode.labels, mode.picked], [['终端', '图形界面'], [picked]]);
    const order = all(d.dom(), () => true);
    assert.ok(order.findIndex((n) => n.attrs.role === 'switch') < order.findIndex((n) => n.attrs.role === 'radiogroup'));
    d.write('new-agent-name', '任务'); d.submit();
    assert.deepEqual(d.created, [{ name: '任务', provider: 'codex', bypass: false, ...(picked === '终端' ? {} : { openMode: 'gui' }) }]);
  }
});
test('where the GUI is not supported it cannot be chosen, and the form says so; a plain terminal has no such line', async (t) => {
  const d = await dialog(t);
  assert.equal(d.says(NOT_HERE), false);
  d.modes();
  d.pick('Pi');
  assert.deepEqual([d.modes().picked, d.modes().off('图形界面'), d.says(NOT_HERE)], [['终端'], true, true]);
  d.write('new-agent-name', '任务'); d.submit();
  assert.deepEqual(d.created, [{ name: '任务', provider: 'pi', bypass: false }]);
  d.pick('终端');
  assert.deepEqual([d.mode(), d.says(NOT_HERE)], [null, false]);
  d.pick('Codex');
  assert.deepEqual(d.modes().picked, ['图形界面'], 'the choice of before is back');
});
test('what the user chose in this form stays while launchers change, and is gone in the next form', async (t) => {
  const d = await dialog(t);
  d.modes().press('终端');
  d.pick('Claude Code');
  assert.deepEqual(d.modes().picked, ['终端']);
  d.pick('Pi'); d.pick('Codex');
  assert.deepEqual(d.modes().picked, ['终端']);
  d.set({ open: false }); d.set({ open: true });
  assert.deepEqual(d.modes().picked, ['图形界面']);
  d.set({ loading: true });
  assert.ok(d.modes().off('终端') && d.modes().off('图形界面'), 'not while a request waits');
});

/* ——— in the App ——— */
const start = (t, options) => chat(t, { caps: GUI, provider: 'codex', launchers: LAUNCHERS, ...options });
const stored = (value) => { const s = storage(); if (value) s.setItem('agentOpenMode', value); return s; };
const openForm = (u) => { u.f.side().onNewAgent(u.f.side().spaces[0].key); u.dom(); return agentForm(u.dom); };
const setting = (u) => { const c = choice(u.dom(), GROUP); assert.ok(c, 'the settings offer how to open new Agents'); return c; };

test('the settings have the choice as their last group; it is saved at once and preselects the next form', async (t) => {
  const s = stored(), u = await start(t, { data: s });
  u.f.side().onOpenSettings(); u.dom();
  assert.deepEqual([setting(u).labels, setting(u).picked], [['终端', '图形界面'], ['终端']]);
  assert.ok(u.says('只影响之后新建的 Agent，已有会话不变。'));
  const words = text(u.dialog('设置'));
  assert.ok(words.indexOf('工作区行为') >= 0 && words.indexOf('工作区行为') < words.indexOf(GROUP));
  const frames = u.wire.sent.length;
  setting(u).press('图形界面'); await u.settle();
  assert.deepEqual([setting(u).picked, s.getItem('agentOpenMode'), u.says('已保存')], [['图形界面'], 'gui', true]);
  assert.equal(u.wire.sent.length, frames, 'no session hears of it');
  u.press('完成'); u.dom();
  assert.equal(u.composer(), undefined, 'the session on screen stays a terminal');
  assert.deepEqual(openForm(u).modes().picked, ['图形界面']);
});
test('a choice in the form is for once and leaves the setting alone', async (t) => {
  const s = stored('gui'), u = await start(t, { data: s });
  const form = openForm(u);
  form.modes().press('终端'); u.dom();
  form.write('new-agent-name', '任务'); form.submit(); await u.settle();
  assert.equal(u.wire.of('create_agent').length, 1);
  assert.equal(s.getItem('agentOpenMode'), 'gui');
  await u.receive('create_agent_result', { req_id: u.wire.of('create_agent')[0].req_id, ok: false, reason: 'launch_failed' });
  form.cancel(); u.dom();
  assert.deepEqual(openForm(u).modes().picked, ['图形界面']);
});
test('a host that did not agree to it offers no GUI, whatever its launchers say', async (t) => {
  const u = await start(t, { caps: WINDOWED, data: stored('gui') });
  const form = openForm(u);
  assert.deepEqual([form.modes().picked, form.modes().off('图形界面'), form.says(NOT_HERE)], [['终端'], true, true]);
});
test('sessions that exist open as terminals whatever the setting says', async (t) => {
  const u = await start(t, { data: stored('gui') });
  assert.equal(choice((u.f.side().onOpenSettings(), u.dom()), GROUP)?.picked[0], '图形界面', 'the setting is read');
  u.press('完成'); u.dom();
  assert.deepEqual([u.composer(), u.sent('switch_mode')], [undefined, []]);
  assert.ok(u.paneMenu().includes('切换为 GUI 模式'));
});

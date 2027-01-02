// A new Agent that opens as a conversation. Contract: shared:conversation/created, win:diff/conversation/gui. Scripted host: REPLAY_ONLY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUI, WINDOWED } from './conversation-fixture.js';
import { chat, agentForm, byClass, text, R, A } from './conversation-app-fixture.js';
import { CWD, rows, storage, uid } from './stage1-v2-wire-fixture.js';
import * as w from '../src/lib/workspaceLayout.js';

const NEW = '/tmp/tmux-1000/s1v2\x1f%7', N = uid('A', NEW);
const launcher = (provider, display_name, more = {}) => ({ provider, display_name, naming: 'cli', supports_bypass: true, supports_args: true, supports_gui: true, ...more });
const LAUNCHERS = [launcher('codex', 'Codex'), launcher('pi', 'Pi', { supports_gui: false })];
/** The App with the form filled in, for one new Agent in the GUI unless told otherwise. */
async function start(t, { gui = true, ...options } = {}) {
  const u = await chat(t, { caps: GUI, provider: 'codex', launchers: LAUNCHERS, ...options });
  let seq = 1;
  const form = agentForm(u.dom);
  u.f.side().onNewAgent(u.f.side().spaces[0].key); u.dom();
  form.write('new-agent-name', '新任务');
  if (gui) { form.modes().press('图形界面'); u.dom(); }
  const requests = () => u.wire.of('conversation_create');
  return Object.assign(u, {
    form, requests,
    async submit() { form.submit(); await u.settle(); },
    result: (over = {}) => u.receive('conversation_created', { req_id: requests().at(-1).req_id, ok: true, ref: NEW, name: '新任务', ...over }),
    async listed(ref = NEW) {
      await u.receive('list_delta', { seq: ++seq, added_sessions: rows([ref], CWD).map((s) => ({ ...s, name: '新任务', provider: 'codex', state: 'idle', activity: 'idle', conversation: true, conversation_mode: 'rpc' })), removed_refs: [], changed_sessions: [], changed_workspaces: [], removed_workspaces: [] });
      await u.f.catalogVisible(uid('A', ref)); await u.settle();
    },
    opened: () => u.f.dataOf().tabs.flatMap((x) => w.getLeaves(x.root)),
  });
}

test('the request for a conversation has exactly its fields, and optional ones only when they say something', async (t) => {
  const u = await start(t);
  await u.submit();
  const [first] = u.requests();
  assert.ok(first, 'one request for a conversation is written');
  assert.ok(Number.isSafeInteger(first.req_id) && first.req_id > 0);
  assert.deepEqual(first, { req_id: first.req_id, workspace: CWD, anchor_ref: R, provider: 'codex', name: '新任务' });
  assert.deepEqual(u.wire.of('create_agent'), []);
  assert.ok(u.form.busy(), 'no second one while it waits');
  const v = await start(t);
  v.form.bypass().props.onClick(); v.form.write('new-agent-args', '  --agent core ');
  await v.submit();
  assert.deepEqual(v.requests().map(({ req_id, ...p }) => p), [{ workspace: CWD, anchor_ref: R, provider: 'codex', name: '新任务', bypass: true, extra_args: '--agent core' }]);
});
test('a new Agent for the terminal is asked for as before, field by field', async (t) => {
  for (const caps of [GUI, WINDOWED]) {
    const u = await start(t, { caps, gui: false });
    await u.submit();
    assert.deepEqual(u.wire.of('create_agent').map(({ req_id, ...p }) => p), [{ workspace: CWD, anchor_ref: R, provider: 'codex', name: '新任务', bypass: false }]);
    assert.deepEqual(u.requests(), []);
  }
});
for (const first of ['the result', 'the listing']) {
  test(`${first} comes first: the session opens once, as a conversation, without a switch`, async (t) => {
    const u = await start(t);
    await u.submit();
    assert.equal(u.requests().length, 1, 'one request for a conversation is written');
    const steps = [() => u.result(), () => u.listed()];
    if (first === 'the listing') steps.reverse();
    await steps[0]();
    assert.ok(!u.opened().includes(N), 'one of the two opens nothing');
    await steps[1]();
    assert.equal(u.opened().filter((x) => x === N).length, 1);
    assert.equal(u.form.open(), false);
    const asked = u.wire.of('conversation_subscribe').filter((p) => p.ref === NEW);
    assert.equal(asked.length, 1, 'the conversation is asked for');
    await u.windowReady({ ref: NEW, session_id: 'session-new' });
    assert.ok(u.composer(), 'the conversation is on screen');
    assert.deepEqual(u.sent('switch_mode'), []);
    assert.ok(u.opened().includes(A), 'the session of before stays');
  });
}
test('only the exact accepted create opens immediately, in either arrival order', async (t) => {
  for (const ackFirst of [true, false]) {
    const u = await start(t);
    const publish = t.mock.method(u.f.manager(), 'onModelChange');
    const ack = () => u.wire.receive('conversation_created', { req_id: u.requests()[0].req_id, ok: true, ref: NEW, name: '新任务' });
    const list = () => u.wire.delta({ seq: 3, add: rows([NEW]).map((s) => ({ ...s, provider: 'codex', conversation: true, conversation_mode: 'rpc' })) });
    const [first, second] = ackFirst ? [ack, list] : [list, ack];
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      u.form.submit(); u.dom();
      u.wire.delta({ seq: 2, add: rows(['other']) });
      first(); u.dom();
      assert.equal(publish.mock.callCount(), 0, 'unrelated updates still coalesce');
      second(); u.dom();
      assert.ok(u.opened().includes(N), 'before the 100 ms timer can fire');
      t.mock.timers.tick(100);
      assert.equal(publish.mock.callCount(), 1, 'no trailing duplicate');
    } finally { t.mock.timers.reset(); }
  }
});
test('a session nobody here asked for opens as a terminal', async (t) => {
  const u = await start(t);
  await u.submit();
  assert.equal(u.requests().length, 1, 'one request for a conversation is written');
  const OTHER = '/tmp/tmux-1000/s1v2\x1f%8';
  await u.listed(OTHER);
  assert.ok(!u.opened().includes(uid('A', OTHER)));
  await u.result({ ok: false, ref: undefined, reason: 'launch_failed' });
  u.form.cancel(); u.dom();
  u.f.side().onOpenAgent(uid('A', OTHER)); await u.settle();
  assert.equal(u.composer(), undefined);
  assert.deepEqual(u.sent('switch_mode'), []);
});
test('a failure says why, keeps the form and is never turned into a terminal', async (t) => {
  for (const [reason, words] of [
    ['provider_unavailable', '这台设备现在不能用图形界面打开它，可以改选终端'], ['launch_failed', '没能以图形界面启动，可以改选终端再试'], ['unsupported_bypass', '该 Agent 不支持 Bypass'],
    ['invalid_args', '补充参数有误，请检查引号是否成对'], ['target_not_found', '创建位置已失效，请刷新目录'], ['invalid_field', '名称或目标参数无效'], ['主机自己的说明', '主机自己的说明'],
  ]) {
    const u = await start(t);
    u.form.write('new-agent-args', '--agent core');
    await u.submit();
    assert.equal(u.requests().length, 1, 'one request for a conversation is written');
    await u.result({ ok: false, ref: undefined, reason });
    assert.equal(u.toast(), words);
    const [toast] = byClass(u.dom(), 'toast-pos');
    assert.equal(text(toast), words, 'the failure is rendered alongside the open form');
    assert.deepEqual([u.form.open(), u.form.value('new-agent-name'), u.form.value('new-agent-args'), u.form.modes().picked, u.form.busy()], [true, '新任务', '--agent core', ['图形界面'], false], reason);
    assert.deepEqual([u.wire.of('create_agent'), u.wire.closeCount], [[], 0], `${reason}: connected, and nothing else is tried`);
    await u.submit();
    assert.equal(new Set(u.requests().map((p) => p.req_id)).size, 2, 'the user may try again');
  }
});
test('an answer to another request changes nothing', async (t) => {
  const u = await start(t);
  await u.submit();
  assert.equal(u.requests().length, 1, 'one request for a conversation is written');
  await u.result({ req_id: u.requests()[0].req_id + 1000 }); await u.listed();
  assert.deepEqual([u.form.open(), u.form.busy(), u.opened().includes(N)], [true, true, false]);
});
test('after 45 s without an answer the wait ends, and a session that comes later is not opened by it', async (t) => {
  const u = await start(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  u.form.submit(); u.dom();
  assert.equal(u.requests().length, 1, 'one request for a conversation is written');
  t.mock.timers.tick(44_000); u.dom();
  assert.ok(u.form.busy(), 'it still waits');
  t.mock.timers.tick(1_500); u.dom();
  assert.equal(u.toast(), '创建请求超时，等待会话列表确认');
  assert.deepEqual([u.form.open(), u.form.busy()], [true, false]);
  t.mock.timers.reset();
  await u.result(); await u.listed();
  assert.ok(!u.opened().includes(N));
  assert.equal(u.requests().length, 1);
});
test('a lost connection ends the wait as unknown and nothing is sent again', async (t) => {
  const u = await start(t);
  await u.submit();
  assert.equal(u.requests().length, 1, 'one request for a conversation is written');
  u.wire.drop(); await u.settle();
  assert.equal(u.toast(), '连接已断开，创建状态待核');
  assert.deepEqual([u.wire.of('conversation_create').length, u.wire.of('create_agent').length], [1, 0]);
});

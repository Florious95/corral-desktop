// Whether the GUI is the same command line: the host judges, this client only tells. Contract: shared:conversation/{verdict,mode}, win:diff/conversation/gui.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUI, WINDOWED, load, rig } from './conversation-fixture.js';
import { chat, all, accessibleName, text } from './conversation-app-fixture.js';

const { parityLabel, refusalText } = await load('../src/core/conversation/verdict.js');
const SAME = { state: 'same', proof: 'environment', launcher: 'codex', version: '1.2.3' };
const REASONS = {
  switch_in_progress: '切换正在进行', identity_changed: 'Agent 进程已变化', session_not_persisted: '会话还没有保存', flag_not_carried: '有启动参数带不过去', adapter_disabled: '这种 Agent 还不能用图形界面',
  directory_untrusted: '这个目录还没有在终端里确认信任', environment_changed: '网络或环境设置不同', environment_unreadable: '读不到环境，无法确认一致', executable_changed: '程序文件不同',
  entry_unresolved: '在你的 shell 里找不到这个命令', cwd_changed: '工作目录不同', session_changed: '会话不同', session_unknown: '无法确认当前会话',
};
const bare = (s) => String(s).replace(/^未切换：/, '');

test('a verdict of the host is put in words; missing parts leave no gap', () => {
  const said = (over) => parityLabel({ ...SAME, ...over });
  assert.deepEqual(said(), { text: '与终端一致', detail: '由 codex 1.2.3 启动 · 环境一致' });
  assert.equal(said({ proof: 'launch' })?.detail, '由 codex 1.2.3 启动 · 启动方式一致');
  assert.equal(said({ version: undefined })?.detail, '由 codex 启动 · 环境一致');
  assert.equal(said({ launcher: undefined, version: undefined })?.detail, '环境一致');
  assert.equal(said({ proof: undefined })?.detail, '由 codex 1.2.3 启动');
  for (const none of [undefined, null, {}, { ...SAME, state: 'perhaps' }, { ...SAME, state: 'refused' }]) assert.equal(parityLabel(none), null, JSON.stringify(none));
});
test('every reason for a refusal has its sentence; others use the words of the host, cut at 240', () => {
  for (const [reason_code, words] of Object.entries(REASONS)) assert.ok(refusalText({ reason_code }, 'HTTP_PROXY differs').includes(words) && !refusalText({ reason_code }, 'HTTP_PROXY differs').includes('PROXY'), reason_code);
  for (const data of [{ reason_code: 'a_reason_of_the_future' }, {}, undefined]) assert.ok(refusalText(data, '主机的说明').includes('主机的说明'), JSON.stringify(data));
  const long = bare(refusalText({}, '长'.repeat(500)));
  assert.ok(long.startsWith('长'.repeat(200)) && Array.from(long).length <= 240, String(long.length));
});

/* ——— the switch ——— */
const switches = (r) => r.commands('switch_mode').map((p) => p.command);
const TO_GUI = { type: 'switch_mode', mode: 'rpc', force: false };
/** A terminal whose user asked for the GUI. */
async function asking(t) {
  const r = await rig(t, { caps: GUI }).boot();
  await r.ready('tui');
  await r.do((c) => c.requestMode('gui'));
  assert.deepEqual(switches(r), [TO_GUI]);
  return r;
}
const refuse = (r, data, error = '主机的说明') => r.respond(r.commands('switch_mode').at(-1), { success: false, data: { mode: 'tui', ...data }, error });
const consent = (r) => { const { newConversationConsent } = r.state(); assert.equal(typeof newConversationConsent, 'boolean', 'the state says whether it asks about another conversation'); return newConversationConsent; };

test('what the host found is kept with the conversation, and nothing is assumed without it', async (t) => {
  for (const [over, parity, separate] of [[{ parity: SAME }, true, false], [{ parity: SAME, separate_store: true }, true, true], [{}, false, false]]) {
    const r = await rig(t, { caps: GUI }).boot();
    await r.ready();
    await r.do((c) => c.requestMode('gui'));
    await r.windowReady(over);
    const s = r.state();
    assert.deepEqual([Boolean(s.parity), s.separateStore], [parity, separate], JSON.stringify(over));
  }
});
test('a refused switch keeps the terminal, says why and is not tried another way', async (t) => {
  for (const [reason_code, words] of [['environment_changed', REASONS.environment_changed], ['adapter_disabled', REASONS.adapter_disabled], [undefined, '主机的说明']]) {
    const r = await asking(t);
    await refuse(r, { reason_code });
    assert.ok(String(r.state().notice).startsWith(`未切换：${words}`), String(r.state().notice));
    await r.advance(120_000);
    assert.deepEqual([r.state().mode, r.state().pendingMode, switches(r).length], ['terminal', null, 1]);
  }
});
test('session_unknown refused before touching the process: no new terminal or force retry', async (t) => {
  const r = await asking(t);
  const { terminalRun } = r.state(), before = r.subscribes();
  await refuse(r, { reason_code: 'session_unknown' });
  assert.deepEqual([r.state().terminalRun, r.state().consent, switches(r), r.subscribes()], [terminalRun, null, [TO_GUI], before]);
  assert.match(r.state().notice, /无法确认当前会话/);
});
test('a separate history is agreed to first; refusing writes nothing', async (t) => {
  const r = await asking(t);
  await refuse(r, { reason_code: 'separate_store', separate_store: true });
  assert.equal(consent(r), true);
  await r.advance(60_000);
  assert.deepEqual([switches(r).length, r.state().mode], [1, 'terminal'], 'waiting is not agreeing');
  await r.do((c) => c.acceptNewConversation(false));
  assert.deepEqual([consent(r), switches(r).length, r.state().mode, r.state().pendingMode], [false, 1, 'terminal', null]);
});
test('agreeing repeats the request with that one word more, and the conversation stays marked', async (t) => {
  const r = await asking(t);
  await refuse(r, { reason_code: 'separate_store', separate_store: true });
  await r.do((c) => { c.acceptNewConversation(true); c.acceptNewConversation(true); });
  assert.deepEqual(switches(r), [TO_GUI, { ...TO_GUI, accept_new_conversation: true }]);
  assert.equal(consent(r), false);
  await r.respond(r.commands('switch_mode').at(-1), { data: { mode: 'rpc', separate_store: true, new_conversation: true, parity: SAME } });
  await r.windowReady({ separate_store: true, parity: SAME });
  assert.deepEqual([r.state().mode, r.state().separateStore], ['gui', true]);
  await r.live(10, 11, true);
  assert.equal(r.state().separateStore, true, 'also later');
});
test('agreeing to another conversation is not agreeing to stop the task, nor the other way round', async (t) => {
  const r = await asking(t);
  await refuse(r, { reason_code: 'separate_store' });
  await r.do((c) => c.acceptNewConversation(true));
  assert.equal(switches(r).length, 2, 'the request is repeated');
  await refuse(r, { busy: true });
  assert.ok(r.state().consent, 'the running task is asked about');
  assert.equal(switches(r).length, 2);
  await r.do((c) => c.confirmMode(true));
  assert.deepEqual(switches(r)[2], { ...TO_GUI, force: true, accept_new_conversation: true });
  const b = await asking(t);
  await refuse(b, { busy: true });
  await b.do((c) => c.confirmMode(true));
  assert.deepEqual(switches(b)[1], { ...TO_GUI, force: true });
  await refuse(b, { reason_code: 'separate_store' });
  assert.deepEqual([consent(b), switches(b).length], [true, 2]);
  await b.do((c) => c.acceptNewConversation(true));
  assert.deepEqual(switches(b)[2], { ...TO_GUI, force: true, accept_new_conversation: true });
});

/* ——— on screen ——— */
const start = (t, options) => chat(t, { caps: GUI, provider: 'codex', ...options });
const marks = (u, name) => all(u.pane(), (n) => n.attrs['aria-label'] === name || (n.children.length === 1 && n.children[0] === name));
const reads = (u, words) => all(u.pane(), (n) => Object.values(n.attrs).includes(words) || text(n) === words).length > 0;

test('the header shows the verdict of the host with the program behind it', async (t) => {
  const u = await (await start(t)).open({ parity: SAME });
  assert.ok(marks(u, '与终端一致').length, 'the mark is in the header');
  assert.ok(reads(u, '由 codex 1.2.3 启动 · 环境一致'));
  assert.equal(marks(u, '另开的图形界面对话').length, 0);
  const none = await (await start(t)).open();
  assert.equal(marks(none, '与终端一致').length, 0, 'no verdict, no mark');
});
test('a separate conversation is marked beside it', async (t) => {
  const u = await (await start(t)).open({ parity: SAME, separate_store: true });
  assert.ok(marks(u, '另开的图形界面对话').length && marks(u, '与终端一致').length);
});
test('the question about another conversation says what stays, and cancelling writes nothing', async (t) => {
  const u = await start(t);
  await u.receive('conversation_event', { ref: u.wire.of('conversation_subscribe')[0].ref, event: { type: 'worker_mode', mode: 'tui' } });
  const ask = async () => {
    u.paneMenu(); u.press('切换为 GUI 模式'); await u.settle();
    await u.respond(u.sent('switch_mode').at(-1), { success: false, data: { mode: 'tui', reason_code: 'separate_store', separate_store: true }, error: 'x' });
    assert.ok(u.says('会另开一段图形界面对话，终端里的对话保留。'), 'the user is asked');
  };
  await ask();
  assert.ok(u.button('取消') && u.button('另开并切换'));
  await u.pressed('取消');
  assert.deepEqual([u.sent('switch_mode').length, u.says('会另开一段图形界面对话'), Boolean(u.composer())], [1, false, false]);
  await ask();
  await u.pressed('另开并切换');
  assert.deepEqual(u.sent('switch_mode').at(-1).command, { type: 'switch_mode', mode: 'rpc', force: false, accept_new_conversation: true });
});
test('the pane menu leads both ways from the same place', async (t) => {
  for (const caps of [GUI, WINDOWED]) {
    const u = await start(t, { caps });
    const there = u.paneMenu(), at = there.indexOf('切换为 GUI 模式');
    assert.ok(at >= 0);
    await u.open();
    const n = u.sent().length, back = u.paneMenu();
    assert.deepEqual(back, there.with(at, '切换为终端模式'));
    assert.equal(u.sent().length, n, 'opening the menu writes nothing');
    await u.click(u.menuItem('切换为终端模式'));
    assert.deepEqual(u.sent('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'tui', force: false }]);
  }
});

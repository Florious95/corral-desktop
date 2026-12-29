// Questions of an Agent: answered once, by the user only. Contract: shared:conversation/approval, win:diff/conversation/gui.
// The Agent is scripted: REPLAY_ONLY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASIC, GUI, PERMITS, item, load, question, rig, texts } from './conversation-fixture.js';
import { chat, all, accessibleName, isOff, nameIn, text } from './conversation-app-fixture.js';

const { createInteractions } = await load('../src/core/conversation/interactions.js');
const ids = (list) => list.map((x) => x.id);
const LANES = [['windows', GUI], ['a record stream', BASIC]];

/* ——— the list ——— */
test('questions wait in the order they came; the same one again only changes', () => {
  const q = createInteractions({ now: () => 1000 });
  q.request(question('1', 'confirm'));
  q.request(question('2', 'input', { placeholder: '名字', prefill: '甲', expiresAt: 9000 }));
  q.request(question('1', 'confirm', { title: '改过的标题' }));
  assert.deepEqual(ids(q.items), ['1', '2']);
  const [a, b] = q.items;
  assert.deepEqual([a.method, a.title, a.message, a.phase], ['confirm', '改过的标题', 'npm test', 'open']);
  assert.deepEqual([b.placeholder, b.prefill, b.expiresAt], ['名字', '甲', 9000]);
  q.clear();
  assert.deepEqual(ids(q.items), []);
});
test('options have one shape, with the words and the kind the Agent gave', () => {
  const q = createInteractions({ now: () => 1000 });
  q.request(question('s', 'select', { options: ['甲', '乙'] }));
  q.request(question('p', 'permission', { options: PERMITS }));
  assert.deepEqual(q.items.map((x) => x.options), [
    [{ value: '甲', label: '甲', kind: null }, { value: '乙', label: '乙', kind: null }],
    PERMITS.map((o) => ({ value: o.optionId, label: o.name, kind: o.kind })),
  ]);
});
test('a question is taken once; a refusal opens it again and says why, an accepted answer ends it', () => {
  const q = createInteractions({ now: () => 1000 });
  q.request(question('1', 'confirm'));
  assert.deepEqual([q.begin('1'), q.begin('1'), q.begin('nobody')], [true, false, false]);
  assert.equal(q.items[0].phase, 'sending');
  q.settle('1', '不是原生提供的选项');
  assert.deepEqual([q.items[0].phase, q.items[0].error], ['failed', '不是原生提供的选项']);
  assert.equal(q.begin('1'), true, 'it can be answered again');
  q.settle('1', null);
  assert.deepEqual(ids(q.items), []);
});
test('the host may end a question at any point, and ends no other', () => {
  const q = createInteractions({ now: () => 1000 });
  for (const id of ['1', '2', '3']) q.request(question(id, 'confirm'));
  assert.equal(q.begin('2'), true);
  q.resolve({ type: 'interaction_resolved', id: '2', reason: '已过期' });
  q.resolve({ type: 'interaction_resolved', id: 'nobody' });
  assert.deepEqual(ids(q.items), ['1', '3']);
});

/* ——— the conversation ——— */
for (const [lane, caps] of LANES) {
  test(`${lane}: a question is offered beside the rows, and nobody answers for the user`, async (t) => {
    const r = await rig(t, { caps }).gui();
    const rows = r.state().rows.length, written = r.sent.length;
    await r.do((c) => c.setDraft('草稿'));
    await r.ask('q0', 'confirm'); await r.ask('q1', 'permission', { options: PERMITS });
    assert.deepEqual(ids(r.questions()), ['q0', 'q1']);
    assert.deepEqual([r.state().rows.length, r.state().draft], [rows, '草稿'], 'no row of the conversation, and the draft is untouched');
    await r.ask('n1', 'notify', { message: '只是告知' });
    await r.ask('n2', 'setStatus', { text: 'x' });
    assert.deepEqual(ids(r.questions()), ['q0', 'q1'], 'only what needs an answer waits');
    await r.advance(600_000);
    assert.deepEqual(r.sent.slice(written), [], 'no answer, no cancelling');
    assert.doesNotMatch(JSON.stringify(r.state()), /需要在终端中作答|已安全取消/);
  });
}
test('each kind of question is answered with exactly its own field', async (t) => {
  for (const [method, over, answer, want] of [
    ['confirm', {}, { confirmed: true }, { confirmed: true }], ['confirm', {}, { confirmed: false }, { confirmed: false }],
    ['select', { options: ['甲', '乙'] }, { value: '乙' }, { value: '乙' }], ['permission', { options: PERMITS }, { value: 'no' }, { value: 'no' }],
    ['permission', { options: PERMITS }, { value: 'always', permanent: true }, { value: 'always', confirmPermanent: true }],
    ['input', {}, { value: '' }, { value: '' }], ['editor', { prefill: 'a' }, { value: '一\n二' }, { value: '一\n二' }], ['input', {}, { cancelled: true }, { cancelled: true }],
  ]) {
    const r = await rig(t, { caps: GUI }).gui();
    await r.ask('q1', method, over);
    await r.do((c) => { c.answerInteraction('q1', answer); c.answerInteraction('q1', answer); });
    assert.deepEqual(r.replies(), [{ type: 'interaction_reply', requestId: 'q1', ...want }], `${method} ${JSON.stringify(answer)}: once`);
  }
});
test('an accepted answer ends the question; a refused one stays, says why and can be given again', async (t) => {
  const r = await rig(t, { caps: GUI }).gui();
  await r.ask('q1', 'select', { options: ['甲', '乙'] });
  await r.ask('q2', 'confirm');
  await r.do((c) => c.answerInteraction('q1', { value: '甲' }));
  assert.equal(r.replies().length, 1, 'the answer is written');
  assert.equal(r.questions()[0].phase, 'sending');
  await r.respond(r.commands('interaction_reply')[0], { success: false, error: '不是原生提供的选项' });
  assert.deepEqual([r.questions()[0].id, r.questions()[0].phase, r.questions()[0].error], ['q1', 'failed', '不是原生提供的选项']);
  await r.do((c) => c.answerInteraction('q1', { value: '乙' }));
  await r.respond(r.commands('interaction_reply')[1], { data: {} });
  assert.deepEqual(ids(r.questions()), ['q2'], 'the next one is up');
});
test('without a word from the host the answer is unconfirmed, and is never sent again by itself', async (t) => {
  const r = await rig(t, { caps: GUI }).gui();
  await r.ask('q1', 'confirm');
  await r.do((c) => c.answerInteraction('q1', { confirmed: true }));
  await r.advance(14_000);
  assert.doesNotMatch(JSON.stringify(r.questions()), /回答未确认/);
  await r.advance(1_100);
  assert.match(JSON.stringify(r.questions()), /回答未确认/);
  await r.advance(120_000);
  assert.equal(r.replies().length, 1);
});
test('a question past its time takes no answer; the host ends it and its reason is told', async (t) => {
  const r = await rig(t, { caps: GUI }).gui();
  await r.ask('q1', 'permission', { options: PERMITS, expiresAt: r.clock.now() + 5_000 });
  await r.advance(5_100);
  assert.deepEqual(ids(r.questions()), ['q1'], 'it is the host that ends it');
  await r.do((c) => c.answerInteraction('q1', { value: 'once' }));
  assert.deepEqual(r.replies(), []);
  await r.event({ type: 'interaction_resolved', id: 'q1', reason: '超过时限，已取消' });
  assert.deepEqual(ids(r.questions()), []);
  assert.match(String(r.state().notice), /超过时限，已取消/);
});
test('answered elsewhere while this answer is on its way: it goes, and a late reply changes nothing', async (t) => {
  const r = await rig(t, { caps: GUI }).gui();
  await r.ask('q1', 'confirm');
  await r.do((c) => c.answerInteraction('q1', { confirmed: true }));
  assert.equal(r.replies().length, 1, 'the answer is written');
  await r.event({ type: 'interaction_resolved', id: 'q1' });
  assert.deepEqual(ids(r.questions()), []);
  await r.respond(r.commands('interaction_reply')[0], { success: false, error: '请求已过期或会话已改变，未提交' });
  assert.deepEqual(ids(r.questions()), []);
});
test('what waited is forgotten with the connection, the terminal and the session; the host offers the rest again', async (t) => {
  const changes = {
    disconnected: (r) => r.drop(), 'back in the terminal': (r) => r.workerMode('tui'),
    'another session': (r) => r.newView(2, { session_id: 'session-b' }), 'its source changed': (r) => r.resync('source_changed'),
  };
  for (const [what, change] of Object.entries(changes)) {
    const r = await rig(t, { caps: GUI }).gui();
    await r.ask('q1', 'confirm');
    assert.deepEqual(ids(r.questions()), ['q1']);
    await change(r);
    assert.deepEqual(ids(r.questions()), [], what);
    assert.deepEqual(r.replies(), [], `${what}: nothing is answered`);
  }
  const r = await rig(t, { caps: GUI }).gui();
  await r.ask('q1', 'confirm'); await r.drop(); await r.back(); await r.newView(2); await r.ask('q1', 'confirm');
  assert.deepEqual(ids(r.questions()), ['q1'], 'offered again on the new connection');
});
test('a waiting question does not hold the user in the conversation', async (t) => {
  const r = await rig(t, { caps: GUI }).gui();
  await r.ask('q1', 'confirm');
  assert.deepEqual(ids(r.questions()), ['q1']);
  await r.do((c) => c.requestMode('terminal'));
  assert.deepEqual(r.commands('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'tui', force: false }]);
});

/* ——— on screen ——— */
const NAME = '等待你的回答';
const open = async (t, options) => (await chat(t, { caps: GUI, provider: 'codex', ...options })).open();
const bar = (u) => { const n = u.named('group', NAME); assert.ok(n, 'the question is above the input'); return n; };
const buttons = (root) => all(root, (n) => n.tag === 'button');
const button = (root, name) => { const n = buttons(root).find((x) => accessibleName(x) === name); assert.ok(n, `the button ${name}`); return n; };

test('the question shows above the input with every option of the Agent, and Enter only sends the message', async (t) => {
  const u = await open(t);
  await u.ask('q1', 'permission', { title: '**运行** <b>命令</b>？', message: '[npm](https://x.y) test', options: PERMITS });
  const words = text(bar(u));
  for (const part of ['**运行** <b>命令</b>？', '[npm](https://x.y) test', '允许一次', '始终允许', '拒绝', '始终拒绝', '取消']) assert.ok(words.includes(part), part);
  assert.ok(all(u.pane(), (n) => n.attrs.class?.includes('cv-head')).some((n) => text(n).includes(NAME)), 'the header says so too');
  const isBar = (n) => n.attrs.role === 'group' && nameIn(u.dom(), n) === NAME, order = all(u.pane(), () => true);
  assert.ok(order.findIndex((n) => n.attrs.role === 'log') < order.findIndex(isBar) && order.findIndex(isBar) < order.findIndex((n) => n.tag === 'textarea' && n.attrs.placeholder?.startsWith('发送消息')), 'between the conversation and the input');
  assert.ok(!all(all(u.pane(), (n) => n.attrs.role === 'log')[0], isBar).length, 'no row of the conversation');
  await u.type('先说一句'); await u.hit('Enter');
  assert.deepEqual([u.sent('prompt').length, u.replies()], [1, []]);
});
test('pressing an option twice answers once, and the bar goes when the host agrees', async (t) => {
  const u = await open(t);
  await u.ask('q1', 'permission', { options: PERMITS });
  const once = button(bar(u), '允许一次');
  await u.click(once);
  assert.deepEqual(u.replies(), [{ type: 'interaction_reply', requestId: 'q1', value: 'once' }]);
  assert.ok(buttons(bar(u)).filter((n) => ['允许一次', '拒绝'].includes(accessibleName(n))).every(isOff), 'nothing can be pressed while it waits');
  await u.respond(u.sent('interaction_reply')[0], { data: {} });
  assert.equal(u.named('group', NAME), undefined);
  assert.ok(u.composer(), 'the conversation stays');
});
test('allowing or refusing for good asks once more before anything is written', async (t) => {
  for (const [label, value] of [['始终允许', 'always'], ['始终拒绝', 'never']]) {
    const u = await open(t);
    await u.ask('q1', 'permission', { options: PERMITS });
    const before = new Set(buttons(u.dom()).map(accessibleName));
    await u.click(button(bar(u), label));
    assert.deepEqual(u.replies(), [], `${label} alone writes nothing`);
    const now = buttons(u.dom()).filter((n) => !isOff(n)), fresh = now.filter((n) => !before.has(accessibleName(n)) && !/取消|返回/.test(accessibleName(n)));
    const yes = fresh[0] ?? now.find((n) => accessibleName(n).includes('确认'));
    assert.ok(yes, `${label} is asked about again`);
    await u.click(yes);
    assert.deepEqual(u.replies(), [{ type: 'interaction_reply', requestId: 'q1', value, confirmPermanent: true }]);
  }
});
test('one question at a time, with how many more there are', async (t) => {
  const u = await open(t);
  await u.ask('q1', 'select', { title: '第一问', options: ['甲', '乙'] });
  await u.ask('q2', 'select', { title: '第二问', options: ['丙'] });
  await u.ask('q3', 'confirm', { title: '第三问' });
  assert.ok(text(bar(u)).includes('第一问') && !u.says('第二问'));
  assert.match(text(bar(u)), /还有\s*2\s*个问题/);
  await u.click(button(bar(u), '乙'));
  await u.respond(u.sent('interaction_reply')[0], { data: {} });
  assert.ok(text(bar(u)).includes('第二问'));
  assert.match(text(bar(u)), /还有\s*1\s*个问题/);
  assert.deepEqual(u.replies(), [{ type: 'interaction_reply', requestId: 'q1', value: '乙' }]);
});
test('取消 cancels the question by name', async (t) => {
  const u = await open(t);
  await u.ask('q1', 'input', { title: '叫什么？' });
  await u.click(button(bar(u), '取消'));
  assert.deepEqual(u.replies(), [{ type: 'interaction_reply', requestId: 'q1', cancelled: true }]);
});
test('a question past its time says so and cannot be answered', async (t) => {
  const u = await open(t);
  await u.ask('q1', 'permission', { options: PERMITS, expiresAt: Date.now() - 1000 });
  assert.ok(text(bar(u)).includes('已过期'));
  assert.ok(isOff(button(bar(u), '允许一次')) && isOff(button(bar(u), '拒绝')));
  assert.deepEqual(u.replies(), []);
});
test('the bar is the same for every Agent', async (t) => {
  const seen = [];
  for (const provider of ['codex', 'pi', 'an_agent_of_the_future']) {
    const u = await open(t, { provider });
    await u.ask('q1', 'permission', { options: PERMITS });
    seen.push(text(bar(u)));
  }
  assert.equal(new Set(seen).size, 1);
});

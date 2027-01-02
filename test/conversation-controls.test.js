// Models, thinking, command completion and local templates. Contract: shared:conversation/catalogs, win:diff/conversation/composer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, BASIC } from './conversation-fixture.js';
import { chat, all, text } from './conversation-app-fixture.js';

const MODELS = { models: [{ id: 'model-a', name: '甲模型', provider: 'prov-a', reasoning: true }, { id: 'model-z', name: '末模型', provider: 'prov-z' }, { id: 'model-b', name: '乙模型', provider: 'prov-a', reasoning: true }] };
const json = (x) => JSON.stringify(x);
async function catalogs(r, levels = ['off', 'high']) {
  await r.do((c) => c.openModels());
  await r.respond(r.commands('get_available_models').at(-1), { data: MODELS });
  await r.respond(r.commands('get_available_thinking_levels').at(-1), { data: { levels } });
}

test('opening the picker reads both catalogs once and prompts nothing', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => { c.openModels(); c.openModels(); });
  assert.deepEqual(r.commands().filter((p) => p.command.type !== 'get_state').map((p) => p.command), [{ type: 'get_available_models' }, { type: 'get_available_thinking_levels' }]);
  await r.respond(r.commands('get_available_models')[0], { data: MODELS });
  await r.respond(r.commands('get_available_thinking_levels')[0], { data: { levels: ['off', 'high'] } });
  for (const part of ['甲模型', '乙模型', '末模型', 'prov-z', 'high']) assert.match(json(r.state().models), new RegExp(part));
});
test('only a listed model that is not the current one is set, and it counts when the host says so', async (t) => {
  const r = await rig(t).gui();
  await catalogs(r);
  await r.do((c) => { c.chooseModel('prov-a', 'invented'); c.chooseModel('prov-z', 'model-a'); c.chooseModel('prov-a', 'model-a'); });
  assert.deepEqual(r.commands('set_model'), []);
  const before = json(r.state().session);
  await r.do((c) => { c.chooseModel('prov-z', 'model-z'); c.chooseModel('prov-z', 'model-z'); });
  assert.deepEqual(r.commands('set_model').map((p) => p.command), [{ type: 'set_model', provider: 'prov-z', modelId: 'model-z' }]);
  assert.equal(json(r.state().session), before, 'not shown as chosen while it waits');
  const n = r.commands('get_available_thinking_levels').length;
  await r.respond(r.commands('set_model')[0], { data: {} });
  assert.equal(r.commands('get_available_thinking_levels').length, n + 1, 'thinking is read again for the new model');
  assert.doesNotMatch(json(r.state().models), /"high"/, 'the old model\'s levels are gone');
  await r.answerState({ model: MODELS.models[1] });
  assert.match(json(r.state().session), /末模型/);
});
test('thinking levels of the old model that arrive late are dropped', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => c.openModels());
  await r.respond(r.commands('get_available_models')[0], { data: MODELS });
  await r.do((c) => c.chooseModel('prov-z', 'model-z'));
  await r.respond(r.commands('get_available_thinking_levels')[0], { data: { levels: ['off', 'xhigh'] } });
  assert.doesNotMatch(json(r.state().models), /xhigh/);
});
test('a thinking level is set by its own wire name, listed ones only', async (t) => {
  const r = await rig(t).gui();
  await catalogs(r);
  await r.do((c) => { c.chooseThinking('max'); c.chooseThinking('high'); });
  assert.deepEqual(r.commands('set_thinking_level'), [], 'not listed, and already set');
  await r.do((c) => { c.chooseThinking('off'); c.chooseThinking('off'); });
  assert.deepEqual(r.commands('set_thinking_level').map((p) => p.command), [{ type: 'set_thinking_level', level: 'off' }]);
});
test('one catalog failing is not hidden by the other; bad data and no answer are said too', async (t) => {
  const failed = await rig(t).gui();
  await failed.do((c) => c.openModels());
  await failed.respond(failed.commands('get_available_thinking_levels')[0], { success: false, error: '不支持调节' });
  await failed.respond(failed.commands('get_available_models')[0], { data: MODELS });
  assert.match(json(failed.state().models), /不支持调节/);
  const bad = await rig(t).gui();
  await bad.do((c) => c.openModels());
  await bad.respond(bad.commands('get_available_models')[0], { data: { models: 'none' } });
  assert.match(json(bad.state().models), /格式不完整/);
  const silent = await rig(t).gui();
  await silent.do((c) => c.openModels());
  await silent.advance(15_100);
  assert.match(json(silent.state().models), /超时/);
  assert.equal(silent.commands('get_available_models').length, 1, 'not asked again by itself');
});
test('commands with an empty, spaced or repeated name are dropped, and a new connection empties every catalog', async (t) => {
  const r = await rig(t).gui();
  await catalogs(r);
  await r.do((c) => { c.loadCommands(); c.loadCommands(); });
  assert.equal(r.commands('get_commands').length, 1);
  await r.respond(r.commands('get_commands')[0], { data: { commands: [{ name: 'review', description: '看改动', source: 'prompt' }, { name: '', description: '空名' }, { name: 'bad name', description: '有空白' }, { name: 'a\u0007b', description: '控制符' }, { name: 'review', description: '重复项' }] } });
  assert.match(json(r.state().commands), /看改动/);
  assert.doesNotMatch(json(r.state().commands), /空名|有空白|控制符|重复项/);
  await r.drop();
  assert.doesNotMatch(json([r.state().commands, r.state().models]), /看改动|甲模型/);
});
test('a changed model that the session never reports ends as unknown after 15 s and frees the picker', async (t) => {
  const r = await rig(t).gui();
  await catalogs(r);
  const before = r.state().session.model;
  await r.do((c) => c.chooseModel('prov-z', 'model-z'));
  await r.respond(r.commands('set_model')[0], { data: {} });
  await r.respond(r.commands('get_available_thinking_levels').at(-1), { data: { levels: ['off'] } });
  const asked = r.commands('get_state').length;
  await r.advance(14_000);
  assert.ok(r.state().models.pending, 'still waiting');
  assert.doesNotMatch(json(r.state().models), /超时/);
  await r.advance(1_100);
  assert.equal(r.state().models.pending, null, 'it can be refreshed');
  assert.match(json(r.state().models), /超时/);
  assert.deepEqual([r.state().session.model, r.commands('get_state').length, r.commands('set_model').length], [before, asked, 1], 'not shown as chosen, nothing sent again');
});
test('settings wait while a message is being confirmed', async (t) => {
  const r = await rig(t, { caps: BASIC }).gui();
  await catalogs(r);
  await r.do((c) => { c.setDraft('x'); c.submit(); c.chooseModel('prov-z', 'model-z'); });
  assert.deepEqual(r.commands('set_model'), []);
});

/* ——— On screen ——— */
test('the model picker groups by provider, names the levels, and marks a choice only when confirmed', async (t) => {
  const u = await (await chat(t)).open();
  await u.click(u.at('甲模型'));
  const picker = () => u.dialog('模型与思考');
  assert.ok(picker() && u.says('正在读取可用模型…'));
  await u.respond(u.sent('get_available_models')[0], { data: MODELS });
  await u.respond(u.sent('get_available_thinking_levels')[0], { data: { levels: ['off', 'high', 'xhigh'] } });
  const shown = text(picker());
  assert.ok(['prov-a', '甲模型', '乙模型', 'prov-z', '末模型'].every((x, i, xs) => i === 0 || shown.indexOf(xs[i - 1]) < shown.indexOf(x)), shown);
  for (const label of ['思考强度', '关闭', '高', '超高']) assert.ok(shown.includes(label), label);
  for (const absent of ['最少', '最高', '中']) assert.ok(!shown.includes(absent), `${absent} is not invented`);
  const chosen = () => all(picker(), (n) => [n.attrs['aria-checked'], n.attrs['aria-selected'], n.attrs['aria-pressed'], n.attrs.checked].some((v) => v === true || v === 'true')).map((n) => text(n) || text(n.parent)).join('|');
  assert.match(chosen(), /甲模型/);
  await u.click(u.at('末模型', picker()));
  assert.deepEqual(u.sent('set_model').map((p) => p.command.modelId), ['model-z']);
  assert.doesNotMatch(chosen(), /末模型/);
  await u.respond(u.sent('set_model')[0], { data: {} });
  await u.respond(u.sent('get_available_thinking_levels').at(-1), { data: { levels: ['off'] } });
  assert.ok(text(picker()).includes('当前模型不支持调节思考强度'));
  await u.respond(u.sent('get_state').at(-1), { data: { sessionId: 'session-a', model: { id: 'model-z', name: '末模型', provider: 'prov-z' }, thinkingLevel: 'off' } });
  assert.match(chosen(), /末模型/, 'chosen once the session says so');
  await u.pressed('刷新');
  await u.respond(u.sent('get_available_thinking_levels').at(-1), { success: false, error: '读取被拒绝' });
  await u.respond(u.sent('get_available_models').at(-1), { data: MODELS });
  assert.ok(text(picker()).includes('读取被拒绝'), 'one catalog arriving does not hide that the other failed');
  u.key('Escape'); await u.settle();
  assert.ok(!picker() && u.composer(), 'only the picker closes');
});
test('typing a slash offers commands above the card; choosing one only fills the draft', async (t) => {
  const u = await (await chat(t)).open();
  await u.type('/');
  await u.respond(u.sent('get_commands')[0], { data: { commands: [{ name: 'review', description: '看改动', source: 'prompt' }, { name: 'zeta', description: '末尾', source: 'extension' }] } });
  for (const part of ['/compact', '/new', '/review', '看改动', '管理模板…']) assert.ok(u.says(part), part);
  await u.type('/rev');
  assert.ok(u.says('/review') && !u.says('/zeta'));
  const e = await u.hit('Enter');
  assert.deepEqual([u.shown(u.composer()), e.defaultPrevented, u.sent('prompt')], ['/review ', true, []]);
  assert.ok(!u.says('看改动'), 'a space ends the completion');
  await u.type('/'); await u.hit('ArrowDown'); await u.hit('Tab');
  assert.match(u.shown(u.composer()), /^\/\S+ $/);
  await u.type('/rev'); await u.hit('Escape');
  assert.deepEqual([u.says('看改动'), u.shown(u.composer())], [false, '/rev']);
  await u.type('路径 /rev');
  assert.ok(!u.says('看改动'), 'only at the very start');
});
test('templates are saved on this computer and inserted after the draft without sending', async (t) => {
  const u = await (await chat(t)).open();
  await u.type('/');
  await u.click(u.at('管理模板…'));
  const box = () => u.dialog('快捷指令与 Prompt 模板');
  assert.ok(box() && u.says('保存在当前客户端；插入只追加草稿，不自动发送。'));
  await u.pressed('新增');
  const field = (tag) => all(box(), (n) => n.tag === tag && !['checkbox', 'radio', 'search'].includes(n.attrs.type))[0];
  await u.pressed('保存');
  assert.ok(u.says('请填写名称（最多120字符）与内容。'));
  assert.doesNotMatch(u.f.mem.getItem('corral.conversation.prompts.v1') ?? '', /"text":""/);
  await u.type('复查', field('input'));
  await u.type('请复查这次改动', field('textarea'));
  await u.pressed('保存');
  assert.ok(u.says('已保存'));
  assert.deepEqual(JSON.parse(u.f.mem.getItem('corral.conversation.prompts.v1')).map(({ title, text: body }) => [title, body]), [['复查', '请复查这次改动']]);
  await u.type('已有草稿');
  await u.pressed('插入草稿');
  if (box()) { u.key('Escape'); await u.settle(); }
  assert.match(u.shown(u.composer()), /^已有草稿\s*请复查这次改动$/);
  assert.deepEqual(u.sent('prompt'), []);
});

test('non-Pi slash text is ordinary input; only Pi intercepts built-ins for confirmation', async (t) => {
  for (const [command, kind] of [['/compact', 'compact'], ['/new', 'new'], ['/clear', 'new']]) {
    const r = await rig(t, { provider: 'codex' }).gui();
    const message = ' ' + command + '  ';
    await r.do((c) => { c.setDraft(message); c.submit(); });
    assert.deepEqual([r.state().action, r.commands('prompt')[0].command], [null, { type: 'prompt', message }]);
    await r.respond(r.commands('prompt')[0]);
    await r.do((c) => { c.sessionState({ provider: 'Pi' }); c.setDraft(message); c.submit(); });
    assert.deepEqual([r.state().action.kind, r.acts().length], [kind, 1]);
  }
});

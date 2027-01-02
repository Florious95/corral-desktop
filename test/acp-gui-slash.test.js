// The host's command list, by session. Contract: shared:conversation/slash, win:diff/conversation/gui. Scripted answers: REPLAY_ONLY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUI, REF, WINDOWED, catalogOf, command, rig } from './conversation-fixture.js';
import { chat, all, text } from './conversation-app-fixture.js';

const load = (r) => r.do((c) => c.loadCommands());
const names = (r) => r.state().commands.items.map((c) => c.name);
const LOGIN = command('login', { terminal_only: true, description: '登录' });
/** A conversation that asked for its commands. */
async function asked(t, options) {
  const r = await rig(t, { caps: GUI, ...options }).gui();
  await load(r);
  assert.equal(r.slashAsked.length, 1, 'the list is asked for by session');
  return r;
}

test('the list is asked for once, not beside the old way, and read into the state', async (t) => {
  const r = await asked(t);
  await load(r);
  assert.deepEqual([r.slashAsked.length, r.commands('get_commands'), r.state().commands.loading], [1, [], true]);
  await r.slash([command('usage', { description: '看额度', argument_hint: '[周期]' }), command('odd', { source: 'a-source-of-the-future', more: 1 }), LOGIN]);
  assert.deepEqual(r.state().commands.items, [
    { name: 'usage', description: '看额度', hint: '[周期]', insert: '/usage ', source: 'live-acp', terminalOnly: false },
    { name: 'odd', description: '', hint: '', insert: '/odd ', source: 'a-source-of-the-future', terminalOnly: false },
    { name: 'login', description: '登录', hint: '', insert: '/login ', source: 'live-acp', terminalOnly: true },
  ]);
  assert.equal(r.state().commands.loading, false);
  assert.equal(r.state().commands.partial, false);
  assert.deepEqual(r.acts(), [], 'reading the list tells the Agent nothing');
});
test('a host that did not agree to it is asked the old way only', async (t) => {
  const r = await rig(t, { caps: WINDOWED }).gui();
  await load(r);
  assert.deepEqual([r.slashAsked, r.commands('get_commands').length], [[], 1]);
  await r.respond(r.commands('get_commands')[0], { data: { commands: [{ name: 'review', description: '看改动', source: 'prompt' }] } });
  const [review] = r.state().commands.items;
  assert.deepEqual([review.name, review.insert, review.terminalOnly], ['review', '/review ', false]);
});
test('only the answer to the request on its way counts', async (t) => {
  const r = await asked(t);
  await r.slash([command('usage')]);
  assert.deepEqual(names(r), ['usage']);
  await r.slash([command('uninvited')]);
  assert.deepEqual(names(r), ['usage'], 'answered already');
  await load(r);
  await r.slash([command('old')], { req_id: 1 });
  await r.slash([command('elsewhere')], { ref: 'another' });
  assert.deepEqual([names(r), r.state().commands.loading], [['usage'], true], 'the last list of this process stays while the next is read');
  await r.slash([command('usage'), command('added')], { revision: 2 });
  assert.deepEqual(names(r), ['usage', 'added']);
});
test('another process brings its own list, whole', async (t) => {
  const r = await asked(t);
  await r.slash([command('usage'), command('gone')]);
  assert.deepEqual(names(r), ['usage', 'gone']);
  await load(r);
  await r.slash([command('fresh')], { runtime_id: 'run-2' });
  assert.deepEqual(names(r), ['fresh']);
});
test('a list that may be incomplete says so', async (t) => {
  const r = await asked(t);
  await r.slash([command('usage')], { completeness: 'partial', reason: 'items_skipped' });
  assert.deepEqual([names(r), r.state().commands.partial], [['usage'], true]);
});
test('no list is said in words, and takes the old one away', async (t) => {
  for (const [reason, words, state = 'error'] of [
    ['provider_not_supported', '这种 Agent 没有可读取的命令目录', 'unsupported'], ['catalog_ref_unavailable', '会话已变化，请重新输入 /', 'unsupported'], ['catalog_identity_changed', '会话已变化，请重新输入 /'],
    ['catalog_timeout', '主机正忙，请稍后重新输入 /'], ['catalog_busy', '主机正忙，请稍后重新输入 /'], ['catalog_projection_invalid', '暂时读不到主机命令'], ['a_reason_of_the_future', '暂时读不到主机命令'],
  ]) {
    const r = await asked(t);
    await r.slash([command('usage')]);
    assert.deepEqual(names(r), ['usage']);
    await load(r);
    await r.slash([], { state, completeness: 'partial', reason });
    assert.deepEqual([names(r), r.state().commands.status], [[], words], reason);
  }
});
test('silence ends after 6 s, and the late answer is not taken', async (t) => {
  const r = await asked(t);
  await r.advance(5_900);
  assert.equal(r.state().commands.loading, true);
  await r.advance(200);
  assert.deepEqual([r.state().commands.loading, r.state().commands.status], [false, '主机正忙，请稍后重新输入 /']);
  await r.slash([command('late')]);
  assert.deepEqual(names(r), []);
  assert.equal(r.slashAsked.length, 1, 'not asked again by itself');
});
test('the list belongs to one connection and one session', async (t) => {
  for (const [what, change] of [['a lost connection', (r) => r.drop()], ['another session', (r) => r.newView(2, { session_id: 'session-b' })]]) {
    const r = await asked(t);
    await r.slash([command('usage')]);
    assert.deepEqual(names(r), ['usage']);
    await load(r);
    await change(r);
    assert.deepEqual(names(r), [], what);
    if (!r.online) { await r.back(); await r.newView(3); }
    await r.slash([command('stale')]);
    assert.deepEqual(names(r), [], `${what}: the request on its way is void`);
  }
});
test('a command for the terminal is never sent as a message, with or without words after it', async (t) => {
  for (const draft of ['/login', '/login 现在']) {
    const r = await asked(t);
    await r.slash([LOGIN, command('log')]);
    await r.do((c) => { c.setDraft(draft); c.submit(); });
    assert.deepEqual(r.commands('prompt'), [], draft);
    assert.deepEqual([r.state().draft, r.state().terminalOffer], [draft, true]);
    assert.match(String(r.state().notice), /此命令只能在终端中使用/);
  }
  const r = await asked(t);
  await r.slash([LOGIN, command('log')]);
  await r.do((c) => { c.setDraft('/log in'); c.submit(); });
  assert.equal(r.commands('prompt').length, 1, 'only the whole word counts');
});
test('the host may refuse such a command too', async (t) => {
  const r = await asked(t);
  await r.do((c) => { c.setDraft('/doctor'); c.submit(); });
  await r.respond(r.commands('prompt')[0], { success: false, error: '请切回终端使用' });
  assert.deepEqual([r.state().draft, r.state().terminalOffer], ['/doctor', true]);
  assert.match(String(r.state().notice), /此命令只能在终端中使用/);
});

/* ——— on screen ——— */
const open = async (t, options) => (await chat(t, { caps: GUI, provider: 'codex', ...options })).open();
const options = (u) => all(u.dom(), (n) => n.attrs.role === 'option').map((n) => text(n));
const requests = (u) => u.wire.of('slash_commands_request');

test('one slash is one request; typing on filters, a new slash asks again', async (t) => {
  const u = await open(t);
  await u.type('/');
  assert.equal(requests(u).length, 1, 'asked by session');
  assert.deepEqual([requests(u)[0].ref, u.sent('get_commands')], [REF_OF(u), []]);
  assert.ok(u.says('正在读取主机命令…'));
  await u.slash([command('usage', { description: '看额度', argument_hint: '[周期]' }), command('Review'), command('compact', { description: '主机的同名命令' })]);
  await u.type('/re');
  assert.ok(options(u).some((x) => x.includes('/Review')) && !options(u).some((x) => x.includes('/usage')), 'any case, any place');
  assert.equal(requests(u).length, 1);
  await u.type(''); await u.type('/');
  assert.equal(requests(u).length, 2);
  await u.slash([command('usage', { argument_hint: '[周期]' }), command('compact', { description: '主机的同名命令' })]);
  const list = options(u);
  assert.ok(list[0].includes('/usage') && list[1].includes('主机的同名命令') && !u.says('/new'), 'Codex offers the negotiated list, not Pi built-ins');
  assert.equal(list.filter((x) => x.includes('/compact')).length, 1, 'the negotiated compact is not repeated');
  assert.ok(list.some((x) => x.includes('/usage') && x.includes('[周期]')), 'the hint follows the name');
});
const REF_OF = (u) => u.wire.of('conversation_subscribe')[0].ref;
test('choosing a command puts in the text of the host and sends nothing', async (t) => {
  const u = await open(t);
  await u.type('/');
  await u.slash([command('usage', { insert: '/usage:plan ' })]);
  await u.click(u.at('/usage'));
  assert.deepEqual([u.shown(u.composer()), u.sent('prompt')], ['/usage:plan ', []]);
});
test('a command for the terminal is marked, comes last, and leads to the terminal instead of the Agent', async (t) => {
  const u = await open(t);
  await u.type('/');
  await u.slash([LOGIN, command('usage')]);
  const list = options(u), at = (name) => list.findIndex((x) => x.includes(name));
  assert.ok(at('/login') > at('/usage') && list[at('/login')].includes('仅终端') && !list[at('/usage')].includes('仅终端'), list.join(' | '));
  await u.click(u.at('/login'));
  assert.deepEqual([u.shown(u.composer()), u.sent('prompt'), u.sent('switch_mode')], ['/', [], []]);
  assert.ok(u.says('此命令只能在终端中使用'));
  await u.pressed('切换到终端');
  assert.deepEqual(u.sent('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'tui', force: false }]);
});
test('an incomplete list and a failed one are told where the commands are', async (t) => {
  const u = await open(t);
  await u.type('/');
  await u.slash([command('usage')], { completeness: 'partial', reason: 'items_skipped' });
  assert.ok(u.says('列表可能不完整'));
  await u.type(''); await u.type('/');
  await u.slash([], { state: 'unsupported', completeness: 'partial', reason: 'provider_not_supported' });
  assert.ok(u.says('这种 Agent 没有可读取的命令目录') && !u.says('/compact') && !u.says('/new') && !u.says('/usage'));
});

test('Codex Enter sends typed /compact verbatim, unless the negotiated entry is terminal-only', async (t) => {
  for (const terminal_only of [false, true]) {
    const u = await open(t);
    await u.type('/compact');
    await u.slash([command('compact', { terminal_only })]);
    await u.hit('Enter');
    assert.deepEqual(u.sent('prompt').map((p) => p.command), terminal_only ? [] : [{ type: 'prompt', message: '/compact' }]);
    if (terminal_only) assert.ok(u.says('此命令只能在终端中使用'));
    assert.equal(u.sent('compact').length, 0);
  }
});

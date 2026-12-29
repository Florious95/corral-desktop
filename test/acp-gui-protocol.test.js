// Frames and requests of the GUI for any Agent. Contract: win:diff/conversation/gui, shared:conversation/{created,slash,verdict}, shared:transport/launchers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONVERSATION_CAPABILITIES, decodeControl, encodeControl } from '../src/core/protocol.js';
import { Client } from '../src/core/client.js';
import { DeviceManager } from '../src/core/devices.js';
import { KEYS } from '../src/core/store.js';
import { BASIC, GUI, WINDOWED, catalogOf, command } from './conversation-fixture.js';
import { CWD, MemoryWire, R, catalog, devices, rows, storage, uid, wires } from './stage1-v2-wire-fixture.js';

const raw = (type, payload) => JSON.stringify({ v: 1, type, payload });
/** What a frame becomes, or why it was refused: a refusal is a finding, not a crash of the test. */
const attempt = (fn) => { try { return fn(); } catch (e) { return `refused: ${e.message}`; } };
const read = (type, payload) => attempt(() => decodeControl(raw(type, payload)));
const written = (type, payload) => attempt(() => JSON.parse(encodeControl(type, payload)).payload);
const CREATE = { req_id: 7, workspace: '/w', anchor_ref: R, provider: 'codex', name: '任务' };
const launcher = (over = {}) => ({ provider: 'codex', display_name: 'Codex', naming: 'cli', supports_bypass: true, ...over });

test('six capabilities are offered, the two old ones first', () => {
  assert.deepEqual([...CONVERSATION_CAPABILITIES], ['conversation_v1', 'conversation_window_v1', 'agent_gui_v1', 'corral_common_v1_1', 'corral_info_card_v1', 'slash_commands_v1']);
});
test('a request for a new conversation carries its fields and nothing that was not asked for', () => {
  assert.deepEqual(written('conversation_create', CREATE), CREATE);
  assert.deepEqual(written('conversation_create', { ...CREATE, bypass: true, extra_args: '--agent core' }), { ...CREATE, bypass: true, extra_args: '--agent core' });
  for (const [what, bad] of Object.entries({ 'no number': { req_id: 0 }, 'no folder': { workspace: '' }, 'no anchor': { anchor_ref: '' }, 'no provider': { provider: '' }, 'blank name': { name: ' ' }, 'long name': { name: '长'.repeat(65) } })) {
    assert.match(String(written('conversation_create', { ...CREATE, ...bad })), /^refused/, what);
  }
});
test('the answer to it is read with or without a session, whatever the reason says', () => {
  for (const payload of [
    { req_id: 7, ok: true, ref: R, name: '任务' },
    { req_id: 7, ok: false, reason: 'provider_unavailable' },
    { req_id: 7, ok: false, reason: '历史会话请求正在进行，请稍后重试' },
    { req_id: 7, ok: false, reason: 'a_reason_of_the_future' },
  ]) assert.deepEqual(read('conversation_created', payload), { type: 'conversation_created', payload }, JSON.stringify(payload));
});
test('a command list is asked for by number and session, and read whole', () => {
  assert.deepEqual(written('slash_commands_request', { req_id: 1, ref: R }), { req_id: 1, ref: R });
  const items = [command('usage', { description: '看额度', argument_hint: '[周期]' }), command('login', { terminal_only: true }), command('later', { source: 'a-source-of-the-future' })];
  for (const payload of [
    { req_id: 1, ref: R, ...catalogOf(items) },
    { req_id: 2, ref: R, ...catalogOf([], { state: 'error', completeness: 'partial', reason: 'catalog_timeout' }) },
  ]) assert.deepEqual(read('slash_commands_result', payload), { type: 'slash_commands_result', payload });
});
test('a list of the largest size the host may send is not dropped', () => {
  const items = Array.from({ length: 512 }, (_, i) => command(`命令${i}`, { description: '说'.repeat(200) }));
  const payload = { req_id: 1, ref: R, ...catalogOf(items) };
  assert.ok(raw('slash_commands_result', payload).length > 65536);
  assert.equal(read('slash_commands_result', payload)?.payload?.items?.length, 512);
});
test('an opened conversation keeps what the host found about it', () => {
  const ready = { ref: R, stream: 's', head_seq: 0, reset: true, history_truncated: false, running: false, server_time_ms: 1, mode: 'rpc' };
  const parity = { state: 'same', proof: 'environment', launcher: 'codex', version: '1.2.3' };
  assert.deepEqual(read('conversation_ready', { ...ready, parity, separate_store: true }).payload, { ...ready, parity, separate_store: true });
  assert.deepEqual(read('conversation_ready', ready).payload, ready, 'an old host adds nothing');
});
test('a launcher may say that it has a GUI; anything but a boolean spoils the whole answer', () => {
  for (const more of [{ supports_gui: true }, { supports_gui: false }, {}]) assert.deepEqual(read('auth_ack', { ok: true, agent_launchers: [launcher(more)] }).payload?.agent_launchers, [launcher(more)]);
  for (const supports_gui of ['true', 1, 0, null, {}]) assert.match(String(read('auth_ack', { ok: true, agent_launchers: [launcher({ supports_gui })] })), /^refused/, JSON.stringify(supports_gui));
});

/* ——— the connection ——— */
function client(caps) {
  const wire = new MemoryWire('ws://192.0.2.1:1/ws'), frames = [], errors = [];
  const c = new Client({ url: wire.url, token: 'tok-test', wsFactory: () => wire, onFrame: (...a) => frames.push(a), onLocalError: (...a) => errors.push(a) });
  const say = (type, payload) => wire.onmessage({ data: raw(type, payload) });
  c.connect();
  wire.open();
  return { c, wire, frames, errors, say, ready() { say('auth_ack', { ok: true, capabilities: caps }); say('listing', { req_id: wire.of('list')[0].req_id, seq: 1, workspaces: [catalog(rows([R]))] }); assert.equal(c.isReady, true); } };
}
const NEW = { workspace: CWD, anchor_ref: R, provider: 'codex', name: '任务' };

test('the client asks only what the host agreed to; to any other host it writes nothing', (t) => {
  const x = client(GUI);
  t.after(() => x.c.disconnect());
  assert.deepEqual([x.c.createConversation(NEW), x.c.requestSlashCommands(R)], [null, null], 'not before the host answered');
  x.ready();
  const made = x.c.createConversation(NEW), asked = [x.c.requestSlashCommands(R), x.c.requestSlashCommands(R)];
  assert.ok(Number.isInteger(made) && made >= 1, 'the request has a number');
  assert.deepEqual(x.wire.of('conversation_create'), [{ req_id: made, ...NEW }]);
  assert.deepEqual(x.wire.of('slash_commands_request'), asked.map((req_id) => ({ req_id, ref: R })));
  assert.ok(asked[0] >= 1 && asked[1] > asked[0], `numbers grow: ${asked}`);
  for (const caps of [WINDOWED, BASIC, []]) {
    const old = client(caps);
    t.after(() => old.c.disconnect());
    old.ready();
    const n = old.wire.sent.length;
    assert.deepEqual([old.c.createConversation(NEW), old.c.requestSlashCommands(R), old.wire.sent.length], [null, null, n], caps.join() || 'nothing echoed');
  }
});
test('optional fields of a new conversation are written only when they say something', (t) => {
  const x = client(GUI);
  t.after(() => x.c.disconnect());
  x.ready();
  for (const more of [{ bypass: true, extra_args: '--agent core' }, { bypass: false, extra_args: '' }, { bypass: false }]) x.c.createConversation({ ...NEW, ...more });
  assert.deepEqual(x.wire.of('conversation_create').map(({ req_id, ...rest }) => rest), [{ ...NEW, bypass: true, extra_args: '--agent core' }, NEW, NEW]);
});
test('answers reach the app and an unknown reason does not end the connection', (t) => {
  const x = client(GUI);
  t.after(() => x.c.disconnect());
  x.ready();
  const before = x.frames.length;
  x.say('conversation_created', { req_id: 5, ok: false, reason: 'a_reason_of_the_future' });
  x.say('slash_commands_result', { req_id: 1, ref: R, ...catalogOf([command('usage')]) });
  assert.deepEqual(x.frames.slice(before).map(([type]) => type), ['conversation_created', 'slash_commands_result']);
  assert.deepEqual([x.errors, x.wire.closeCount, x.c.isReady], [[], 0, true]);
});

/* ——— the devices ——— */
function manager(t, { caps = GUI, launchers = [launcher({ supports_gui: true }), launcher({ provider: 'cursor', display_name: 'Cursor' })] } = {}) {
  const mem = storage(), w = wires(), lifecycle = [], heard = [];
  mem.setItem(KEYS.checkedDevices, JSON.stringify(['A']));
  const dm = new DeviceManager({ storage: mem, autoLocal: false, seedDevices: devices.map((d) => ({ ...d })), wsFactory: w.factory, onLifecycleResult: (e) => lifecycle.push(e), onConversation: (e) => heard.push(e) });
  t.after(() => dm.disconnectAll());
  dm.connectAll();
  const wire = w.last('A'), say = (type, payload) => wire.onmessage({ data: raw(type, payload) });
  wire.open();
  say('auth_ack', { ok: true, agent_launchers: launchers, ...(caps.length ? { capabilities: caps } : {}) });
  say('listing', { req_id: wire.of('list').at(-1).req_id, seq: 1, workspaces: [catalog(rows([R]).map((s) => ({ ...s, conversation: true, conversation_mode: 'rpc' })))] });
  return { dm, wire, say, lifecycle, heard };
}
const AGENT = { deviceId: 'A', workspace: CWD, anchorRef: R, provider: 'codex', name: '任务' };

test('a device can open an Agent in the GUI when both the launcher and the host say so', (t) => {
  const { dm } = manager(t);
  assert.deepEqual([dm.supportsGui('A', 'codex'), dm.supportsGui('A', 'cursor'), dm.supportsGui('A', 'nobody'), dm.supportsGui('B', 'codex')], [true, false, false, false]);
  assert.equal(manager(t, { caps: WINDOWED }).dm.supportsGui('A', 'codex'), false, 'the host did not agree to it');
});
test('creating in the GUI writes one request for a conversation; the terminal keeps the request of before', (t) => {
  const { dm, wire, say, lifecycle } = manager(t);
  const made = dm.createAgent({ ...AGENT, openMode: 'gui', bypass: true });
  assert.deepEqual([wire.of('conversation_create').length, wire.of('create_agent').length], [1, 0], 'one request, and not for a terminal');
  assert.deepEqual(wire.of('conversation_create')[0], { req_id: made?.reqId, ...NEW, bypass: true });
  const payload = { req_id: made.reqId, ok: true, ref: 'new', name: '任务' };
  say('conversation_created', payload);
  assert.deepEqual(lifecycle, [{ deviceId: 'A', kind: 'conversation_created', reqId: made.reqId, payload }]);
  for (const openMode of ['terminal', undefined]) dm.createAgent({ ...AGENT, ...(openMode ? { openMode } : {}) });
  assert.deepEqual(wire.of('create_agent').map(({ req_id, ...rest }) => rest), [{ ...NEW, bypass: false }, { ...NEW, bypass: false }]);
  assert.equal(wire.of('conversation_create').length, 1);
});
test('a command list is asked and delivered by session', (t) => {
  const { dm, wire, say, heard } = manager(t);
  const id = dm.requestSlashCommands(uid('A'));
  assert.deepEqual(wire.of('slash_commands_request'), [{ req_id: id, ref: R }]);
  const payload = { req_id: id, ref: R, ...catalogOf([command('usage')]) };
  say('slash_commands_result', payload);
  assert.deepEqual(heard, [{ uid: uid('A'), type: 'slash_commands_result', payload }]);
});

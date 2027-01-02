/*
 * Control-frame codec tests: encode/decode round trips plus golden-file
 * assertions against the shared contract fixtures in
 * server/internal/protocol/testdata/ (leader-arbitrated contract, §10.1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { encodeControl, decodeControl, ProtocolError, VERSION, AGENT_STATES, ERROR_CODES } from '../src/core/protocol.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join(ROOT, 'test', 'testdata');

function fixture(name) {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

test('encode: auth matches golden fixture (field order frozen)', () => {
  const text = encodeControl('auth', { token: 'tok-abc-123' });
  const parsed = JSON.parse(text);
  assert.equal(parsed.v, VERSION);
  assert.equal(parsed.type, 'auth');
  assert.deepEqual(parsed.payload, { token: 'tok-abc-123' });
});

test('encode: auth rejects empty token', () => {
  assert.throws(() => encodeControl('auth', { token: '' }), (e) => e instanceof ProtocolError && e.code === 'invalid_field');
});

test('encode: create_agent preserves the server lifecycle field order', () => {
  const parsed = JSON.parse(encodeControl('create_agent', {
    req_id: 101,
    workspace: '/proj/a',
    anchor_ref: '/tmp/tmux.sock\x1f%1',
    provider: 'codex',
    name: 'new task',
    bypass: true,
  }));
  assert.deepEqual(parsed, {
    v: 1,
    type: 'create_agent',
    payload: {
      req_id: 101,
      workspace: '/proj/a',
      anchor_ref: '/tmp/tmux.sock\x1f%1',
      provider: 'codex',
      name: 'new task',
      bypass: true,
    },
  });
});

test('encode: close_session addresses the opaque ref, never the desktop uid', () => {
  const parsed = JSON.parse(encodeControl('close_session', { req_id: 102, ref: '/tmp/tmux.sock\x1f%1' }));
  assert.deepEqual(parsed, {
    v: 1,
    type: 'close_session',
    payload: { req_id: 102, ref: '/tmp/tmux.sock\x1f%1' },
  });
});

test('encode: input text variant matches golden field order', () => {
  const parsed = JSON.parse(encodeControl('input', { req_id: 9, ref: 's1', text: '/model opus' }));
  assert.deepEqual(parsed, { v: 1, type: 'input', payload: { req_id: 9, ref: 's1', text: '/model opus' } });
});

test('encode: input keys variant matches golden field order', () => {
  const parsed = JSON.parse(encodeControl('input', { req_id: 10, ref: 's1', keys: ['esc', 'ctrl_c', 'tab'] }));
  assert.deepEqual(parsed, { v: 1, type: 'input', payload: { req_id: 10, ref: 's1', keys: ['esc', 'ctrl_c', 'tab'] } });
});

test('encode: input attachment variant keeps path out of text', () => {
  const parsed = JSON.parse(encodeControl('input', {
    req_id: 11, ref: 's1', attachment_path: '/host/uploads/image.png',
  }));
  assert.deepEqual(parsed.payload, { req_id: 11, ref: 's1', attachment_path: '/host/uploads/image.png' });
  assert.equal(parsed.payload.text, undefined);
});

test('encode: input with both text and keys is rejected (mutually exclusive)', () => {
  assert.throws(
    () => encodeControl('input', { req_id: 1, ref: 's1', text: 'x', keys: ['esc'] }),
    (e) => e instanceof ProtocolError && /both text and keys/.test(e.message),
  );
});

test('encode: input with unknown key is rejected (closed set)', () => {
  assert.throws(
    () => encodeControl('input', { req_id: 1, ref: 's1', keys: ['home'] }),
    (e) => e instanceof ProtocolError && /unknown input key/.test(e.message),
  );
});

test('encode: bare-enter input (empty text) omits the text field', () => {
  const parsed = JSON.parse(encodeControl('input', { req_id: 3, ref: 's1', text: '' }));
  assert.deepEqual(parsed.payload, { req_id: 3, ref: 's1' });
});

test('decode: auth_ack retains dynamic agent launcher capabilities', () => {
  const decoded = decodeControl(JSON.stringify({ v: 1, type: 'auth_ack', payload: {
    ok: true,
    agent_launchers: [{ provider: 'pi', display_name: 'Pi Coding Agent', supports_bypass: false, naming: 'tmux' }],
  } }));
  assert.deepEqual(decoded.payload.agent_launchers, [{
    provider: 'pi', display_name: 'Pi Coding Agent', supports_bypass: false, naming: 'tmux',
  }]);
});

test('decode: lifecycle results reject malformed or mismatched payloads', () => {
  assert.throws(() => decodeControl(JSON.stringify({ v: 1, type: 'create_agent_result', payload: {
    req_id: 1, ok: true, ref: '/tmp/sock\x1f%2', name: 'x', naming: 'tmux', reason: 'launch_failed',
  } })), (e) => e instanceof ProtocolError && e.code === 'invalid_field');
  assert.throws(() => decodeControl(JSON.stringify({ v: 1, type: 'close_session', payload: {
    req_id: 1, ref: '',
  } })), (e) => e instanceof ProtocolError && e.code === 'invalid_field');
});

test('decode: every golden control-frame fixture round-trips through validate', () => {
  const files = [
    'auth.json', 'auth_ack_ok.json', 'auth_ack_reject.json',
    'list.json', 'listing.json', 'list_delta.json',
    'subscribe.json', 'unsubscribe.json', 'input.json', 'input_keys.json',
    'input_ack_ok.json', 'input_ack_fail.json', 'scrollback.json',
    'resize.json', 'error.json',
  ];
  for (const f of files) {
    const golden = fixture(f);
    const text = JSON.stringify(golden);
    const decoded = decodeControl(text);
    assert.equal(decoded.type, golden.type, `${f}: type`);
    assert.deepEqual(decoded.payload, golden.payload, `${f}: payload`);
  }
});

test('decode: missing version is an error', () => {
  assert.throws(() => decodeControl('{"type":"list","payload":{"req_id":1}}'),
    (e) => e instanceof ProtocolError && e.code === 'missing_version');
});

test('decode: wrong version is unsupported_version', () => {
  assert.throws(() => decodeControl('{"v":99,"type":"list","payload":{"req_id":1}}'),
    (e) => e instanceof ProtocolError && e.code === 'unsupported_version');
});

test('decode: unknown type is unsupported_type', () => {
  assert.throws(() => decodeControl('{"v":1,"type":"ping","payload":{}}'),
    (e) => e instanceof ProtocolError && e.code === 'unsupported_type');
});

test('decode: unknown fields inside payload are ignored (forward compat)', () => {
  const d = decodeControl('{"v":1,"type":"listing","payload":{"req_id":7,"seq":42,"workspaces":[],"future_field":true}}');
  assert.equal(d.payload.future_field, undefined);
  assert.equal(d.type, 'listing');
});

test('decode: listing missing required seq is invalid_field', () => {
  assert.throws(() => decodeControl('{"v":1,"type":"listing","payload":{"req_id":7}}'),
    (e) => e instanceof ProtocolError && e.code === 'invalid_field');
});

test('decode: input_ack ok:false without reason is invalid (one-field-one-meaning)', () => {
  assert.throws(() => decodeControl('{"v":1,"type":"input_ack","payload":{"req_id":9,"ok":false}}'),
    (e) => e instanceof ProtocolError && e.code === 'invalid_field');
});

test('enumerations are the documented closed sets', () => {
  assert.deepEqual(AGENT_STATES, ['working', 'idle', 'blocked', 'done', 'unknown']);
  assert.deepEqual(ERROR_CODES, ['unauthorized', 'bad_frame', 'unsupported_version', 'unsupported_type', 'session_not_found', 'internal']);
});

/* Stage 4: win:diff/conversation/modules. Fields are those of core cef138af. */
const SAMPLES = {
  conversation_subscribe: { ref: 'a', history_mode: 'windowed' },
  conversation_unsubscribe: { ref: 'a' },
  conversation_command: { ref: 'a', id: 'x1', command: { type: 'prompt', message: ' 你好 \n' } },
  conversation_applied: { ref: 'a', view_id: 'v', source_epoch: 's', commit_seq: 12 },
  conversation_ready: { ref: 'a', stream: 'st', head_seq: 3, reset: false, history_truncated: false, running: true, server_time_ms: 5, mode: 'rpc', history_mode: 'windowed', session_id: 'i', view_id: 'v', source_epoch: 's', snapshot_seq: 0, window_token: 'w', history_support: 'retained_window', source_omitted: true },
  conversation_event: { ref: 'a', seq: 4, ts: 9, event: { type: 'future', nested: { kept: [1] } }, view_id: 'v', source_epoch: 's' },
  conversation_update: { ref: 'a', view_id: 'v', source_epoch: 's', base_seq: 1, commit_seq: 2, upserts: [{ id: 'i', kind: 'future_kind' }], removes: ['j'], state: { running: true, queued: 1, mode: 'rpc' } },
  conversation_resync: { ref: 'a', view_id: 'v', source_epoch: 's', reason: 'gap' },
  conversation_closed: { ref: 'a', reason: 'unavailable', detail: '说明' },
};
test('session catalogs keep the nested cursor on the command and reply without changing wire IDs', () => {
  const cursor = 'z'.repeat(32);
  for (const type of ['list_sessions', 'fork_points']) {
    for (const value of ['', cursor]) {
      const payload = { ref: 'pane', id: 'action-1', command: { type, cursor: value } };
      assert.deepEqual(JSON.parse(encodeControl('conversation_command', payload)).payload, payload);
    }
    const payload = { ref: 'pane', event: { type: 'response', id: 'action-1', command: type, success: true, data: { next_cursor: cursor } } };
    assert.deepEqual(decodeControl(JSON.stringify({ v: 1, type: 'conversation_event', payload })).payload, payload);
  }
});

test('conversation frames keep every field of the server and what they carry', () => {
  for (const [type, payload] of Object.entries(SAMPLES)) assert.deepEqual(decodeControl(JSON.stringify({ v: 1, type, payload })), { type, payload }, type);
  for (const type of ['conversation_subscribe', 'conversation_unsubscribe', 'conversation_command', 'conversation_applied']) {
    assert.deepEqual(JSON.parse(encodeControl(type, SAMPLES[type])), { v: 1, type, payload: SAMPLES[type] }, type);
  }
  assert.deepEqual(JSON.parse(encodeControl('conversation_subscribe', { ref: 'a', stream: 'st', after_seq: 7 })).payload, { ref: 'a', stream: 'st', after_seq: 7 });
});
test('auth names the conversation capabilities only when asked; without them its bytes are the core\'s', async () => {
  const { CONVERSATION_CAPABILITIES } = await import('../src/core/protocol.js');
  const core = await import('../deps/corral-core/web/js/protocol.js');
  assert.deepEqual([...CONVERSATION_CAPABILITIES], ['conversation_v1', 'conversation_window_v1', 'agent_gui_v1', 'corral_common_v1_1', 'corral_info_card_v1', 'slash_commands_v1']);
  assert.equal(encodeControl('auth', { token: 't' }), core.encodeControl('auth', { token: 't' }));
  assert.deepEqual(JSON.parse(encodeControl('auth', { token: 't', capabilities: [...CONVERSATION_CAPABILITIES] })), { v: 1, type: 'auth', payload: { token: 't', capabilities: ['conversation_v1', 'conversation_window_v1', 'agent_gui_v1', 'corral_common_v1_1', 'corral_info_card_v1', 'slash_commands_v1'] } });
  assert.throws(() => encodeControl('auth', { token: '', capabilities: ['conversation_v1'] }), (e) => e instanceof ProtocolError && e.code === 'invalid_field');
  assert.deepEqual(decodeControl('{"v":1,"type":"auth_ack","payload":{"ok":true,"capabilities":["conversation_v1"]}}').payload, { ok: true, capabilities: ['conversation_v1'] });
});

// Rows projected here from the native records of a host without windowed history. Contract: shared:conversation/stream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './conversation-fixture.js';

const { createPlainStream } = await load('../src/core/conversation/plainStream.js');
function stream(over = {}) {
  const s = createPlainStream();
  let seq = 0;
  s.ready({ ref: 'r', stream: 'one', head_seq: 0, reset: true, history_truncated: false, running: false, server_time_ms: 1, mode: 'rpc', ...over });
  const log = [];
  return { s, log, seq: () => seq, say: (...events) => { for (const event of events) { log.push({ ref: 'r', seq: ++seq, event }); s.event(log.at(-1)); } }, rows: () => s.rows().map((r) => [r.kind, r.text]) };
}
const user = (content, timestamp = 1) => [{ type: 'message_start', message: { role: 'user', content, timestamp } }, { type: 'message_end', message: { role: 'user', content, timestamp } }];
const delta = (type, contentIndex, over = {}) => ({ type: 'message_update', assistantMessageEvent: { type, contentIndex, ...over } });
const start = { type: 'message_start', message: { role: 'assistant', content: [] } };
const end = (content, over = {}) => ({ type: 'message_end', message: { role: 'assistant', content, stopReason: 'stop', ...over } });
const full = [
  ...user('做这件事'), { type: 'agent_start' }, start,
  delta('thinking_start', 0), delta('thinking_delta', 0, { delta: '想' }), delta('thinking_end', 0, { content: '想好了' }),
  delta('text_start', 1), delta('text_delta', 1, { delta: '先看' }), delta('text_delta', 1, { delta: '一下' }), delta('text_end', 1, { content: '先看一下' }),
  delta('toolcall_start', 2, { id: 'call-1', toolName: 'bash' }), delta('toolcall_end', 2, { toolCall: { id: 'call-1', name: 'bash', arguments: { command: 'ls' } } }),
  end([{ type: 'thinking', thinking: '想好了' }, { type: 'text', text: '先看一下' }, { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } }]),
  { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' } },
  { type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'a.txt' }] } },
];

test('user text, thinking, answer and tool call are one row each, in order', () => {
  const x = stream();
  x.say(...full);
  assert.deepEqual(x.s.rows().map((r) => r.kind), ['user', 'reasoning', 'assistant', 'tool']);
  assert.deepEqual(x.rows().slice(0, 3), [['user', '做这件事'], ['reasoning', '想好了'], ['assistant', '先看一下']]);
  const tool = x.s.rows()[3];
  assert.deepEqual(tool.tool, { id: 'call-1', name: 'bash', phase: 'succeeded' });
  assert.match(tool.text, /a\.txt/);
  assert.deepEqual([x.s.stream, x.s.appliedSeq, x.s.running], ['one', x.seq(), true]);
  for (const r of x.s.rows()) assert.deepEqual(Object.keys(r).sort(), ['deferred', 'id', 'images', 'kind', 'redacted', 'revision', 'streaming', 'text', 'tool']);
  assert.equal(new Set(x.s.rows().map((r) => r.id)).size, 4);
});
test('a question of the agent is no row: it is asked above the input', () => {
  const x = stream();
  for (const method of ['confirm', 'select', 'permission', 'input', 'editor']) x.say({ type: 'extension_ui_request', id: method, method, title: '可以吗？', options: [] });
  assert.deepEqual(x.rows(), []);
  x.say({ type: 'extension_ui_request', id: 'n', method: 'notify', message: '只是告知' });
  assert.match(JSON.stringify(x.rows()), /只是告知/);
});
test('text grows while it streams and its revision with it', () => {
  const x = stream();
  x.say({ type: 'agent_start' }, start, delta('text_start', 0), delta('text_delta', 0, { delta: '你' }));
  const [a] = x.s.rows();
  x.say(delta('text_delta', 0, { delta: '好' }));
  const [b] = x.s.rows();
  assert.deepEqual([a.text, a.streaming, b.text, b.streaming, a.id === b.id, b.revision > a.revision], ['你', true, '你好', true, true, true]);
  x.say(end([{ type: 'text', text: '你好。' }]));
  assert.deepEqual([x.rows(), x.s.rows()[0].streaming], [[['assistant', '你好。']], false], 'the final message is authoritative');
});
test('records up to the last applied number are ignored, so a replay changes nothing', () => {
  const x = stream();
  x.say(...full);
  const before = JSON.stringify(x.s.rows()), seq = x.s.appliedSeq;
  for (const e of x.log) x.s.event(e);
  assert.deepEqual([JSON.stringify(x.s.rows()), x.s.appliedSeq], [before, seq]);
});
test('a failed tool says so, and one still running when the agent settles was interrupted', () => {
  const x = stream();
  x.say({ type: 'agent_start' }, { type: 'tool_execution_start', toolCallId: 'x', toolName: 'read' }, { type: 'tool_execution_start', toolCallId: 'y', toolName: 'bash' });
  assert.deepEqual(x.s.rows().map((r) => r.tool.phase), ['running', 'running']);
  x.say({ type: 'tool_execution_end', toolCallId: 'x', isError: true, result: { content: [{ type: 'text', text: 'boom' }] } }, { type: 'agent_settled' });
  assert.deepEqual([x.s.rows().map((r) => r.tool.phase), x.s.running], [['failed', 'interrupted'], false]);
});
test('a stopped answer keeps its text and is followed by 已停止', () => {
  const x = stream();
  x.say(start, delta('text_start', 0), delta('text_delta', 0, { delta: '一半' }), end([{ type: 'text', text: '一半' }], { stopReason: 'aborted' }));
  assert.deepEqual(x.rows(), [['assistant', '一半'], ['notice', '已停止']]);
});
test('a skill is shown as its name and the request, never its body', () => {
  const x = stream();
  x.say(...user('<skill name="review" location="/x/SKILL.md">\n很长的正文\n</skill>\n\n看看这个改动'));
  const [{ text }] = x.s.rows();
  assert.match(text, /^\/skill:review\s+看看这个改动$/);
});
test('pictures of a user message are counted', () => {
  const x = stream();
  x.say(...user([{ type: 'text', text: '看图' }, { type: 'image', data: 'x' }, { type: 'image', data: 'y' }]));
  assert.deepEqual(x.s.rows().map((r) => [r.text, r.images]), [['看图', 2]]);
});
test('the queue is the sum of steering and follow-up messages', () => {
  const x = stream();
  x.say({ type: 'queue_update', steering: ['a', 'b'], followUp: ['c'] });
  assert.equal(x.s.queued, 3);
  x.say({ type: 'queue_update', steering: [], followUp: [] });
  assert.equal(x.s.queued, 0);
});
test('a confirmed new session clears the rows; a cancelled one keeps them', () => {
  const x = stream();
  x.say(...user('旧'), { type: 'response', id: 'n', command: 'new_session', success: true, data: { cancelled: true } });
  assert.equal(x.s.rows().length, 1);
  x.say({ type: 'response', id: 'n', command: 'new_session', success: true, data: { cancelled: false } });
  assert.deepEqual([x.s.rows(), x.s.queued], [[], 0]);
});
test('session id, name, model and thinking come from the answer to get_state', () => {
  const x = stream();
  x.s.event({ ref: 'r', event: { type: 'response', id: 'g', command: 'get_state', success: true, data: { sessionId: 'session-a', sessionName: '甲', model: { id: 'm', name: '甲模型', provider: 'p' }, thinkingLevel: 'high', isStreaming: false } } });
  const { id, name, model, thinking } = x.s.session;
  assert.deepEqual([id, name, thinking], ['session-a', '甲', 'high']);
  assert.match(JSON.stringify(model), /甲模型/);
  assert.equal(x.s.appliedSeq, 0, 'an answer without a number does not move the resume point');
});
test('the same stream continues; another stream or a reset starts over', () => {
  const x = stream();
  x.say(...user('旧'));
  const n = x.s.appliedSeq;
  x.s.ready({ ref: 'r', stream: 'one', head_seq: n, reset: false, history_truncated: false, running: true });
  assert.deepEqual([x.s.rows().length, x.s.appliedSeq, x.s.running], [1, n, true]);
  x.s.ready({ ref: 'r', stream: 'one', head_seq: n, reset: true, history_truncated: true, running: false });
  assert.deepEqual([x.s.rows(), x.s.appliedSeq, x.s.truncated], [[], 0, true]);
  x.say(...user('又'));
  x.s.ready({ ref: 'r', stream: 'two', head_seq: 0, reset: false, history_truncated: false, running: false });
  assert.deepEqual([x.s.rows(), x.s.stream, x.s.appliedSeq, x.s.truncated], [[], 'two', 0, false]);
});
test('at most 1500 rows are kept, the newest, and the loss is marked', () => {
  const x = stream();
  for (let i = 0; i < 1501; i++) x.say(...user(`第 ${i} 条`, i + 1));
  assert.deepEqual([x.s.rows().length, x.s.rows()[0].text, x.s.rows().at(-1).text, x.s.truncated], [1500, '第 1 条', '第 1500 条', true]);
});

test('only a user expansion projects, before clipping; a replacement clears obsolete skill fields', () => {
  const x = stream();
  const body = '正文'.repeat(110_000);
  const raw = '<skill name="review" location="/s">\n' + body + '\n</skill>\n\n 看看 ';
  x.say(user([{ type: 'text', text: raw }, { type: 'image' }])[0]);
  const [row] = x.s.rows();
  assert.deepEqual([row.text, row.images, row.skill.name, row.skill.request, row.skill.body.length], ['/skill:review\n\n看看', 1, 'review', '看看', 200_002]);
  x.say(user('改成普通文字')[1]);
  assert.equal(x.s.rows()[0].skill, undefined);
  const literal = '<skill name="a" location="/s">\n正文\n</skill>';
  x.say({ type: 'message_start', message: { role: 'custom', display: true, content: literal } },
    { type: 'message_start', message: { role: 'user', content_state: 'observed_suffix', content: literal } },
    end([{ type: 'text', text: literal }]));
  assert.deepEqual(x.rows(), [['user', '改成普通文字'], ['notice', literal], ['user', literal], ['assistant', literal]]);
});

/*
 * Native agent records of a plain `conversation_v1` stream → the same rows the windowed view shows, for
 * hosts without `conversation_window_v1`. Each assistant content block is a row keyed `m<seq>#<index>`,
 * tools are keyed by call id, and a record at or below the last applied seq is ignored, so a replay that
 * overlaps live delivery changes nothing. A tool row's text is `{"arguments":…,"output":"…"}`, like the
 * host's own tool bodies.
 */

const MAX_ROWS = 1500;
const MAX_TEXT = 200_000;
const FINISHED = new Set(['succeeded', 'failed', 'interrupted']);

const string = (value) => (typeof value === 'string' && value !== '' ? value : null);
const clip = (text) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…` : text);
const texts = (blocks) => blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
const thousands = (count) => (count >= 1000 ? `${Math.floor(count / 1000)}k` : `${count}`);

/** The agent's own expansion of a skill call, shown as the call and the request instead of the skill's text. */
function skillInvocation(text) {
  const head = /^<skill name="([^"]+)" location="[^"]*">\n/.exec(text);
  if (!head) return null;
  for (let end = text.indexOf('\n</skill>', head[0].length - 1); end >= 0; end = text.indexOf('\n</skill>', end + 1)) {
    const tail = text.slice(end + 9);
    if (tail === '') return `/skill:${head[1]}`;
    if (tail.startsWith('\n\n')) {
      const request = tail.trim();
      return request ? `/skill:${head[1]}\n\n${request}` : `/skill:${head[1]}`;
    }
  }
  return null;
}

function userContent(content) {
  const blocks = Array.isArray(content) ? content : [];
  const raw = typeof content === 'string' ? content : texts(blocks);
  return { text: clip(skillInvocation(raw) ?? raw), images: blocks.filter((b) => b?.type === 'image').length };
}

function resultText(result) {
  return clip(texts(Array.isArray(result?.content) ? result.content : []) || string(result?.structuredContent?.output) || '');
}

export function createPlainStream() {
  let stream = null;
  let appliedSeq = 0;
  let running = false;
  let queued = 0;
  let truncated = false;
  let session = { id: null, name: null, model: null, thinking: null };
  let items = [];
  let active = null; // the assistant message streaming now: { key, blocks: Map<contentIndex, rowKey> }
  let revision = 0;
  let cachedRows = null;

  const at = (id) => items.findLast((item) => item.id === id);
  const change = (item, patch) => {
    Object.assign(item, patch, { revision: ++revision, row: null });
    cachedRows = null;
  };
  const append = (id, kind, patch = {}) => {
    const item = { id, kind, text: '', streaming: false, redacted: false, images: 0, tool: null };
    items.push(item);
    change(item, patch);
    if (items.length > MAX_ROWS) {
      items.splice(0, items.length - MAX_ROWS);
      truncated = true;
    }
    return item;
  };
  const notice = (seq, title, detail) => {
    const id = seq > 0 ? `n${seq}` : `n0-${revision + 1}`;
    if (!at(id)) append(id, 'notice', { text: clip(string(detail) ? `${title}：${detail}` : title) });
  };
  const clear = () => {
    items = [];
    active = null;
    running = false;
    queued = 0;
    truncated = false;
    cachedRows = null;
  };

  /** A new block ends any thinking still open in this message. */
  const startBlock = (index, id, kind, patch) => {
    for (const item of items) {
      if (item.kind === 'reasoning' && item.streaming && item.id.startsWith(`${active.key}#`)) change(item, { streaming: false });
    }
    if (!at(id)) append(id, kind, patch);
    active.blocks.set(index, id);
  };
  const upsertBlock = (index, id, kind, patch) => {
    const item = at(id);
    if (item) change(item, patch);
    else {
      append(id, kind, patch);
      active.blocks.set(index, id);
    }
  };
  const upsertTool = (callId, name, patch) => {
    const id = `tool:${callId}`;
    const item = at(id) || append(id, 'tool', { tool: { id: callId, name: '', phase: 'pending' }, output: '' });
    const { phase, ...rest } = patch(item);
    change(item, { ...rest, tool: { id: callId, name: string(name) ?? item.tool.name, phase: phase ?? item.tool.phase } });
    return id;
  };

  const messageStart = (seq, message) => {
    if (message.role === 'user') append(`m${seq}`, 'user', { ...userContent(message.content), timestamp: message.timestamp });
    else if (message.role === 'assistant') active = { key: `m${seq}`, blocks: new Map() };
    else if (message.role === 'compactionSummary' || message.role === 'branchSummary') notice(seq, '上下文已摘要');
    else if (message.role === 'custom' && message.display === true) notice(seq, userContent(message.content).text || '扩展消息');
  };

  const messageUpdate = (u) => {
    const index = u.contentIndex;
    if (!active || !Number.isInteger(index)) return;
    const id = active.blocks.get(index) ?? `${active.key}#${index}`;
    const kind = String(u.type).startsWith('thinking') ? 'reasoning' : 'assistant';
    switch (u.type) {
      case 'text_start':
      case 'thinking_start':
        startBlock(index, id, kind, { streaming: true });
        return;
      case 'text_delta':
      case 'thinking_delta': {
        const text = at(id)?.text ?? '';
        upsertBlock(index, id, kind, { streaming: true, text: text.length > MAX_TEXT ? text : clip(text + (u.delta ?? '')) });
        return;
      }
      case 'text_end':
      case 'thinking_end':
        upsertBlock(index, id, kind, { streaming: false, text: string(u.content) ? clip(u.content) : at(id)?.text ?? '' });
        return;
      case 'toolcall_start':
        if (string(u.id)) active.blocks.set(index, upsertTool(u.id, u.toolName, () => ({})));
        return;
      case 'toolcall_delta': {
        const item = at(id);
        if (item?.tool?.phase === 'pending') change(item, { args: clip((item.args ?? '') + (u.delta ?? '')) });
        return;
      }
      case 'toolcall_end': {
        const call = u.toolCall;
        if (string(call?.id)) active.blocks.set(index, upsertTool(call.id, call.name, (item) => ({ args: call.arguments ?? item.args })));
        return;
      }
      default:
    }
  };

  /** The final message is authoritative: its rows are rebuilt from its content. */
  const assistantEnd = (seq, message) => {
    active ??= { key: `m${seq}`, blocks: new Map() };
    const keep = new Set();
    (Array.isArray(message.content) ? message.content : []).forEach((block, index) => {
      const id = active.blocks.get(index) ?? `${active.key}#${index}`;
      if (block?.type === 'text' && String(block.text ?? '').trim()) {
        keep.add(id);
        upsertBlock(index, id, 'assistant', { text: clip(block.text), streaming: false });
      } else if (block?.type === 'thinking' && (String(block.thinking ?? '').trim() || block.redacted === true)) {
        keep.add(id);
        upsertBlock(index, id, 'reasoning', { text: clip(block.thinking ?? ''), streaming: false, redacted: block.redacted === true });
      } else if (block?.type === 'toolCall' && string(block.id)) {
        upsertTool(block.id, block.name, (item) => ({ args: block.arguments ?? item.args }));
      }
    });
    items = items.filter((item) => !item.id.startsWith(`${active.key}#`) || keep.has(item.id));
    cachedRows = null;
    active = null;
    if (message.stopReason === 'error') notice(seq, '模型返回了错误', message.errorMessage);
    else if (message.stopReason === 'aborted') notice(seq, '已停止');
    else if (message.stopReason === 'length') notice(seq, '回复达到输出上限被截断');
  };

  const messageEnd = (seq, message) => {
    if (message.role === 'assistant') assistantEnd(seq, message);
    else if (message.role === 'user') {
      const last = items.findLast((item) => item.kind === 'user');
      if (last && (message.timestamp === undefined || last.timestamp === message.timestamp)) change(last, userContent(message.content));
      else messageStart(seq, message);
    }
  };

  const reduce = (seq, e) => {
    switch (e.type) {
      case 'agent_start': running = true; return;
      case 'agent_settled':
        running = false;
        active = null;
        for (const item of items) {
          if (item.tool && !FINISHED.has(item.tool.phase)) change(item, { tool: { ...item.tool, phase: 'interrupted' } });
          else if (item.streaming) change(item, { streaming: false });
        }
        return;
      case 'message_start': messageStart(seq, e.message ?? {}); return;
      case 'message_update': messageUpdate(e.assistantMessageEvent ?? {}); return;
      case 'message_end': messageEnd(seq, e.message ?? {}); return;
      case 'tool_execution_start':
      case 'tool_execution_update':
        if (string(e.toolCallId)) {
          upsertTool(e.toolCallId, e.toolName, (item) => ({
            args: item.args ?? e.args,
            ...(e.partialResult ? { output: resultText(e.partialResult) } : {}),
            phase: FINISHED.has(item.tool.phase) ? item.tool.phase : 'running',
          }));
        }
        return;
      case 'tool_execution_end':
        if (string(e.toolCallId)) {
          upsertTool(e.toolCallId, e.toolName, (item) => ({
            output: e.result ? resultText(e.result) : item.output,
            phase: e.isError === true ? 'failed' : 'succeeded',
          }));
        }
        return;
      case 'queue_update': queued = (e.steering?.length ?? 0) + (e.followUp?.length ?? 0); return;
      case 'compaction_end':
        if (e.result) {
          const { tokensBefore: from, estimatedTokensAfter: to } = e.result;
          notice(seq, '上下文已压缩', Number.isFinite(from) && Number.isFinite(to) ? `${thousands(from)} → ${thousands(to)} tokens` : null);
        } else if (e.aborted !== true) notice(seq, '压缩失败', e.errorMessage);
        return;
      case 'auto_retry_end': if (e.success === false) notice(seq, '多次重试后仍然失败', e.finalError); return;
      case 'extension_ui_request':
        if (e.method === 'notify') notice(seq, string(e.message) ?? '扩展提示');
        else if (['confirm', 'select', 'input', 'editor'].includes(e.method)) {
          notice(seq, '扩展请求了确认', `「${string(e.title) ?? e.method}」需要在终端中作答，这里已安全取消。`);
        }
        return;
      case 'extension_error': notice(seq, '扩展出错', e.error); return;
      case 'session_reset': clear(); return;
      case 'response':
        if (isConfirmedNewSession(e)) clear();
        else if (e.command === 'get_state' && e.success === true && e.data) {
          if (e.data.isStreaming === true) running = true;
          session = {
            id: string(e.data.sessionId),
            name: string(e.data.sessionName),
            model: string(e.data.model?.name) ?? string(e.data.model?.id),
            thinking: string(e.data.thinkingLevel),
          };
        }
        return;
      default:
    }
  };

  const toRow = (item) => Object.freeze({
    id: item.id,
    kind: item.kind,
    text: item.tool ? JSON.stringify({ arguments: item.args, output: item.output }) : item.text,
    revision: item.revision,
    streaming: item.streaming,
    deferred: false,
    redacted: item.redacted,
    images: item.images,
    tool: item.tool,
  });

  return {
    get stream() { return stream; },
    get appliedSeq() { return appliedSeq; },
    get running() { return running; },
    get queued() { return queued; },
    get session() { return session; },
    /** The host, or the local row limit, dropped older records. */
    get truncated() { return truncated; },

    /** Another stream, or a reset one, replays from its start; the same one goes on after `appliedSeq`. */
    ready(payload) {
      if (payload.reset === true || payload.stream !== stream) {
        clear();
        stream = payload.stream;
        appliedSeq = 0;
        truncated = payload.history_truncated === true;
      }
      running = payload.running === true;
    },

    event(payload) {
      const seq = payload.seq ?? 0;
      if ((seq > 0 && seq <= appliedSeq) || !payload.event || typeof payload.event !== 'object') return;
      reduce(seq, payload.event);
      appliedSeq = Math.max(appliedSeq, seq);
    },

    rows() {
      cachedRows ??= Object.freeze(items.map((item) => (item.row ??= toRow(item))));
      return cachedRows;
    },
  };
}

/** A new session is confirmed only by a success that says it was not cancelled. */
export function isConfirmedNewSession(event) {
  return event?.type === 'response' && event.command === 'new_session' && event.success === true && event.data?.cancelled === false;
}

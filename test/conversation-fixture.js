// Stage 4 harness: a simulated host behind the conversation controller. No network, desktop shell or real clock.
// Contract: win:diff/conversation/{modules,native}, shared:conversation/{mode,window,stream,prompt}. Frame fields: core cef138af.
import assert from 'node:assert/strict';

/** A product module; while it is missing, each test that uses it fails with that reason, not the whole file. */
export const load = (path) => import(path).catch((error) => new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : function missing() { throw error; }) }));
const controller = await load('../src/core/conversation/controller.js');

export const REF = '/tmp/tmux-1000/s4\x1f%0', ROUTE = 'ws://192.168.7.20:9900/ws', TOKEN = 'synthetic-pairing-token';
export const WINDOWED = ['conversation_v1', 'conversation_window_v1'], BASIC = ['conversation_v1'];
/** One item as the host sends it. */
export const item = (id, order, summary = id, over = {}) => ({ id, revision: 1, order_key: order, kind: 'assistant', summary, body_state: 'complete', ...over });
export const texts = (rows) => rows.map((r) => r.text);
export const turn = () => new Promise(setImmediate);

export function fakeClock() {
  let now = 1_800_000_000_000, last = 0;
  const timers = new Map();
  const due = (limit) => [...timers].filter(([, x]) => x.at <= limit).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
  const clock = {
    now: () => now,
    setTimeout: (fn, ms = 0) => { timers.set(++last, { at: now + Math.max(0, ms || 0), fn }); return last; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  return {
    clock, pending: () => timers.size,
    /** Lets everything already due happen, including what it starts. */
    async settle() { for (let i = 0; i < 6; i++) { for (let n = due(now); n; n = due(now)) { timers.delete(n[0]); n[1].fn(); } await turn(); } },
    async advance(ms) {
      const end = now + ms;
      await this.settle();
      for (let n = due(end); n; n = due(end)) { now = Math.max(now, n[1].at); timers.delete(n[0]); n[1].fn(); await this.settle(); }
      now = end;
      await this.settle();
    },
  };
}
export const memory = () => { const m = new Map(); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } }; };

/** A picked file. arrayBuffer() is logged so that tests see when it is read into memory. */
export function picked(name, type = '', { size, bytes = [1, 2, 3], log = [] } = {}) {
  const f = new File([new Uint8Array(bytes)], name, { type });
  if (size !== undefined) Object.defineProperty(f, 'size', { value: size });
  f.arrayBuffer = async () => { log.push(['read', name]); return new Uint8Array(bytes).buffer; };
  return f;
}

/**
 * The controller and its simulated host.
 * r.sent: frames written; r.asked: history requests; r.answer(q): the page for one, or a throw with an error code.
 */
export function rig(t, { caps = WINDOWED, native = {}, activity = 'idle', eligible = true, name = '会话甲' } = {}) {
  const time = fakeClock(), sent = [], asked = [];
  let ids = 0;
  const conn = { route: ROUTE, token: TOKEN, capabilities: caps, epoch: 1 };
  const r = {
    ...time, sent, asked, conn, online: true, writable: true, changes: 0, storage: memory(), page: [item('a', 'k1', '第一行')],
    view: { view_id: 'view-1', source_epoch: 'src-1', snapshot_seq: 10, window_token: 'window-1', session_id: 'session-a', history_support: 'complete' },
    answer: () => r.pageOf(r.page),
    pageOf: (items, over = {}) => ({ view_id: r.view.view_id, source_epoch: r.view.source_epoch, snapshot_seq: r.view.snapshot_seq, items, has_more_before: false, has_more_after: false, history_support: 'complete', source_omitted: false, ...over }),
  };
  const nativeSide = {
    history: async ({ route, token, body }) => {
      const q = JSON.parse(body);
      asked.push({ route, token, body, q });
      return JSON.stringify({ request_id: q.request_id, ...await r.answer(q) });
    },
    upload: async () => assert.fail('no upload expected'),
    exportChoose: async () => assert.fail('no save panel expected'),
    exportDownload: async () => assert.fail('no download expected'),
    exportFinish: async () => assert.fail('nothing to finish'),
    ...native,
  };
  const c = r.c = new (controller.ConversationController)({
    ref: REF, native: nativeSide, storage: r.storage, clock: time.clock, newId: () => `id-${++ids}`, onChange: () => { r.changes++; },
    send: (type, payload) => { if (!r.online || !r.writable) return false; sent.push([type, JSON.parse(JSON.stringify(payload))]); return true; },
    connection: () => (r.online ? conn : null),
  });
  t.after(() => c.dispose());
  Object.assign(r, {
    state: () => c.getState(),
    of: (type) => sent.filter(([x]) => x === type).map(([, p]) => p),
    subscribes: () => r.of('conversation_subscribe'),
    /** conversation_command frames, all or of one command type. */
    commands: (type) => r.of('conversation_command').filter((p) => !type || p.command.type === type),
    /** Commands the user caused: reads of the session state and of catalogs are left out. */
    acts: () => r.commands().filter((p) => !/^get_|^list_|^fork_points$/.test(p.command.type)),
    async frame(type, payload) { c.frame(type, { ref: REF, ...payload }); await r.settle(); },
    ready: (mode = 'rpc', over = {}) => r.frame('conversation_ready', { stream: 'stream-1', head_seq: 0, reset: true, history_truncated: false, running: false, server_time_ms: 1, mode, ...over }),
    windowReady: (over = {}) => { const { view } = r; return r.frame('conversation_ready', { stream: '', head_seq: 0, reset: false, history_truncated: false, running: false, server_time_ms: 1, mode: 'rpc', history_mode: 'windowed', ...view, ...over }); },
    event: (event, over = {}) => r.frame('conversation_event', { event, ...over }),
    workerMode: (mode) => r.event({ type: 'worker_mode', mode }),
    respond: (command, { success = true, data, error, ...over } = {}) => r.event({ type: 'response', id: command.id, command: command.command.type, success, data, error }, over),
    update: (base, commit, over = {}) => r.frame('conversation_update', { view_id: r.view.view_id, source_epoch: r.view.source_epoch, base_seq: base, commit_seq: commit, upserts: [], removes: [], ...over }),
    live: (base, commit, running, queued = 0) => r.update(base, commit, { state: { running, queued, mode: 'rpc' } }),
    resync: (reason) => r.frame('conversation_resync', { view_id: r.view.view_id, source_epoch: r.view.source_epoch, reason }),
    activity: async (value) => { c.sessionState({ activity: value, eligible, name }); await r.settle(); },
    async do(fn) { fn(c); await r.settle(); },
    async drop() { r.online = false; c.disconnected(); await r.settle(); },
    async back() { r.online = true; conn.epoch++; c.connected(); await r.settle(); },
    /** Attached to the host; the worker has not answered yet. */
    async boot() {
      c.sessionState({ activity, eligible, name });
      c.start();
      await r.settle();
      if (!sent.length) { c.connected(); await r.settle(); }
      return r;
    },
    /** The conversation is on screen, its first page adopted and the session read. */
    async gui({ running = false } = {}) {
      await r.boot();
      await r.ready('rpc', { running });
      await r.do(() => c.requestMode('gui'));
      if (r.state().consent) await r.do(() => c.confirmMode(true)); // a record stream that runs asks first
      if (caps.includes('conversation_window_v1')) await r.windowReady({ running });
      await r.answerState();
      assert.equal(r.state().mode, 'gui', 'the conversation is on screen');
      assert.equal(r.state().phase, 'ready');
      return r;
    },
    async answerState(data = {}) {
      const ask = r.commands('get_state').at(-1);
      assert.ok(ask, 'the native session is asked for its state');
      await r.respond(ask, { data: { sessionId: r.view.session_id, sessionName: '会话甲', model: { id: 'model-a', name: '甲模型', provider: 'prov-a' }, thinkingLevel: 'high', isStreaming: false, ...data } });
    },
    /** The host replaces the window: a new view, optionally of another session. */
    async newView(n, over = {}) { r.view = { ...r.view, view_id: `view-${n}`, source_epoch: `src-${n}`, window_token: `window-${n}`, ...over }; await r.windowReady(); },
  });
  return r;
}

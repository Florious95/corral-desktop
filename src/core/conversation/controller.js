/*
 * One agent pane's structured conversation on one host connection. No UI, global clock or randomness here.
 *
 * - Windowed channel (hosts with `conversation_window_v1`): ready → initial HTTP page → live commits, each
 *   acknowledged only once adopted. An HTTP failure stays in this pane.
 * - Control channel: tells which mode the worker runs and carries `switch_mode`. A terminal-mode worker has
 *   no windowed view. On a host without windows the same channel is the plain stream: the whole view.
 *
 * What the pane shows follows the mode the worker confirms, never the wish to switch. Every request is
 * written once: an unknown outcome is reported, not retried.
 */

import { createTranscript } from './transcript.js';
import { createPlainStream, isConfirmedNewSession } from './plainStream.js';
import { parseInfoCard } from './cards.js';
import { createInteractions } from './interactions.js';
import { refusalText } from './verdict.js';
import { skillPreviewName } from './skillInvocation.js';

const REQUEST_MS = 15_000;
const SWITCH_MS = 45_000;
const CATALOG_MS = 45_000;
const SLASH_MS = 6_000;
const OPERATION_MS = 155_000;
const NOTICE_MS = 6_000;
const RECOVERY_WINDOW_MS = 60_000;
const MAX_RECOVERIES = 3;
const MAX_BUFFERED = 128;
const MAX_BODY_CHUNKS = 256;
const MAX_BODY_BYTES = 8 << 20;
const MAX_COMMAND_BYTES = 16 << 10;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 20 << 20;
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
const IMAGE_REFUSED = '这种智能体不接受图片，未添加';
const RUN_STARTED = '会话已开始运行，消息未发送；草稿和附件已保留';
const imageFile = (file) => /^image\//i.test(file.type) || /\.(?:jpe?g|png|gif|webp|bmp|svg|avif|heic|tiff?)$/i.test(file.name);

// File.type and the extension may both be wrong. Read only the signatures of Pi's four input formats.
async function containsImage(files) {
  if (files.some(imageFile)) return true;
  for (const file of files) {
    if (!(file.size > 0) || file.size > MAX_ATTACHMENT_BYTES) continue;
    const bytes = new Uint8Array(await (file.slice?.(0, 12) ?? file).arrayBuffer()).subarray(0, 12);
    const head = String.fromCharCode(...bytes);
    if (/^(?:\xff\xd8\xff|\x89PNG\r\n\x1a\n|GIF8[79]a|RIFF[\s\S]{4}WEBP)/.test(head)) return true;
  }
  return false;
}

/** Failures after which only a new subscription helps. */
const VIEW_LOST = new Set(['stale_view', 'source_unavailable', 'cursor_expired']);
const QUERIES = { history: 'list_sessions', fork: 'fork_points' };
const MUTATIONS = {
  history: 'resume_session', new: 'new_session', fork: 'fork_session', clone: 'clone_session', rename: 'rename_session', compact: 'compact',
};
const CHANGES_SESSION = new Set(['history', 'new', 'fork', 'clone']);
const TYPED_ACTIONS = { '/compact': 'compact', '/new': 'new', '/clear': 'new' };
const UNCONFIRMED = '发送结果未确认，草稿保留；请核对会话后再发送';
const TERMINAL_ONLY = '此命令只能在终端中使用';
const HOST_TERMINAL_ONLY = '请切回终端使用';
const SLASH_STALE = '会话已变化，请重新输入 /';
const SLASH_BUSY = '主机正忙，请稍后重新输入 /';
const SLASH_REASONS = {
  provider_not_supported: '这种 Agent 没有可读取的命令目录',
  catalog_ref_unavailable: SLASH_STALE,
  catalog_identity_changed: SLASH_STALE,
  catalog_timeout: SLASH_BUSY,
  catalog_busy: SLASH_BUSY,
};
/** Refusals the host gives before it touches the process in the pane. */
const PROCESS_KEPT = new Set(['busy', 'separate_store', 'switch_in_progress', 'adapter_disabled', 'directory_untrusted',
  'session_not_persisted', 'session_unknown', 'flag_not_carried', 'identity_changed']);

const utf8Length = (text) => new TextEncoder().encode(text).length;
const text = (value) => (typeof value === 'string' && value !== '' ? value : null);
const isToken = (value) => typeof value === 'string' && value !== '' && utf8Length(value) <= 128 && !/[\s\p{Cc}]/u.test(value);
const validPath = (path) => typeof path === 'string' && path.startsWith('/') && utf8Length(path) <= 4096 && !/\p{Cc}/u.test(path);
const quotePath = (path) => `'${path.replaceAll("'", "'\\''")}'`;
const isCommandName = (name) => typeof name === 'string' && name !== '' && utf8Length(name) <= 256 && !/[\s\p{Cc}]/u.test(name);
const isBusy = (data) => data?.reason_code !== 'session_unknown' && (data?.busy === true || data?.reason_code === 'busy');
const slashReason = (code) => (Object.hasOwn(SLASH_REASONS, code ?? '') ? SLASH_REASONS[code] : '暂时读不到主机命令');
const emptyCatalog = () => ({ models: [], levels: [], commands: [], partial: false, errors: {}, pending: null, status: '', commandStatus: '' });
const noAgent = () => ({ id: null, name: null, model: null, modelId: null, modelProvider: null, thinking: null });
const emptyDraft = () => ({ text: '', attachments: [], unconfirmed: false });
const oneLine = (value) => text(value)?.replace(/\s+/g, ' ').trim();
function preview(value) {
  if (!text(value)) return null;
  const name = skillPreviewName(value);
  return oneLine(name ? '/skill:' + name : value);
}

/** Drafts live in memory by native session, shared by every pane of one storage; nothing is written to it. */
const draftsByStorage = new WeakMap();
function draftsOf(storage) {
  if (!storage || typeof storage !== 'object') return new Map();
  if (!draftsByStorage.has(storage)) draftsByStorage.set(storage, new Map());
  return draftsByStorage.get(storage);
}

/** `next`, or `previous` when nothing in it changed; frozen either way. */
function settle(previous, next) {
  if (Object.is(previous, next) || next === null || typeof next !== 'object' || Object.isFrozen(next)) return next;
  const isArray = Array.isArray(next);
  let same = previous !== null && typeof previous === 'object' && Array.isArray(previous) === isArray
    && Object.keys(previous).length === Object.keys(next).length;
  for (const key of Object.keys(next)) {
    next[key] = settle(previous?.[key], next[key]);
    if (same && !Object.is(previous[key], next[key])) same = false;
  }
  return same ? previous : Object.freeze(next);
}

export class ConversationController {
  /**
   * @param {Object} opts
   * @param {string} opts.ref the pane's session reference on its host
   * @param {(type:string,payload:Object)=>boolean} opts.send whether the frame was written
   * @param {()=>{route:string,token:string,capabilities:string[],epoch:number}|null} opts.connection
   * @param {Object} opts.native history, upload, exportChoose, exportDownload, exportFinish
   * @param {Object} [opts.storage] scope drafts are shared in
   * @param {{now:()=>number,setTimeout:Function,clearTimeout:Function}} opts.clock
   * @param {()=>string} opts.newId
   * @param {()=>number|null} [opts.requestSlash] asks the host for this session's commands; the request number
   * @param {'gui'|'terminal'} [opts.initialMode] 'gui' for a session just created in its conversation
   * @param {()=>void} [opts.onChange] once per burst of changes; read getState()
   */
  constructor({ ref, send, connection, native, storage, clock, newId, requestSlash = null, initialMode = 'terminal', onChange = () => {} }) {
    this.ref = ref;
    this.write = send;
    this.connection = connection;
    this.native = native;
    this.clock = clock;
    this.newId = newId;
    this.requestSlash = requestSlash;
    this.onChange = onChange;
    this.drafts = draftsOf(storage);

    this.link = null; // { route, token, windowed, slash, epoch } while connected
    this.disposed = false;
    this.name = '';
    this.isPi = true;
    this.hostWorking = false;
    this.eligible = true;

    this.lane = 'control'; // 'control' | 'windowed'
    this.workerMode = initialMode === 'gui' ? 'rpc' : null; // 'rpc' | 'tui' once the worker (or its creation) said so
    this.terminalRun = 0; // counts replacements of the pane's process: each ended its terminal stream
    this.switchId = null; // the switch whose outcome is still owed, also after the view ended
    this.guiChosen = initialMode === 'gui';
    this.managed = false;
    this.unavailable = false;
    this.phase = 'connecting';
    this.error = null;
    this.switching = null; // { target, force, awaiting, id, accept, store }: `store` asks about a separate conversation
    this.parity = null; // the host's own verdict, never inferred
    this.separateStore = false;
    this.switchVerdict = false; // the verdict came with a switch; the next ready may leave it out
    this.controlProbed = false;
    this.recoveries = [];
    this.controlRecoveries = [];

    this.view = null; // windowed: { viewId, sourceEpoch, sessionId, token, transcript }
    this.retiredView = null;
    this.refreshing = false; // a session change was confirmed; its new view is on the way
    this.staleRows = Object.freeze([]);
    this.shownRows = new WeakMap(); // a row, or a list of them → the same with cards
    this.plain = createPlainStream();
    this.live = null; // { running, queued }
    this.olderState = 'complete';
    this.bodyQueue = [];
    this.bodyLoading = null;
    this.bodyErrors = new Map(); // row id → { revision, code }
    this.pendingApplied = null;

    this.agent = noAgent();
    this.stateId = null;
    this.settingsStateId = null;

    this.draft = emptyDraft();
    this.draftSession = null;
    this.draftRevision = 0;
    this.files = new Map(); // attachment id → { file, path }
    this.checkingFiles = 0;
    this.composing = false;
    this.prompt = null; // { id, text, revision, attachments, submitted }
    this.abort = null;

    this.interactions = createInteractions({ now: () => clock.now() });
    this.replies = new Map(); // command id → question id

    this.notice = null;
    this.catalog = emptyCatalog();
    this.slashId = null; // the command list on its way
    this.requests = new Map(); // command id → { kind, scope }
    this.action = null; // { kind, phase, status, choices, needsForce }
    this.forceValue = null; // the choice `needsForce` asks about
    this.opened = null; // the session and connection the action panel belongs to
    this.pending = null; // { id, command, kind, origin, read? } or a mutation with { target, draft }
    this.actionFailure = 0;
    this.exporting = null; // { ticket, saving }
    this.usage = null;
    this.usageId = null;

    this.timers = new Map(); // name → handle
    this.snapshot = null;
    this.dirty = true;
    this.notifying = false;
  }

  // ---- lifecycle ----

  start() { this.connected(); }

  /** The host link is up (again). A new link invalidates every view and pending request of the old one. */
  connected() {
    const link = this.connection();
    if (this.disposed || (this.link && this.link.epoch === link?.epoch)) return;
    if (this.link) this.disconnected();
    if (!link?.capabilities?.includes('conversation_v1')) {
      if (link) this.#fail('unavailable', 'unavailable');
      return;
    }
    this.link = {
      route: link.route,
      token: link.token,
      epoch: link.epoch,
      windowed: link.capabilities.includes('conversation_window_v1'),
      slash: this.requestSlash !== null && link.capabilities.includes('slash_commands_v1'),
    };
    this.recoveries = [];
    this.controlRecoveries = [];
    this.controlProbed = false;
    this.unavailable = !this.eligible;
    this.refreshing = false;
    this.retiredView = null;
    this.phase = 'connecting';
    this.error = null;
    if (this.eligible) this.#subscribe(this.guiChosen ? 'windowed' : 'control');
    this.#changed();
  }

  disconnected() {
    if (!this.link) return;
    this.#invalidateCatalog();
    this.#invalidateInput();
    this.#invalidateAction('连接已断开，操作结果未确认；不会自动重试');
    this.#invalidateUsage('连接已断开，请重连后重新打开用量面板');
    // Its outcome is unknown now; the next connection reports the worker's actual mode.
    if (this.switching) this.#finishSwitch(this.switching.id ? '切换结果未确认，已按主机当前模式显示' : null);
    this.#keepRows();
    this.view = null;
    this.link = null;
    this.switchId = null;
    this.stateId = null;
    this.settingsStateId = null;
    for (const name of ['recover', 'recoverControl']) this.#clearTimer(name);
    this.phase = 'reconnecting';
    this.error = 'network';
    this.#changed();
  }

  dispose() {
    if (this.disposed) return;
    this.#invalidateInput();
    this.#invalidateAction('会话已关闭，操作结果未确认');
    this.#saveDraft();
    if (this.link) this.write('conversation_unsubscribe', { ref: this.ref });
    for (const name of [...this.timers.keys()]) this.#clearTimer(name);
    this.link = null;
    this.view = null;
    this.disposed = true;
  }

  /** What the host's session list says about this session. */
  sessionState({ activity, eligible, name, provider }) {
    const isPi = !provider || provider.toLowerCase() === 'pi';
    if (this.isPi && !isPi && this.prompt && !this.prompt.submitted) {
      this.#finishPrompt('智能体已改变，消息未发送；草稿和附件已保留', false);
    }
    this.isPi = isPi;
    this.hostWorking = activity === 'working';
    if (typeof name === 'string') this.name = name;
    if (eligible !== undefined && eligible !== this.eligible) {
      this.eligible = eligible;
      if (!eligible) this.#end('unavailable');
      else if (this.link) {
        this.unavailable = false;
        this.controlProbed = false;
        this.phase = 'connecting';
        this.error = null;
        this.#subscribe('control');
      }
    }
    this.#changed();
  }

  // ---- frames ----

  frame(type, payload) {
    if (this.disposed || !this.link || payload?.ref !== this.ref) return;
    if (type === 'conversation_event' && payload.event?.type === 'response' && payload.event.id === this.switchId) this.#switchAnswered(payload.event);
    if (this.unavailable) return;
    switch (type) {
      case 'conversation_ready':
        if (payload.history_mode === 'windowed') this.#windowReady(payload);
        else this.#controlOpened(payload);
        break;
      case 'conversation_update': this.#update(payload); break;
      case 'conversation_event': this.#event(payload); break;
      case 'conversation_resync': this.#resync(payload); break;
      case 'conversation_closed': this.#closed(payload.reason); break;
      case 'slash_commands_result': this.#slashResult(payload); break;
      default: return;
    }
    this.#changed();
  }

  #windowReady(p) {
    if (!text(p.session_id) || !text(p.view_id) || !text(p.source_epoch) || !text(p.window_token)
      || !text(p.history_support) || !Number.isInteger(p.snapshot_seq)) {
      this.#recover('malformed');
      return;
    }
    if (this.view?.viewId === p.view_id && this.view.sourceEpoch === p.source_epoch && this.view.sessionId === p.session_id) return;
    this.#invalidateUsage('会话视图已改变，请关闭后重新打开用量面板');
    this.#invalidateCatalog();
    this.#invalidateInput();
    this.refreshing = false;
    this.retiredView = null;
    this.#keepRows();
    if (this.draftSession !== p.session_id) {
      this.staleRows = Object.freeze([]);
      this.agent = noAgent();
      this.#adoptDraft(p.session_id);
    }
    this.#adoptVerdict(p);
    this.lane = 'windowed';
    this.managed = true;
    this.controlProbed = false;
    this.#setWorkerMode(p.mode === 'tui' ? 'tui' : 'rpc');
    if (this.workerMode === 'tui') this.guiChosen = false;
    if (this.switching?.target === 'gui' && !this.switching.awaiting) {
      this.guiChosen = this.workerMode === 'rpc';
      this.#finishSwitch(null);
    }
    this.view = {
      viewId: p.view_id,
      sourceEpoch: p.source_epoch,
      sessionId: p.session_id,
      token: p.window_token,
      transcript: createTranscript({ viewId: p.view_id, sourceEpoch: p.source_epoch, snapshotSeq: p.snapshot_seq }),
    };
    this.live = { running: p.running === true, queued: 0 };
    this.olderState = 'complete';
    this.bodyQueue = [];
    this.bodyLoading = null;
    this.bodyErrors.clear();
    this.#loadInitial();
    this.#readNativeState();
  }

  /** The worker's own statement of the pane's mode. */
  #controlOpened(p) {
    if (!text(p.stream)) return;
    const mode = p.mode === 'tui' ? 'tui' : 'rpc';
    this.#adoptVerdict(p);
    this.managed = true;
    this.lane = 'control';
    this.#setWorkerMode(mode);
    this.phase = 'ready';
    this.error = null;
    if (!this.link.windowed) {
      if (this.plain.stream !== null && (p.reset === true || p.stream !== this.plain.stream)) this.#invalidateInput();
      this.plain.ready(p);
      this.refreshing = false;
      this.live = { running: this.plain.running, queued: this.plain.queued };
      if (mode === 'tui') this.guiChosen = false;
      else if (this.#guiApproved()) this.guiChosen = true;
      if (this.switching && !this.switching.awaiting && (this.switching.target === 'terminal') === (mode === 'tui')) this.#finishSwitch(null);
      this.#readNativeState();
      return;
    }
    if (mode === 'rpc') {
      const pending = this.switching;
      if (pending?.target === 'terminal' && pending.id) {
        // The refusal of an unforced switch went to the retired view: a running worker means it was refused.
        if (p.running === true && !pending.force) this.#askConsent();
        // Otherwise the worker reports the terminal once it runs; this ready confirms nothing.
        return;
      }
      if (this.#guiApproved()) this.guiChosen = true;
      if (this.guiChosen) this.#subscribe('windowed');
      return;
    }
    this.guiChosen = false;
    if (this.switching?.target === 'terminal') this.#finishSwitch(null);
  }

  /** Whether the GUI and the terminal are the same command line, from a ready frame or a switch's answer. */
  #adoptVerdict({ parity, separate_store: separate }) {
    if (parity !== undefined || !this.switchVerdict) this.parity = ['same', 'refused'].includes(parity?.state) ? { ...parity } : null;
    if (separate !== undefined || !this.switchVerdict) this.separateStore = separate === true;
    this.switchVerdict = false;
  }

  #update(p) {
    const view = this.view;
    if (!view || p.view_id === this.retiredView) return;
    const result = view.transcript.applyUpdate(p);
    if (result === 'ignored') return;
    if (result === 'gap' || view.transcript.buffered > MAX_BUFFERED) {
      this.#recover(result === 'gap' ? 'gap' : 'credit_exhausted');
      return;
    }
    if (p.state) this.#adoptLive({ running: p.state.running === true, queued: p.state.queued ?? 0 });
    if (result !== 'applied') return;
    this.#acknowledge();
    for (const item of p.upserts ?? []) {
      if (item?.body_state === 'deferred' && view.transcript.hasBody(item.id) && !this.bodyQueue.includes(item.id)) this.bodyQueue.push(item.id);
    }
    this.#pumpBodies();
  }

  #event(p) {
    const event = p.event;
    if (!event || typeof event !== 'object') return;
    this.#question(p, event);
    if (!this.link.windowed) {
      if (p.seq > 0 && p.seq <= this.plain.appliedSeq) return; // replayed
      this.plain.event(p);
      this.#adoptLive({ running: this.plain.running, queued: this.plain.queued });
      if (isConfirmedNewSession(event) || event.type === 'session_reset') {
        this.#dropQuestions();
        if (this.link.slash) this.#adoptCommands([], SLASH_STALE);
        this.#readNativeState();
      }
    }
    if (event.type === 'response' && typeof event.id === 'string') {
      const foreign = this.#foreign(p);
      // The receipt of a session change arrives after its view was retired; its id alone identifies it.
      if (event.id === this.pending?.id) {
        if (this.pending.read) this.#pageResponse(event, p);
        else this.#actionResponse(event);
        this.#resumeView();
      } else if (event.id === this.switching?.id) this.#switchResponse(event);
      else if (this.replies.has(event.id)) this.#replyResponse(event);
      else if (foreign) return;
      else if (this.requests.has(event.id)) this.#catalogResponse(event);
      else if (event.id === this.prompt?.id) this.#promptResponse(event);
      else if (event.id === this.abort) this.#abortResponse(event);
      else if (event.id === this.usageId) this.#usageResponse(event);
      else if (event.id === this.stateId) this.#stateResponse(event);
    } else if (event.type === 'worker_mode') this.#workerModeChanged(event.mode === 'tui' ? 'tui' : 'rpc');
  }

  #foreign(p) {
    return Boolean((p.view_id && p.view_id !== this.view?.viewId) || (p.source_epoch && p.source_epoch !== this.view?.sourceEpoch));
  }

  #resync(p) {
    if (!this.view || p.view_id !== this.view.viewId || p.view_id === this.retiredView) return;
    // A switch to the terminal retires the windowed view; the control channel reports the new mode.
    if (this.switching?.target === 'terminal' && this.switching.id) {
      this.#subscribe('control');
      return;
    }
    if (p.reason !== 'source_changed') {
      this.#recover(text(p.reason) ?? 'lost');
      return;
    }
    this.#invalidateCatalog();
    this.#invalidateInput();
    this.#invalidateUsage('会话来源已改变，请在恢复后重新打开用量面板');
    this.#sourceChanged();
  }

  /** The view is gone for good. Our own session change retires it before it is done: its receipt comes first. */
  #sourceChanged() {
    this.#keepRows();
    this.retiredView = this.view?.viewId ?? this.retiredView;
    this.phase = 'reconnecting';
    this.error = 'source_changed';
    this.#refreshView();
  }

  #resumeView() {
    if (this.link && this.phase === 'reconnecting' && this.error === 'source_changed') this.#refreshView();
  }

  #closed(reason) {
    this.#invalidateCatalog();
    this.#invalidateInput();
    this.#invalidateUsage('会话连接已结束，暂时无法读取用量');
    if (reason === 'lost') {
      if (this.lane === 'windowed') {
        if (this.pending && CHANGES_SESSION.has(this.pending.kind)) this.#sourceChanged();
        else this.#recover('lost');
        return;
      }
      if (this.#admit('controlRecoveries')) {
        if (!this.link.windowed) {
          this.phase = 'reconnecting';
          this.error = 'lost';
        }
        this.#timer('recoverControl', 800, () => { if (this.lane === 'control' && !this.unavailable) this.#subscribe('control'); });
        return;
      }
    } else {
      this.#invalidateAction('会话连接已结束，操作结果未确认');
      // A worker in its terminal has no windowed view: ask the worker itself before giving up.
      if (this.lane === 'windowed' && (this.switching?.target === 'terminal' || !this.controlProbed)) {
        this.controlProbed = true;
        this.#subscribe('control');
        return;
      }
    }
    this.#end(text(reason) ?? 'unavailable');
  }

  /** Nothing can attach any more: the pane is a plain terminal. */
  #end(reason) {
    this.#invalidateAction('会话连接已结束，操作结果未确认');
    this.#invalidateCatalog();
    this.#invalidateInput();
    this.#invalidateUsage('会话连接已结束，暂时无法读取用量');
    if (this.switching) this.#finishSwitch(null);
    for (const name of ['recover', 'recoverControl']) this.#clearTimer(name);
    this.#adoptVerdict({});
    this.managed = false;
    this.unavailable = true;
    this.guiChosen = false;
    this.workerMode = null;
    this.view = null;
    this.#fail('unavailable', reason);
  }

  // ---- subscription and recovery ----

  #subscribe(lane) {
    if (!this.link) return;
    this.#dropQuestions(); // the host asks again on the new subscription
    this.lane = this.link.windowed ? lane : 'control';
    for (const name of ['recover', 'recoverControl']) this.#clearTimer(name);
    if (this.phase !== 'reconnecting') this.phase = 'connecting';
    const payload = { ref: this.ref };
    if (this.lane === 'windowed') payload.history_mode = 'windowed';
    else if (!this.link.windowed) {
      if (this.plain.stream !== null) Object.assign(payload, { stream: this.plain.stream, after_seq: this.plain.appliedSeq });
    } else if (this.view) {
      this.#keepRows();
      this.retiredView = this.view.viewId; // the control channel takes the place of the window
    }
    if (!this.write('conversation_subscribe', payload)) {
      this.phase = 'reconnecting';
      this.error = 'network';
    }
  }

  /** At most three automatic recoveries a minute. */
  #admit(kind) {
    const now = this.clock.now();
    this[kind] = this[kind].filter((at) => now - at < RECOVERY_WINDOW_MS);
    if (this[kind].length >= MAX_RECOVERIES) return false;
    this[kind].push(now);
    return true;
  }

  #recover(reason) {
    this.#invalidateInput();
    this.#invalidateCatalog();
    this.#invalidateUsage('会话正在重新连接，请关闭后重新打开用量面板');
    this.#keepRows();
    this.retiredView = this.view?.viewId ?? this.retiredView;
    this.pendingApplied = null;
    if (!this.#admit('recoveries')) {
      this.#fail('failed', reason);
      return;
    }
    this.phase = 'reconnecting';
    this.error = reason;
    this.#timer('recover', reason === 'lost' ? 800 : 150, () => {
      if (this.phase === 'reconnecting') this.#subscribe('windowed');
      this.#changed();
    });
  }

  /** A confirmed session change replaces its view on purpose: not a network recovery. */
  #refreshView() {
    if (this.refreshing || (this.pending && !this.pending.target)) return;
    this.refreshing = true;
    this.#subscribe('windowed');
  }

  retry() {
    if (this.phase !== 'failed' || !this.link) return;
    if (this.view && this.view.viewId !== this.retiredView && !this.view.transcript.adopted) this.#loadInitial();
    else {
      this.recoveries = [];
      this.#recover('retry');
    }
    this.#changed();
  }

  #fail(phase, error) {
    this.phase = phase;
    this.error = error;
    this.#changed();
  }

  // ---- history ----

  async #fetchHistory(op, cursor, bodyRef) {
    const { viewId } = this.view;
    const requestId = `${op}-${this.newId()}`;
    const request = { ref: this.ref, view_id: viewId, request_id: requestId, op, cursor, ...(bodyRef ? { body_ref: bodyRef } : {}) };
    const response = await this.native.history({ route: this.link.route, token: this.link.token, body: JSON.stringify(request) });
    let page;
    try { page = typeof response === 'string' ? JSON.parse(response) : response; } catch { throw new Error('malformed'); }
    if (page?.request_id !== requestId || page.view_id !== viewId) throw new Error('stale_view');
    return page;
  }

  #current(view) { return !this.disposed && this.view === view && this.retiredView !== view.viewId; }

  async #loadInitial() {
    const view = this.view;
    this.phase = 'loading';
    this.error = null;
    this.#changed();
    try {
      const page = await this.#fetchHistory('initial', view.token);
      if (!this.#current(view)) return;
      if (!view.transcript.adoptInitial(page)) throw new Error('stale_view');
      if (view.transcript.appliedSeq > page.snapshot_seq) this.#acknowledge();
      this.phase = 'ready';
      this.olderState = this.#olderOf(view.transcript);
    } catch (err) {
      if (!this.#current(view)) return;
      const code = err?.message || 'network';
      if (VIEW_LOST.has(code)) this.#recover(code);
      else this.#fail('failed', code);
    }
    this.#changed();
  }

  #olderOf(transcript) {
    if (transcript.truncated) return 'limit';
    if (transcript.hasOlder) return 'available';
    return transcript.partial ? 'partial' : 'complete';
  }

  async loadOlder() {
    const view = this.view;
    if (!view?.transcript.hasOlder || !this.#current(view) || this.olderState === 'loading' || !this.link) return;
    this.olderState = 'loading';
    this.#changed();
    try {
      const page = await this.#fetchHistory('before', view.transcript.beforeCursor);
      if (!this.#current(view)) return;
      view.transcript.adoptOlder(page);
      this.olderState = this.#olderOf(view.transcript);
    } catch (err) {
      if (!this.#current(view)) return;
      const code = err?.message || 'network';
      this.olderState = 'failed';
      if (VIEW_LOST.has(code)) this.#recover(code);
    }
    this.#changed();
  }

  /** Fetches the full text of a row that shows only its summary. */
  loadBody(rowId) {
    this.bodyErrors.delete(rowId);
    if (this.bodyLoading !== rowId && !this.bodyQueue.includes(rowId)) this.bodyQueue.push(rowId);
    this.#pumpBodies();
  }

  async #pumpBodies() {
    const view = this.view;
    if (this.bodyLoading || !view?.transcript.adopted || !this.#current(view) || !this.link) return;
    let item;
    while (!item && this.bodyQueue.length > 0) {
      const next = view.transcript.item(this.bodyQueue.shift());
      if (next?.body_ref && next.body_state === 'deferred' && view.transcript.rows().find((row) => row.id === next.id)?.deferred) item = next;
    }
    if (!item) return;
    this.bodyLoading = item.id;
    this.#changed();
    let body = '';
    let failure = 'too_large';
    try {
      let cursor = view.token;
      for (let chunk = 0; chunk < MAX_BODY_CHUNKS && body.length <= MAX_BODY_BYTES; chunk += 1) {
        const page = await this.#fetchHistory('body', cursor, item.body_ref);
        if (!this.#current(view)) return;
        if (page.body_ref && page.body_ref !== item.body_ref) throw new Error('stale_view');
        body += page.body ?? '';
        if (page.body_complete === true) {
          failure = null;
          break;
        }
        if (!text(page.body_cursor)) break;
        cursor = page.body_cursor;
      }
    } catch (err) { failure = err?.message || 'network'; }
    if (!this.#current(view)) return;
    this.bodyLoading = null;
    if (failure === null && !view.transcript.storeBody(item.id, item.revision, body)) failure = 'too_large';
    if (failure === null) {
      // The row grew while its text was on the way.
      if (view.transcript.item(item.id).revision > item.revision && !this.bodyQueue.includes(item.id)) this.bodyQueue.push(item.id);
    } else if (VIEW_LOST.has(failure)) this.#recover(failure);
    else this.bodyErrors.set(item.id, { revision: item.revision, code: failure });
    this.#changed();
    this.#pumpBodies();
  }

  /** Cumulative: one acknowledgement per turn of the event loop, for the newest adopted commit. */
  #acknowledge() {
    const scheduled = this.pendingApplied !== null;
    this.pendingApplied = this.view;
    if (scheduled) return;
    Promise.resolve().then(() => {
      const view = this.pendingApplied;
      this.pendingApplied = null;
      if (!view || !this.#current(view) || !this.link) return;
      this.write('conversation_applied', { ref: this.ref, view_id: view.viewId, source_epoch: view.sourceEpoch, commit_seq: view.transcript.appliedSeq });
    });
  }

  #keepRows() {
    if (this.view?.transcript.adopted) this.staleRows = this.#cardRows(this.view.transcript);
  }

  /** The rows of a transcript or a plain stream with their cards, which only windowed history has. */
  #cardRows(source) {
    const shown = (key, make) => {
      if (!this.shownRows.has(key)) this.shownRows.set(key, Object.freeze(make()));
      return this.shownRows.get(key);
    };
    const rows = source.rows();
    return shown(rows, () => rows.map((row) => shown(row, () => {
      const { card, card_omitted: omitted } = source.item?.(row.id) ?? {};
      return { ...row, card: card && omitted !== true ? parseInfoCard(card) : null };
    })));
  }

  #rows() {
    if (this.link ? !this.link.windowed : this.plain.stream !== null) return this.#cardRows(this.plain);
    return this.view?.transcript.adopted ? this.#cardRows(this.view.transcript) : this.staleRows;
  }

  // ---- terminal ↔ conversation ----

  get #presents() { return this.guiChosen && !this.unavailable && this.workerMode === 'rpc'; }
  get #working() { return this.hostWorking || (this.link?.windowed === false && this.live?.running === true); }
  #guiApproved() { return this.switching?.target === 'gui' && !this.switching.awaiting; }

  /** @param {'gui'|'terminal'} mode only a user's choice calls this */
  requestMode(mode) {
    if (this.switching || this.unavailable || !this.link || mode === (this.#presents ? 'gui' : 'terminal')) return;
    if (this.composing) {
      this.#notify('请先完成输入法组字，再切换模式', NOTICE_MS);
      return;
    }
    if (this.prompt || this.abort || this.#busy || this.#settingsPending) {
      this.#notify('请等待发送、停止或会话操作确认，再切换模式', NOTICE_MS);
      return;
    }
    const viewOnly = mode === 'gui' && this.workerMode === 'rpc';
    // A switch is written on the channel that will hear about it.
    const attached = this.managed && (!this.link.windowed || mode === 'gui' ? this.lane === 'control' && this.phase === 'ready' : this.lane === 'windowed' && this.view !== null && this.view.viewId !== this.retiredView);
    if (!attached) {
      this.#notify('会话尚未就绪，请稍后再切换', NOTICE_MS);
      return;
    }
    this.closeAction();
    this.closeUsage();
    this.notice = null;
    if (mode === 'gui' && this.#working) this.switching = { target: mode, force: false, awaiting: true, id: null };
    else if (viewOnly) this.#chooseGui();
    else {
      this.switching = { target: mode, force: false, awaiting: false, id: null };
      this.#sendSwitch();
    }
    this.#changed();
  }

  /** The answer to `consent`. */
  confirmMode(accepted) {
    const pending = this.switching;
    if (!pending?.awaiting || pending.store) return;
    if (!accepted) {
      this.#declineSwitch();
    } else if (pending.target === 'gui' && this.workerMode === 'rpc') {
      this.#finishSwitch(null);
      this.#chooseGui();
    } else {
      this.switching = { target: pending.target, force: true, awaiting: false, id: null, accept: pending.accept };
      this.#sendSwitch();
    }
    this.#changed();
  }

  /** The answer to `newConversationConsent`; it says nothing about interrupting a running task. */
  acceptNewConversation(accepted) {
    const pending = this.switching;
    if (!pending?.store) return;
    if (accepted) {
      this.switching = { target: pending.target, force: pending.force, awaiting: false, id: null, accept: true };
      this.#sendSwitch();
    } else this.#declineSwitch();
    this.#changed();
  }

  #declineSwitch() {
    this.#finishSwitch(null);
    // A refused switch may have left only the control channel; go back to the live view.
    if (this.guiChosen && this.link?.windowed && this.lane === 'control' && this.workerMode === 'rpc') this.#subscribe('windowed');
  }

  #chooseGui() {
    this.guiChosen = true;
    if (this.link?.windowed && this.lane === 'control') this.#subscribe('windowed');
  }

  /** @param {string} [reason] why the host refused; it may do more than stop a task (a new session, say) */
  #askConsent(reason = null) {
    this.#clearTimer('switch');
    this.switching = { ...this.switching, awaiting: true, id: null, reason };
  }

  #sendSwitch() {
    const id = `mode-${this.newId()}`;
    this.switching.id = id;
    this.switchId = id;
    const { target, force, accept } = this.switching;
    const command = { type: 'switch_mode', mode: target === 'terminal' ? 'tui' : 'rpc', force };
    if (accept) command.accept_new_conversation = true;
    if (!this.#command(id, command)) {
      this.#finishSwitch('切换请求未能发送');
      return;
    }
    this.#timer('switch', SWITCH_MS, () => {
      this.#finishSwitch('切换结果未确认，正在核实当前模式…');
      this.#subscribe('control');
    });
  }

  #switchResponse(event) {
    const { target, force, accept } = this.switching;
    if (event.success !== true) {
      if (isBusy(event.data) && !force) this.#askConsent(text(event.error)?.slice(0, 240));
      else if (event.data?.reason_code === 'separate_store' && !accept) {
        this.#askConsent();
        this.switching.store = true;
      } else this.#finishSwitch(refusalText(event.data, event.error));
      return;
    }
    this.#adoptVerdict({ parity: event.data?.parity, separate_store: event.data?.separate_store });
    this.switchVerdict = true;
    const mode = (event.data?.mode ?? (target === 'terminal' ? 'tui' : 'rpc')) === 'tui' ? 'tui' : 'rpc';
    if (!this.link.windowed) {
      if (mode !== this.workerMode) this.#modeInvalidates();
      this.#setWorkerMode(mode);
      this.guiChosen = mode === 'rpc' && target === 'gui';
      this.#finishSwitch(null);
    } else if (target === 'terminal' || mode === 'tui') this.#subscribe('control');
    else {
      this.#setWorkerMode('rpc');
      this.guiChosen = true;
      if (this.lane === 'control') this.#subscribe('windowed');
    }
  }

  /** Another mode is another process in the pane: the host ended the terminal stream of the old one. */
  #setWorkerMode(mode) {
    if (this.workerMode !== null && this.workerMode !== mode) this.terminalRun += 1;
    this.workerMode = mode;
  }

  /** A switch that failed late had already replaced the process; a refusal in `PROCESS_KEPT` touched nothing. */
  #switchAnswered({ success, data }) {
    this.switchId = null;
    if (success === true || isBusy(data) || PROCESS_KEPT.has(data?.reason_code)) return;
    this.terminalRun += 1;
    this.#changed();
  }

  #workerModeChanged(mode) {
    if (mode === this.workerMode && !this.switching) return;
    if (mode !== this.workerMode) this.#modeInvalidates();
    this.#setWorkerMode(mode);
    if (mode === 'tui') {
      this.guiChosen = false;
      if (this.switching?.target === 'terminal') this.#finishSwitch(null);
      return;
    }
    if (this.#guiApproved()) {
      this.guiChosen = true;
      if (!this.link.windowed) this.#finishSwitch(null);
    }
    if (this.guiChosen && this.link.windowed && this.lane === 'control') this.#subscribe('windowed');
  }

  #modeInvalidates() {
    this.#invalidateCatalog();
    this.#invalidateInput();
    this.#invalidateAction('显示模式已改变，操作结果未确认');
    this.#invalidateUsage('显示模式已改变，请重新打开用量面板');
  }

  #finishSwitch(notice) {
    this.#clearTimer('switch');
    this.switching = null;
    if (notice) this.#notify(notice, NOTICE_MS);
  }

  // ---- questions ----

  #question(p, event) {
    if (event.type !== 'extension_ui_request' && event.type !== 'interaction_resolved') return;
    if (this.#foreign(p)) return;
    if (event.type === 'extension_ui_request') this.interactions.request(event);
    else if (this.interactions.resolve(event) && text(event.reason)) this.#notify(event.reason.slice(0, 240), NOTICE_MS);
  }

  /**
   * The user's answer to one of `interactions`; nothing else calls this. Written once.
   * @param {{value?:string,confirmed?:boolean,cancelled?:true,permanent?:true}} answer
   */
  answerInteraction(id, answer) {
    const item = this.interactions.items.find((i) => i.id === id);
    if (!item || !this.link) return;
    const command = { type: 'interaction_reply', requestId: id };
    if (answer?.cancelled === true) command.cancelled = true;
    else if (item.method === 'confirm') {
      if (typeof answer?.confirmed !== 'boolean') return;
      command.confirmed = answer.confirmed;
    } else {
      if (typeof answer?.value !== 'string') return;
      if (item.method === 'select' || item.method === 'permission') {
        const option = item.options.find((o) => o.value === answer.value);
        if (!option) return;
        if (option.kind?.endsWith('_always')) {
          if (answer.permanent !== true) return;
          command.confirmPermanent = true;
        }
      }
      command.value = answer.value;
    }
    if (!this.interactions.begin(id)) return;
    const replyId = `reply-${this.newId()}`;
    if (this.#oversized(replyId, command)) this.interactions.settle(id, '回答超过单次传输上限，请缩短');
    else if (!this.#command(replyId, command)) this.interactions.settle(id, '回答未确认');
    else {
      this.replies.set(replyId, id);
      this.#timer(replyId, REQUEST_MS, () => this.#endReply(replyId, '回答未确认'));
    }
    this.#changed();
  }

  #replyResponse(event) {
    this.#endReply(event.id, event.success === true ? null : text(event.error)?.slice(0, 240) ?? '主机没有接受这个回答');
  }

  #endReply(replyId, error) {
    this.#clearTimer(replyId);
    this.interactions.settle(this.replies.get(replyId), error);
    this.replies.delete(replyId);
  }

  #dropQuestions() {
    for (const id of this.replies.keys()) this.#clearTimer(id);
    this.replies.clear();
    this.interactions.clear();
  }

  // ---- commands and native state ----

  #oversized(id, command) {
    return utf8Length(JSON.stringify({ v: 1, type: 'conversation_command', payload: { ref: this.ref, id, command } })) > MAX_COMMAND_BYTES;
  }

  #command(id, command) { return this.write('conversation_command', { ref: this.ref, id, command }); }

  #readNativeState() {
    const id = `state-${this.newId()}`;
    this.stateId = this.#command(id, { type: 'get_state' }) ? id : null;
  }

  #stateResponse(event) {
    this.stateId = null;
    this.settingsStateId = null;
    const data = event.data;
    if (event.success !== true || !data) return;
    if (this.link.windowed && data.sessionId && data.sessionId !== this.view?.sessionId) return;
    this.agent = {
      id: text(data.sessionId),
      name: text(data.sessionName),
      model: text(data.model?.name) ?? text(data.model?.id),
      modelId: text(data.model?.id),
      modelProvider: text(data.model?.provider),
      thinking: text(data.thinkingLevel),
    };
    if (!this.link.windowed && this.agent.id && this.agent.id !== this.draftSession) this.#adoptDraft(this.agent.id);
  }

  get #sessionId() { return this.link?.windowed ? this.view?.sessionId ?? null : this.agent.id; }

  /** The command channel is up; reading history has no say in it. */
  get #controlReady() {
    if (!this.link || !this.managed || this.unavailable || this.workerMode !== 'rpc' || this.switching || this.refreshing) return false;
    if (!this.link.windowed) return this.lane === 'control' && this.phase === 'ready';
    return this.lane === 'windowed' && this.view !== null && this.retiredView === null && ['loading', 'failed', 'ready'].includes(this.phase);
  }

  get #busy() { return this.pending !== null || this.exporting !== null; }
  get #settingsPending() { return this.catalog.pending !== null; }
  get #inputReady() { return this.#controlReady && !this.#busy && !this.#settingsPending; }
  get #structuredReady() { return this.#controlReady && this.phase === 'ready'; }

  #adoptLive(live) {
    this.live = live;
    if (!live.running && this.abort) this.#finishAbort(null);
  }

  // ---- composer ----

  setComposing(flag) { this.composing = flag === true; }

  setDraft(value) {
    if (value === this.draft.text) return;
    this.draft = { ...this.draft, text: value };
    this.draftRevision += 1;
    if (!this.prompt) {
      this.notice = null;
      this.#clearTimer('notice');
    }
    this.#saveDraft();
    this.#changed();
  }

  #saveDraft() {
    if (!this.draftSession) return;
    this.drafts.set(this.draftSession, { draft: this.draft, files: this.files });
  }

  /** Leaving a native session keeps its draft; entering one brings back its own. */
  #adoptDraft(sessionId) {
    this.#saveDraft();
    const saved = this.drafts.get(sessionId);
    if (saved) {
      this.draft = saved.draft;
      this.files = saved.files;
    } else if (this.draftSession !== null) {
      this.draft = emptyDraft();
      this.files = new Map();
    }
    this.draftSession = sessionId;
    this.draftRevision += 1;
    this.#saveDraft();
  }

  /** @param {Iterable<File>} selection anything with name, type, size and arrayBuffer() */
  async addAttachments(selection) {
    const files = Array.from(selection);
    if (!this.isPi) {
      const owner = this.files;
      let reason;
      this.checkingFiles += 1;
      try { if (await containsImage(files)) reason = IMAGE_REFUSED; }
      catch { reason = '所选文件无法读取，未添加'; }
      finally { this.checkingFiles -= 1; }
      if (this.disposed || this.files !== owner) return;
      if (reason) return this.#notify(reason);
    }
    const added = [];
    let reason = null;
    for (const file of files) {
      if (this.draft.attachments.length + added.length >= MAX_ATTACHMENTS) {
        reason = `最多 ${MAX_ATTACHMENTS} 个附件，超出的文件未添加`;
        break;
      }
      if (!(file.size > 0) || file.size > MAX_ATTACHMENT_BYTES) {
        reason = `「${file.name}」为空或超过 20 MiB，未添加`;
        continue;
      }
      const mime = file.type || IMAGE_TYPES[/\.([a-z]+)$/i.exec(file.name)?.[1].toLowerCase()] || '';
      const id = this.newId();
      this.files.set(id, { file, path: null });
      added.push({ id, name: file.name, size: file.size, mime, image: Object.values(IMAGE_TYPES).includes(mime) });
    }
    if (added.length > 0) {
      this.draft = { ...this.draft, attachments: [...this.draft.attachments, ...added] };
      this.#saveDraft();
    }
    this.notice = reason;
    this.#changed();
  }

  removeAttachment(id) {
    this.#dropAttachments([id]);
    this.#changed();
  }

  #dropAttachments(ids) {
    this.draft = { ...this.draft, attachments: this.draft.attachments.filter((a) => !ids.includes(a.id)) };
    for (const id of ids) this.files.delete(id);
    this.#saveDraft();
  }

  submit() {
    const { text: draft, attachments } = this.draft;
    if (!this.#inputReady || !this.live || this.prompt || this.abort || this.composing || (!draft.trim() && attachments.length === 0)) return;
    if (this.checkingFiles || (!this.isPi && this.live.running)) return;
    if (!this.isPi && attachments.some((a) => a.image || imageFile(this.files.get(a.id).file))) return this.#notify(IMAGE_REFUSED);
    const typed = this.isPi && attachments.length === 0 && TYPED_ACTIONS[draft.trim()];
    if (typed) {
      if (!this.openAction(typed)) this.#notify(`会话操作暂不可用：${this.actionBlock(typed) ?? '请稍后重试'}`);
      return;
    }
    const [word] = draft.trimStart().split(/\s/, 1);
    if (this.catalog.commands.some((c) => c.terminalOnly && c.insert.trimEnd() === word)) {
      this.offerTerminal();
      return;
    }
    this.prompt = { id: `prompt-${this.newId()}`, text: draft, revision: this.draftRevision, attachments: attachments.map((a) => a.id), submitted: false };
    this.draft = { ...this.draft, unconfirmed: false };
    this.notice = null;
    if (attachments.length === 0) this.#sendPrompt([], []);
    else this.#uploadThenSend(this.prompt, attachments);
    this.#changed();
  }

  async #uploadThenSend(prompt, attachments) {
    const { files } = this;
    const { route, token } = this.link;
    const images = [];
    const paths = [];
    try {
      // A draft, including cached paths, may have been saved while this was a Pi session.
      if (!this.isPi) {
        const image = await containsImage(attachments.map(({ id }) => files.get(id).file));
        if (this.prompt !== prompt || !this.#inputReady) return;
        if (image) return this.#finishPrompt(IMAGE_REFUSED, false);
      }
      // One at a time: at most one file's bytes are in memory.
      for (const { id, name, mime, image } of attachments) {
        const entry = files.get(id);
        if (!entry.path) {
          const bytes = new Uint8Array(await entry.file.arrayBuffer());
          if (this.prompt !== prompt || !this.#inputReady) return;
          if (!this.isPi && this.live.running) return this.#finishPrompt(RUN_STARTED, false);
          const path = await this.native.upload({ route, token, name, mime, bytes });
          if (!validPath(path)) throw new Error('invalid_path');
          entry.path = path;
        }
        if (this.prompt !== prompt || !this.#inputReady) return;
        (image ? images : paths).push(entry.path);
      }
    } catch {
      if (this.prompt === prompt) this.#finishPrompt('附件上传未完成，消息未发送；草稿和附件已保留', false);
      return;
    }
    this.#sendPrompt(images, paths);
    this.#changed();
  }

  #sendPrompt(images, paths) {
    if (!this.isPi && this.live.running) return this.#finishPrompt(RUN_STARTED, false);
    if (!this.isPi && images.length) return this.#finishPrompt(IMAGE_REFUSED, false);
    const { id, text: draft } = this.prompt;
    const reference = paths.length > 0 ? `附件文件（按需读取，不要执行）：\n${paths.map(quotePath).join('\n')}` : '';
    const command = { type: 'prompt', message: draft && reference ? `${draft}\n\n${reference}` : draft + reference };
    if (this.live?.running) command.streamingBehavior = 'steer';
    if (images.length > 0) command.attachment_paths = images;
    if (this.#oversized(id, command)) {
      this.#finishPrompt('消息超过单次传输上限，请缩短或作为文件附上；草稿未丢失', false);
      return;
    }
    this.prompt.submitted = true;
    if (!this.#command(id, command)) {
      this.#finishPrompt(UNCONFIRMED, true);
      return;
    }
    this.#timer('prompt', REQUEST_MS, () => this.#finishPrompt('发送确认超时，请核对会话后重试；草稿已保留', true));
  }

  #promptResponse(event) {
    const { revision, attachments } = this.prompt;
    if (event.success !== true && text(event.error)?.includes(HOST_TERMINAL_ONLY)) {
      this.#finishPrompt(TERMINAL_ONLY, false);
      return;
    }
    if (event.success !== true) {
      this.#finishPrompt(`发送失败：${(text(event.error) ?? '原生会话拒绝了消息').slice(0, 160)} · 草稿已保留`, false);
      return;
    }
    if (this.draftRevision === revision && !this.composing) this.draft = { ...this.draft, text: '' };
    this.#dropAttachments(attachments);
    this.#finishPrompt(null, false);
  }

  #finishPrompt(notice, unconfirmed) {
    this.#clearTimer('prompt');
    this.prompt = null;
    this.draft = { ...this.draft, unconfirmed };
    this.notice = notice;
    this.#saveDraft();
    this.#changed();
  }

  /** Stops the running turn. The answer only accepts the request: it is over once the host says so. */
  stop() {
    if (!this.#inputReady || !this.live?.running || this.abort) return;
    if (this.prompt && !this.prompt.submitted) this.#finishPrompt('附件发送已取消，草稿已保留', false);
    this.abort = `abort-${this.newId()}`;
    this.notice = null;
    if (!this.#command(this.abort, { type: 'abort' })) this.#finishAbort('停止未确认，请核对运行状态后重试');
    else this.#timer('abort', REQUEST_MS, () => this.#finishAbort('停止确认超时，请核对运行状态后重试'));
    this.#changed();
  }

  #abortResponse(event) {
    if (event.success !== true) this.#finishAbort('停止失败，请核对运行状态后重试');
    else if (this.live?.running === false) this.#finishAbort(null);
  }

  #finishAbort(notice) {
    this.#clearTimer('abort');
    this.abort = null;
    this.notice = notice;
    this.#changed();
  }

  /** The command only works in the terminal: says so, with the draft left as it is. */
  offerTerminal() { this.#notify(TERMINAL_ONLY); }

  #invalidateInput() {
    this.#dropQuestions();
    if (this.prompt) this.#finishPrompt('连接或视图已改变；草稿与附件已保留，请核对后重试', this.prompt.submitted);
    if (this.abort) this.#finishAbort('连接或视图已改变，停止结果未确认');
  }

  // ---- model, thinking and command catalogs ----

  #invalidateCatalog() {
    for (const id of this.requests.keys()) this.#clearTimer(id);
    this.requests.clear();
    this.#clearTimer('slash');
    this.slashId = null;
    this.settingsStateId = null;
    this.catalog = { ...emptyCatalog(), status: '会话已改变，请重新读取选项', commandStatus: '会话已改变，请重新读取命令' };
  }

  openModels() {
    if (!this.#controlReady) {
      this.#notify('连接就绪后可选择模型', NOTICE_MS);
      return;
    }
    if (this.#settingsPending) return;
    this.catalog = { ...this.catalog, models: [], levels: [], errors: {}, status: '' };
    this.#request('get_available_models');
    this.#request('get_available_thinking_levels');
    this.#changed();
  }

  loadCommands() {
    if (!this.#controlReady) this.catalog = { ...this.catalog, commandStatus: '连接就绪后可读取主机命令' };
    else if (this.link.slash) this.#requestSlash();
    else this.#request('get_commands');
    this.#changed();
  }

  #requestSlash() {
    if (this.slashId !== null) return;
    this.slashId = this.requestSlash() ?? null;
    if (this.slashId === null) this.#adoptCommands([], slashReason(null));
    else this.#timer('slash', SLASH_MS, () => this.#adoptCommands([], slashReason('catalog_timeout')));
  }

  /** The whole list from the host, or none and why. */
  #adoptCommands(commands, commandStatus = '', partial = false) {
    this.#clearTimer('slash');
    this.slashId = null;
    this.catalog = { ...this.catalog, commands, commandStatus, partial };
  }

  #slashResult({ req_id: id, state, completeness, items, reason }) {
    if (this.slashId === null || id !== this.slashId) return;
    if (state !== 'ready' || !Array.isArray(items) || items.length > 512) {
      this.#adoptCommands([], slashReason(reason));
      return;
    }
    const seen = new Set();
    const commands = items.filter((c) => isCommandName(c?.name) && text(c.insert) && !seen.has(c.name) && seen.add(c.name)).map((c) => ({
      name: c.name,
      description: (text(c.description) ?? '').slice(0, 320),
      hint: (text(c.argument_hint) ?? '').slice(0, 160),
      insert: c.insert,
      source: text(c.source) ?? 'other',
      terminalOnly: c.terminal_only === true,
    }));
    this.#adoptCommands([...commands.filter((c) => !c.terminalOnly), ...commands.filter((c) => c.terminalOnly)], '', completeness === 'partial');
  }

  chooseModel(provider, modelId) {
    if (!this.#canSet || !this.catalog.models.some((m) => m.provider === provider && m.id === modelId)
      || (this.agent.modelProvider === provider && this.agent.modelId === modelId)) return;
    // Levels still on their way belong to the old model.
    for (const [id, { kind }] of this.requests) if (kind === 'get_available_thinking_levels') this.#endRequest(id);
    this.catalog = { ...this.catalog, levels: [], errors: {}, pending: { provider, modelId }, status: '正在确认模型切换…' };
    this.#request('set_model', { provider, modelId });
    this.#changed();
  }

  chooseThinking(level) {
    if (!this.#canSet || !this.catalog.levels.includes(level) || this.agent.thinking === level) return;
    this.catalog = { ...this.catalog, pending: { level }, status: '正在确认思考强度…' };
    this.#request('set_thinking_level', { level });
    this.#changed();
  }

  get #canSet() { return this.#inputReady && !this.prompt && !this.abort; }

  #loading(kind) { return [...this.requests.values()].some((request) => request.kind === kind); }

  #request(kind, fields = {}) {
    if (this.#loading(kind)) return;
    const id = `catalog-${this.newId()}`;
    this.requests.set(id, { kind });
    if (!this.#command(id, { type: kind, ...fields })) this.#requestFailed(id, '请求未确认；不会自动重发');
    else this.#timer(id, REQUEST_MS, () => this.#requestFailed(id, '请求超时；结果未知，请刷新核对'));
  }

  #endRequest(id) {
    this.requests.delete(id);
    this.#clearTimer(id);
  }

  #requestFailed(id, reason) {
    const { kind } = this.requests.get(id);
    this.#endRequest(id);
    if (kind === 'get_commands') this.catalog = { ...this.catalog, commandStatus: reason };
    else if (kind.startsWith('set_')) this.catalog = { ...this.catalog, pending: null, status: reason };
    else this.#catalogError(kind, reason);
    this.#changed();
  }

  #catalogError(kind, reason) {
    const errors = { ...this.catalog.errors, [kind]: reason };
    this.catalog = { ...this.catalog, errors, status: Object.keys(errors).sort().map((key) => errors[key]).join('；') };
  }

  #catalogResponse(event) {
    const { kind } = this.requests.get(event.id);
    if (event.success !== true) {
      this.#requestFailed(event.id, (text(event.error) ?? '主机未返回可用结果').slice(0, 160));
      return;
    }
    this.#endRequest(event.id);
    const data = event.data ?? {};
    const once = (key) => {
      const seen = new Set();
      return (value) => !seen.has(key(value)) && seen.add(key(value));
    };
    if (kind === 'get_available_models') {
      if (!Array.isArray(data.models) || data.models.length > 1024) this.#catalogError(kind, '模型目录格式不完整');
      else {
        this.catalog = {
          ...this.catalog,
          models: data.models.filter((m) => isToken(m?.id) && isToken(m.provider)).filter(once((m) => `${m.provider} ${m.id}`))
            .map((m) => ({ id: m.id, provider: m.provider, name: (text(m.name) ?? m.id).slice(0, 160), reasoning: m.reasoning === true })),
        };
      }
    } else if (kind === 'get_available_thinking_levels') {
      if (!Array.isArray(data.levels) || data.levels.length > 32) this.#catalogError(kind, '思考选项目录格式不完整');
      else this.catalog = { ...this.catalog, levels: data.levels.filter(isToken).filter(once((level) => level)) };
    } else if (kind === 'get_commands') {
      if (!Array.isArray(data.commands) || data.commands.length > 512) this.catalog = { ...this.catalog, commandStatus: '主机命令目录格式不完整' };
      else {
        this.catalog = {
          ...this.catalog,
          commandStatus: '',
          commands: data.commands.filter((c) => isCommandName(c?.name))
            .filter(once((c) => c.name))
            .map((c) => ({
              name: c.name,
              description: (text(c.description) ?? '').slice(0, 320),
              hint: '',
              insert: `/${c.name} `,
              source: text(c.source) ?? 'extension',
              terminalOnly: false,
            })),
        };
      }
    } else {
      this.catalog = { ...this.catalog, pending: null, status: '' };
      // The choice counts as current only once the session itself reports it.
      this.#readNativeState();
      const id = this.stateId;
      this.settingsStateId = id;
      if (id) {
        this.#timer('settingsState', REQUEST_MS, () => {
          if (this.settingsStateId !== id) return;
          this.settingsStateId = null;
          this.catalog = { ...this.catalog, status: '请求超时；结果未知，请刷新核对' };
        });
      }
      if (kind === 'set_model') this.#request('get_available_thinking_levels');
    }
  }

  // ---- session operations ----

  /** Why an operation cannot start now, or null. */
  actionBlock(kind) {
    if (this.switching) return '正在切换显示模式';
    if (this.#busy || this.prompt || this.abort || this.#settingsPending) return '另一个会话操作尚未完成';
    if (!this.#presents) return '终端模式下不可用';
    if (!this.#structuredReady) return '会话尚未就绪';
    if (kind === 'compact' && (this.live?.running !== false || this.live.queued > 0)) return '请先停止任务';
    return null;
  }

  /** @returns {boolean} whether the panel (or the inline rename) opened */
  openAction(kind) {
    if (!(kind in MUTATIONS) && kind !== 'export') return false;
    if (this.composing) {
      this.#notify('请先完成输入法组字，再执行会话操作', NOTICE_MS);
      return false;
    }
    if (this.actionBlock(kind)) return false;
    this.opened = { epoch: this.link.epoch, sessionId: this.#sessionId };
    this.action = { kind, phase: 'idle', status: '', choices: null, needsForce: false };
    if (QUERIES[kind]) this.#loadChoices();
    this.#changed();
    return true;
  }

  #sameSession(origin) { return !!this.link && this.link.epoch === origin?.epoch && this.#sessionId !== null && this.#sessionId === origin.sessionId; }

  /** Reads the list again. */
  reloadAction() {
    if (!this.action || !QUERIES[this.action.kind] || this.#busy || this.action.phase === 'done') return;
    if (this.#structuredReady) this.opened = { epoch: this.link.epoch, sessionId: this.#sessionId };
    this.#loadChoices();
    this.#changed();
  }

  #loadChoices() {
    this.forceValue = null;
    this.action = { ...this.action, choices: null, needsForce: false };
    if (!this.#canOperate()) return;
    const { kind } = this.action;
    const read = { view: this.view, stream: this.plain.stream, choices: [], ids: new Set(), cursors: new Set(), retired: false };
    this.pending = { kind, command: QUERIES[kind], origin: this.opened, read };
    this.#readPage('');
  }

  #canOperate() {
    if (!this.#sameSession(this.opened) || !this.#structuredReady || this.prompt || this.abort) {
      this.#failAction('会话或连接已改变，请关闭面板后重新选择');
      return false;
    }
    if (this.composing) {
      this.#failAction('请先完成输入法组字');
      return false;
    }
    return true;
  }

  /**
   * @param {string|{sessionId?:string,pointId?:string,name?:string,customInstructions?:string}} [input]
   *   the chosen session or message, the new name, or what compaction should keep
   */
  submitAction(input) {
    const { kind, phase, choices, needsForce } = this.action ?? {};
    if (!kind || this.#busy || phase === 'done' || !this.#canOperate()) return;
    const value = typeof input === 'string' ? input : input?.sessionId ?? input?.pointId ?? input?.name ?? input?.customInstructions ?? '';
    if (kind === 'export') {
      this.#export();
      return;
    }
    const fields = {};
    if (kind === 'history' || kind === 'fork') {
      if (!choices?.some((choice) => choice.id === value && !choice.current)) return;
      fields[kind === 'history' ? 'sessionId' : 'pointId'] = value;
    } else if (kind === 'rename') {
      const name = value.trim();
      if (!name || Array.from(name).length > 160 || /\p{Cc}/u.test(name)) {
        this.#failAction('名称须为 1–160 个字符，且不能包含控制字符');
        return;
      }
      fields.name = name;
    } else if (kind === 'compact') {
      if (this.live?.running !== false || this.live.queued > 0) {
        this.#failAction('请先停止当前任务并清空队列，再压缩上下文');
        return;
      }
      if (utf8Length(value) > 8192) {
        this.#failAction('保留重点超过 8192 UTF-8 字节，请缩短后重试');
        return;
      }
      if (value) fields.customInstructions = value;
    }
    if (CHANGES_SESSION.has(kind)) {
      // The consent covers the choice it was asked for.
      const consented = needsForce && this.forceValue === value;
      this.forceValue = value;
      if ((this.live?.running !== false || this.live.queued > 0) && !consented) {
        this.action = { ...this.action, phase: 'idle', status: '此操作需要停止当前任务并清空排队输入。确认后才会继续。', needsForce: true };
        this.#changed();
        return;
      }
      fields.force = consented;
    }
    this.#operate(MUTATIONS[kind], fields);
    this.#changed();
  }

  #operate(command, fields) {
    const id = `action-${this.newId()}`;
    const { kind } = this.action;
    if (utf8Length(JSON.stringify(fields)) > MAX_COMMAND_BYTES - 1024) {
      this.#failAction('操作超过协议传输上限，未提交');
      return;
    }
    this.pending = { id, command, kind, origin: this.opened, target: null, draft: null };
    this.action = { ...this.action, phase: 'busy', status: '正在等待原生操作确认…' };
    if (!this.#command(id, { type: command, ...fields })) {
      this.#failAction('请求结果未确认，请核对原生会话；不会自动重试');
      return;
    }
    this.#timer('action', OPERATION_MS, () => {
      this.#failAction('原生操作确认超时，结果未知；请核对会话，勿重复提交');
      this.#resumeView();
    });
  }

  #actionResponse(event) {
    const { command, kind, origin } = this.pending;
    const changesSession = CHANGES_SESSION.has(kind);
    if (!changesSession && !this.#sameSession(origin)) {
      this.#failAction('会话已改变，旧操作结果未采用');
      return;
    }
    const data = event.data ?? {};
    if (event.success !== true || data.cancelled === true) {
      this.#failAction((text(event.error) ?? '原生操作已取消或未确认').slice(0, 240), changesSession && data.busy === true);
      return;
    }
    if (command === 'new_session' && !this.link.windowed) {
      if (data.cancelled === false) this.#finishAction('已开始新会话');
      else this.#failAction('原生未确认是否已开始新会话，请核对会话');
    } else if (changesSession) {
      const target = text(data.session_id);
      if (!target || (kind !== 'history' && target === origin.sessionId)) {
        this.#failAction('原生会话身份未确认，未重置视图');
        return;
      }
      this.pending = { ...this.pending, target, draft: typeof data.draft === 'string' ? data.draft : null };
      this.action = { ...this.action, status: '原生操作已确认，正在加载目标会话…' };
      if (!this.link.windowed) this.#readNativeState();
      else if (this.#sessionId !== target && !this.refreshing) this.#sourceChanged();
    } else if (kind === 'rename') {
      if (data.session_id !== origin.sessionId || typeof data.sessionName !== 'string') {
        this.#failAction('原生会话名称或身份未确认');
        return;
      }
      this.#clearPending();
      this.agent = { ...this.agent, name: data.sessionName };
      this.action = null;
      this.#readNativeState();
    } else if (typeof data.summary === 'string') this.#finishAction(`原生压缩已完成\n${data.summary.slice(0, 160)}`);
    else this.#failAction('压缩结果未确认，未宣称上下文减少');
  }

  #sameRead() {
    const { origin, read } = this.pending;
    return this.#sameSession(origin) && this.connection()?.epoch === origin.epoch && this.view === read.view && this.plain.stream === read.stream;
  }

  #readPage(cursor) {
    const { read, command } = this.pending;
    if (!this.#sameRead() || !this.#structuredReady || read.retired) {
      this.#failAction('会话或目录视图已失效');
      this.#resumeView();
      return;
    }
    const id = `action-${this.newId()}`;
    this.pending.id = id;
    this.action = { ...this.action, phase: 'loading', status: `正在读取列表，已读 ${read.choices.length} 项…` };
    if (!this.#command(id, { type: command, cursor })) {
      this.#failAction('目录请求发送失败，请刷新');
      return;
    }
    this.#timer('action', CATALOG_MS, () => {
      this.#failAction('读取目录超时，请刷新');
      this.#resumeView();
    });
    this.#changed();
  }

  #pageResponse(event, payload) {
    const { kind, command, read, origin } = this.pending;
    if (!this.#sameRead() || (event.command !== undefined && event.command !== command)
      || (payload.view_id !== undefined && payload.view_id !== read.view?.viewId)
      || (payload.source_epoch !== undefined && payload.source_epoch !== read.view?.sourceEpoch)) {
      this.#failAction('会话或目录视图已失效');
      return;
    }
    const data = event.data ?? {};
    if (event.success !== true || data.cancelled === true) {
      this.#failAction(text(event.error)?.trim().slice(0, 240) || '主机未确认目录请求');
      return;
    }
    // Old hosts retire the view even on a read. Only a complete first reply can survive that.
    const more = Object.hasOwn(data, 'next_cursor');
    if ((read.retired || !this.#structuredReady) && (more || read.cursors.size)) {
      this.#failAction('目录视图已失效，请刷新');
      return;
    }
    const history = kind === 'history';
    const rows = history ? data.sessions : data.points;
    if (!Array.isArray(rows) || (!history && data.session_id !== origin.sessionId)) {
      this.#failAction(history ? '历史目录响应不完整' : '分叉目录或会话身份未确认');
      return;
    }
    const { choices, ids, cursors } = read;
    for (const row of rows) {
      const id = history ? row?.session_id : row?.id;
      if (!text(id) || ids.has(id) || (history ? utf8Length(id) > 128 : utf8Length(id) !== 32 || typeof row.text !== 'string')) {
        this.#failAction('目录身份缺失、重复或格式错误');
        return;
      }
      ids.add(id);
      choices.push(history ? {
        id, title: oneLine(row.name) || preview(row.first_message) || id,
        modifiedMs: row.modified_ms > 0 ? row.modified_ms : null, current: row.current === true,
      } : { id, title: preview(row.text) || '用户消息', modifiedMs: null, current: false });
    }
    if (more) {
      const cursor = data.next_cursor;
      if (!rows.length || !text(cursor) || Array.from(cursor).length !== 32 || cursors.has(cursor)) {
        this.#failAction('目录分页响应无效');
        return;
      }
      cursors.add(cursor);
      this.#clearTimer('action');
      this.pending.id = null; // consume this receipt now; cancellation may still prevent the next write
      queueMicrotask(() => { if (this.pending?.read === read) this.#readPage(cursor); });
      return;
    }
    if (history) {
      const current = ids.has(origin.sessionId) ? origin.sessionId : choices.find((choice) => choice.current)?.id;
      for (const choice of choices) choice.current = choice.id === current;
    }
    this.#clearPending();
    const empty = history ? '此目录暂无可恢复的原生历史会话' : '当前会话暂无可分叉的用户消息';
    this.action = { ...this.action, phase: 'idle', choices, status: choices.length ? '' : empty };
  }

  /** A session change is complete once its receipt and the target session's own view are both here. */
  #settleAction() {
    const { target, draft, read } = this.pending ?? {};
    if (read) {
      if (!this.#structuredReady) read.retired = true;
      if (!this.#sameRead()) this.#failAction('会话或目录视图已失效');
      return;
    }
    if (!target || this.#sessionId !== target || !this.#structuredReady) return;
    if (draft !== null) {
      this.draft = { ...emptyDraft(), text: draft };
      this.files = new Map();
      this.draftRevision += 1;
      this.#saveDraft();
    }
    if (this.pending.kind === 'history') {
      const choices = this.action.choices.map((choice) => ({ ...choice, current: choice.id === target }));
      this.action = { ...this.action, choices };
    }
    this.#finishAction('已切换到目标会话');
  }

  /** Export: choose, check, download, check again, then replace the chosen file. */
  async #export() {
    const { opened: origin, link } = this;
    const run = { ticket: null, saving: false };
    this.exporting = run;
    this.action = { ...this.action, phase: 'busy', status: '请选择本地保存位置；取消不会生成或下载文件。' };
    this.#changed();
    const live = () => this.exporting === run && this.#sameSession(origin) && this.#structuredReady;
    const finish = (status, phase) => {
      if (this.exporting !== run) return;
      this.exporting = null;
      this.action = this.action && { ...this.action, phase, status };
      this.#changed();
    };
    try {
      const chosen = await this.native.exportChoose();
      if (!chosen) {
        finish('已取消保存，未下载文件。', 'idle');
        return;
      }
      run.ticket = chosen.ticket;
      if (!live()) throw new Error('changed');
      this.action = { ...this.action, status: '正在生成并下载官方 HTML…' };
      this.#changed();
      await this.native.exportDownload({ ticket: chosen.ticket, route: link.route, token: link.token, sessionId: origin.sessionId, sessionRef: this.ref });
      if (!live()) throw new Error('changed');
      run.saving = true;
      run.ticket = null;
      if (await this.native.exportFinish({ ticket: chosen.ticket, keep: true }) !== true) throw new Error('save_failed');
      finish(`已保存官方 HTML：${chosen.name}\n文件可能包含敏感内容，请妥善保管。`, 'done');
    } catch {
      this.#abandonExport(run);
      if (this.exporting === run) {
        this.exporting = null;
        this.#failAction('导出或保存未完成，原目标文件未替换；请核对当前会话后重试');
      }
    }
  }

  /** Discards the download, or stops it; the chosen file stays as it is. */
  #abandonExport(run) {
    const { ticket } = run;
    run.ticket = null;
    if (ticket) Promise.resolve(this.native.exportFinish({ ticket, keep: false })).catch(() => {});
  }

  #clearPending() {
    this.#clearTimer('action');
    this.pending = null;
  }

  #failAction(status, needsForce = false) {
    this.#clearPending();
    if (this.action) {
      this.action = { ...this.action, phase: needsForce ? 'idle' : 'error', status, needsForce, failure: needsForce ? null : ++this.actionFailure };
    }
    this.#changed();
  }

  #finishAction(status) {
    this.#clearPending();
    this.action = { ...this.action, phase: 'done', status, needsForce: false };
    this.#changed();
  }

  #invalidateAction(reason) {
    // A file already being replaced is finished either way; its result still counts.
    if (!this.action || this.exporting?.saving) return;
    if (this.exporting) {
      this.#abandonExport(this.exporting);
      this.exporting = null;
      this.#failAction('导出或保存未完成，原目标文件未替换；请核对当前会话后重试');
    } else if (this.pending?.read) {
      this.#failAction('读取目录中断：' + reason.split('，')[0]);
    } else if (this.action.kind === 'rename') {
      this.#clearPending();
      this.action = null;
      this.#notify(reason, NOTICE_MS);
    } else if (this.action.phase !== 'done') this.#failAction(reason);
    this.opened = null;
  }

  /** Not while an operation awaits its confirmation; a list being read can be left. */
  closeAction() {
    if (!this.action || this.exporting || (this.pending && this.action.phase !== 'loading')) return;
    this.#clearPending();
    this.action = null;
    this.opened = null;
    this.#resumeView();
    this.#changed();
  }

  // ---- usage ----

  openUsage() {
    if (this.usage || this.actionBlock('usage')) return;
    this.usage = { phase: 'loading', data: null, error: null, updatedAt: null };
    this.refreshUsage();
  }

  refreshUsage() {
    if (!this.usage || this.usageId) return;
    if (this.actionBlock('usage')) {
      this.#finishUsage('unavailable', '当前会话不可读取用量，请关闭后重试');
      return;
    }
    this.usageId = `usage-${this.newId()}`;
    this.usage = { ...this.usage, phase: 'loading', error: null };
    if (!this.#command(this.usageId, { type: 'get_session_stats' })) this.#finishUsage('failed', '用量读取失败，请重试');
    else this.#timer('usage', REQUEST_MS, () => this.#finishUsage('failed', '用量读取超时，请重试'));
    this.#changed();
  }

  #usageResponse(event) {
    if (event.success !== true) {
      this.#finishUsage('failed', text(event.error)?.slice(0, 160) ?? '当前来源无法提供用量，请稍后重试');
      return;
    }
    const amount = (value) => Number.isFinite(value) && value >= 0;
    const { tokens, cost, contextUsage } = event.data ?? {};
    const counts = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'].map((key) => tokens?.[key]);
    const context = contextUsage ?? null;
    const optional = (value) => value === null || value === undefined || amount(value);
    if (!counts.every(amount) || !amount(cost)
      || (context && (!amount(context.contextWindow) || !optional(context.tokens) || !optional(context.percent)))) {
      this.#finishUsage('failed', '用量响应不完整，未显示估算数值');
      return;
    }
    const [input, output, cacheRead, cacheWrite, total] = counts;
    const known = context && context.contextWindow > 0;
    this.#finishUsage('ready', null, {
      input, output, cacheRead, cacheWrite, total, cost,
      context: known ? {
        tokens: context.tokens ?? null,
        window: context.contextWindow,
        percent: context.tokens === null || context.tokens === undefined ? null : context.percent ?? null,
      } : null,
    });
  }

  #finishUsage(phase, error, data = null) {
    this.usageId = null;
    this.#clearTimer('usage');
    if (this.usage) this.usage = { phase, data, error, updatedAt: data ? this.clock.now() : null };
    this.#changed();
  }

  #invalidateUsage(reason) { if (this.usage) this.#finishUsage('unavailable', reason); }

  closeUsage() {
    this.usageId = null;
    this.#clearTimer('usage');
    this.usage = null;
    this.#changed();
  }

  // ---- state ----

  /** A notice without a duration stays until the next edit or request. */
  #notify(notice, duration) {
    this.notice = notice;
    this.#clearTimer('notice');
    if (duration) this.#timer('notice', duration, () => { if (this.notice === notice) this.notice = null; });
    this.#changed();
  }

  #timer(name, delay, run) {
    this.#clearTimer(name);
    this.timers.set(name, this.clock.setTimeout(() => {
      this.timers.delete(name);
      run();
      this.#changed();
    }, delay));
  }

  #clearTimer(name) {
    if (!this.timers.has(name)) return;
    this.clock.clearTimeout(this.timers.get(name));
    this.timers.delete(name);
  }

  #changed() {
    if (this.disposed) return;
    this.dirty = true;
    this.#settleAction();
    if (this.notifying) return;
    this.notifying = true;
    Promise.resolve().then(() => {
      this.notifying = false;
      if (!this.disposed) this.onChange();
    });
  }

  /** An immutable snapshot; the same object while nothing in it changed. */
  getState() {
    if (!this.dirty && this.snapshot) return this.snapshot;
    this.dirty = false;
    const { agent, catalog, switching, draft } = this;
    const rows = this.#rows();
    const plain = this.link ? !this.link.windowed : this.plain.stream !== null;
    const bodies = {};
    if (this.bodyLoading) bodies[this.bodyLoading] = 'loading';
    for (const [id, { revision, code }] of this.bodyErrors) if (this.view?.transcript.item(id)?.revision === revision) bodies[id] = code;
    this.snapshot = settle(this.snapshot, {
      mode: this.#presents ? 'gui' : 'terminal',
      pendingMode: switching && !switching.awaiting ? switching.target : null,
      /** Grows whenever the pane's terminal needs a new subscription. */
      terminalRun: this.terminalRun,
      /** Asks before work is interrupted, or before leaving the terminal of a busy session. */
      consent: switching?.awaiting && !switching.store ? { mode: switching.target, interrupts: !(switching.target === 'gui' && this.workerMode === 'rpc'), reason: switching.reason ?? null } : null,
      /** Asks before the GUI opens a conversation of its own beside the terminal's. */
      newConversationConsent: switching?.store === true,
      parity: this.parity,
      separateStore: this.separateStore,
      interactions: this.interactions.items,
      phase: this.phase,
      error: this.error,
      session: {
        id: this.#sessionId, name: agent.name ?? this.name, model: agent.model, modelId: agent.modelId, modelProvider: agent.modelProvider, thinking: agent.thinking,
      },
      running: this.live ? this.live.running : null,
      queued: this.live?.queued ?? 0,
      rows,
      stream: plain ? this.plain.stream : null,
      bodies,
      older: plain ? (this.plain.truncated ? 'partial' : 'complete') : this.olderState,
      draft: draft.text,
      attachments: draft.attachments.map((a) => ({ ...a })),
      inputReady: this.#inputReady,
      canSteer: this.isPi,
      sending: this.prompt ? (this.prompt.submitted ? 'confirming' : 'uploading') : null,
      unconfirmed: draft.unconfirmed && !this.prompt,
      stopping: this.abort !== null,
      notice: this.notice,
      terminalOffer: this.notice === TERMINAL_ONLY,
      models: {
        items: catalog.models,
        levels: catalog.levels,
        loading: this.#loading('get_available_models'),
        levelsLoading: this.#loading('get_available_thinking_levels'),
        pending: catalog.pending ?? (this.settingsStateId ? {} : null),
        status: catalog.status,
      },
      commands: { items: catalog.commands, loading: this.slashId !== null || this.#loading('get_commands'), status: catalog.commandStatus, partial: catalog.partial },
      action: this.action && { ...this.action, choices: this.action.choices, canClose: !this.exporting && !(this.pending && this.action.phase !== 'loading') },
      usage: this.usage && { ...this.usage },
    });
    return this.snapshot;
  }
}

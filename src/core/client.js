import { Client as CoreClient, ClientState as CoreClientState } from '../../deps/corral-core/web/js/client.js';
import { decodeBinary } from './binary.js';
import { isLocalUrl } from './local.js';
import { CONVERSATION_CAPABILITIES, encodeControl, decodeControl, isConversationFrame, isExtension } from './protocol.js';
import { routeKind } from './hostIdentity.js';
import { raceRoutes } from './routeRace.js';
import { bookkeep, unbook, bookOf, geomTrace, isGeomTraceEnabled } from '../term/geomTrace.js';
export { ClientState } from '../../deps/corral-core/web/js/client.js';

/** Desktop extensions only; core owns transport, listing, replay and pending. */
const LOCAL_AUTH_PLACEHOLDER = 'corral-local-anonymous';

export class Client extends CoreClient {
  /**
   * @param {Object} opts core options, plus for a paired host:
   * @param {string[]} [opts.routes] every address of the host in dial order; each connection races them
   * @param {(route:string)=>Promise<any>} [opts.prove] resolves once a non-loopback route proved the host
   */
  constructor(opts = {}) {
    const local = isLocalUrl(opts.url);
    const hasToken = typeof opts.token === 'string' && opts.token.length > 0;
    // The pinned core requires a non-empty token at construction time. A
    // tokenless loopback device is constructed with a private placeholder that
    // is never sent, but never discard a configured token: the real local daemon requires an
    // auth frame before it accepts list or session requests.
    const anonymous = local && !hasToken;
    super(anonymous ? { ...opts, token: LOCAL_AUTH_PLACEHOLDER } : opts);
    this.anonymous = anonymous;
    if (anonymous) {
      this.token = '';
      // Keep Client.prototype identical to the pinned core. Only tokenless
      // local instances replace the open callback; authenticated local and
      // remote instances use the upstream auth lifecycle unchanged.
      this.handleOpen = () => {
        if (this.state === CoreClientState.STOPPED) {
          this.closeWs();
          return;
        }
        this._authenticated = true;
        this._permanent = false;
        this.attempt = 0;
        this.setState(CoreClientState.READY);
        this.list();
        this.replaySubscriptions();
      };
    } else {
      // Core's own open handler, with the conversation features offered in auth.
      this.handleOpen = () => {
        if (this.state === CoreClientState.STOPPED) {
          this.closeWs();
          return;
        }
        this.setState(CoreClientState.AUTHENTICATING);
        try { this.sendRaw(this.authFrame()); }
        catch (e) {
          this.onLocalError(e.code, e.message);
          this.scheduleReconnect();
        }
      };
    }
    /** Features the host echoed in this connection's auth_ack; empty while there is none. */
    this.capabilities = [];
    /** Addresses each (re)connection races; null for a device with one plain address. */
    this.routes = opts.routes && !anonymous ? opts.routes : null;
    this.prove = opts.prove;
    /** Address of the current or last socket. */
    this.liveUrl = opts.url;
    this.race = null; // AbortController of the race in progress
    this.level2Workspace = null;
    /** A link existed before: the next one is a reconnect. A replacement client inherits it. */
    this.everReady = false;
    this.presenceByRef = new Map();
    // Core reuses this object across reconnects and installs fresh handlers on
    // each socket. Only the socket currently installed may drive state, frames,
    // acks or close handling; a retired socket's late callbacks are dropped.
    const attemptConnect = this.attemptConnect;
    this.attemptConnect = () => {
      if (this.routes) {
        this.connectRoutes();
        return;
      }
      attemptConnect.call(this);
      const ws = this.ws;
      if (!ws) return;
      // The server numbers each connection's catalog afresh: nothing inherited from
      // the previous socket may judge continuity or freshness (core resets lastSeq
      // only in connect(), not on an automatic reconnect).
      this.lastSeq = null;
      this.catalogSeq = null;
      for (const name of ['onopen', 'onmessage', 'onclose']) {
        const handler = ws[name];
        ws[name] = (ev) => { if (this.ws === ws) handler(ev); };
      }
    };
    // Core accepts any full listing and rewinds its seq. A listing older than a
    // delta this socket already applied is a stale snapshot (it would drop a
    // re-added ref or revive a removed one), so it is ignored. A resync after a
    // skipped (unapplied) delta still carries a seq >= the applied one.
    this.catalogSeq = null;
    const handleFrame = this.handleFrame;
    this.handleFrame = (type, payload) => {
      if (type === 'auth_ack') {
        this.capabilities = payload.ok === true && !this.anonymous && Array.isArray(payload.capabilities)
          ? payload.capabilities.filter((c) => typeof c === 'string') : [];
      }
      if (type === 'listing' && this.catalogSeq !== null && Number.isInteger(payload?.seq) && payload.seq < this.catalogSeq) return;
      handleFrame.call(this, type, payload);
      if (type === 'listing' || type === 'list_delta') this.catalogSeq = this.lastSeq;
    };
    // An explicit stop retires the current socket at once: its late open, frames
    // or close can no longer repopulate the catalog or settle anything.
    const disconnect = this.disconnect;
    this.disconnect = () => {
      this.race?.abort();
      this.race = null;
      this.capabilities = [];
      disconnect.call(this);
      this.ws = null;
    };
    const handleClose = this.handleClose;
    this.handleClose = (event) => {
      this.capabilities = [];
      // An attempt that fails before the first link takes nothing away from the panes.
      const activeRefs = this.everReady ? new Set([...this.activeSubscriptions.keys(), ...this.presenceByRef.keys()]) : [];
      this.presenceByRef.clear();
      for (const ref of activeRefs) {
        this.onFrame('presence_update', {
          ref,
          has_mobile: false,
          mobile_count: 0,
          desktop_count: 0,
          disconnected: true,
        });
      }
      handleClose.call(this, event);
    };
    const onBinary = this.onBinary;
    this.onBinary = (frame) => {
      if (isGeomTraceEnabled()) {
        const session = this.session(frame.ref);
        geomTrace(frame.kind === 1 ? 'snapshot' : frame.kind === 2 ? 'delta' : 'scrollback', {
          ref: frame.ref, kind: frame.kind,
          frame_cols: session?.cols ?? null, frame_rows: session?.rows ?? null,
          bytes_len: frame.data?.byteLength || frame.data?.length || 0,
        });
      }
      onBinary(frame);
    };
    const onFrame = this.onFrame;
    this.onFrame = (type, payload) => {
      if (type === 'input_ack' && isGeomTraceEnabled()) geomTrace('input_ack', { req_id: payload.req_id, ok: payload.ok, reason: payload.reason });
      if (type === 'presence_update' && payload?.ref) {
        if (payload.disconnected) {
          this.presenceByRef.delete(payload.ref);
        } else {
          this.presenceByRef.set(payload.ref, {
            hasMobile: payload.has_mobile === true,
            mobileCount: payload.mobile_count ?? 0,
            desktopCount: payload.desktop_count ?? 0,
            updatedAt: Date.now(),
          });
        }
      }
      onFrame(type, payload);
    };
  }

  /** One connection attempt over all routes; only its outcome changes the client's state. */
  async connectRoutes() {
    const race = new AbortController();
    this.race = race;
    this.setState(CoreClientState.CONNECTING);
    let won;
    try {
      won = await raceRoutes({
        routes: [...this.routes],
        attempt: (route, signal) => this.openRoute(route, signal),
        signal: race.signal,
      });
    } catch (err) {
      if (this.race !== race) return;
      this.race = null;
      if (err?.code !== 'auth') {
        this.handleClose({ reason: '无法连接这台主机，正在重试' });
        return;
      }
      this._permanent = true;
      this.onFrame('auth_ack', { ok: false });
      this.handleClose({ reason: 'auth rejected' });
      return;
    }
    const { ws, events } = won.value;
    if (this.race !== race) {
      ws.close();
      return;
    }
    this.race = null;
    this.ws = ws;
    this.liveUrl = won.route;
    this.lastSeq = null;
    this.catalogSeq = null;
    this.setState(CoreClientState.AUTHENTICATING);
    const deliver = ([name, ev]) => {
      if (this.ws !== ws) return;
      if (name === 'message') this.handleMessage(ev.data);
      else this.handleClose(ev);
    };
    ws.onmessage = (ev) => deliver(['message', ev]);
    ws.onclose = (ev) => deliver(['close', ev]);
    events.forEach(deliver); // the auth_ack, and anything that followed it
  }

  /** Proves, opens and authenticates one route. Resolves with its socket and the frames since auth_ack. */
  async openRoute(route, signal) {
    if (routeKind(route) !== 'loopback') await this.prove(route);
    signal.throwIfAborted();
    const failure = (code) => Object.assign(new Error(code), { code });
    return new Promise((resolve, reject) => {
      const events = [];
      const ws = this.wsFactory(route);
      const giveUp = (code) => {
        ws.onopen = ws.onmessage = ws.onclose = () => {};
        reject(failure(code));
        try { ws.close(); } catch { /* already closed */ }
      };
      // Never fires for the winner; a route that authenticated too late is closed by it.
      signal.addEventListener('abort', () => giveUp('aborted'));
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => ws.send(this.authFrame());
      ws.onerror = () => {}; // the close event follows
      ws.onclose = (ev) => {
        if (events.length > 0) events.push(['close', ev]);
        else giveUp('unreachable');
      };
      ws.onmessage = (ev) => {
        if (events.length === 0) {
          let ack;
          try { ack = JSON.parse(ev.data); } catch { return; }
          if (ack?.type !== 'auth_ack') return;
          if (ack.payload?.ok !== true) {
            giveUp('auth');
            return;
          }
          resolve({ ws, events });
        }
        events.push(['message', ev]);
      };
    });
  }

  authFrame() {
    return encodeControl('auth', { token: this.token, capabilities: CONVERSATION_CAPABILITIES });
  }

  subscribe(ref, rows, cols, reason = 'user', opts) {
    bookkeep(ref, rows, cols);
    const ready = this.isReady;
    const client_type = opts?.client_type || 'desktop';
    const retain_pane_size = opts?.retain_pane_size !== undefined ? opts.retain_pane_size : true;
    const dims = { rows, cols, client_type, retain_pane_size };
    this.activeSubscriptions.set(ref, dims);

    const payload = { ref, rows, cols, client_type, retain_pane_size };
    const ok = !ready ? true : this.sendControl('subscribe', payload);
    this.traceGeometry('subscribe', { ref, rows, cols }, reason, ready && ok, ready);
    return ok;
  }

  unsubscribe(ref) {
    unbook(ref);
    this.presenceByRef.delete(ref);
    return super.unsubscribe(ref);
  }

  resize(ref, rows, cols, reason = 'user') {
    const ready = this.isReady;
    const ok = super.resize(ref, rows, cols);
    this.traceGeometry('resize', { ref, rows, cols }, reason, ok, ready);
    return ok;
  }

  traceGeometry(event, p, reason, ok, ready = true) {
    if (isGeomTraceEnabled()) geomTrace(event, { ...p, reason, ok, skipped: !ready ? 'not_ready' : ok ? null : 'send_failed', ...bookOf(p.ref) });
  }

  replaySubscriptions() {
    this.tracingReplay = true;
    try {
      for (const [ref, dims] of this.activeSubscriptions) {
        // R3: 自动重连重放一律以 46x44 保守尺寸发起，绝不重放旧桌面 120x40 冲毁手机。
        // 首次连接没有旧尺寸可放：窗格刚按自己的真实尺寸登记，照发一次即可。
        if (this.everReady) {
          dims.rows = 44;
          dims.cols = 46;
        }
        this.sendControl('subscribe', {
          ref,
          rows: dims.rows,
          cols: dims.cols,
          client_type: dims.client_type || 'desktop',
          retain_pane_size: dims.retain_pane_size !== undefined ? dims.retain_pane_size : true,
        });
      }
      if (this.overlaySocket) {
        this.sendControl('overlay_subscribe', { socket: this.overlaySocket });
      }
    } finally {
      this.tracingReplay = false;
    }
    this.everReady = true;
    if (this.level2Workspace) this.sendControl('level2_subscribe', { workspace: this.level2Workspace });
  }

  subscribeLevel2(cwd) {
    if (typeof cwd !== 'string' || !cwd) return false;
    this.level2Workspace = cwd;
    return !this.isReady || this.sendControl('level2_subscribe', { workspace: cwd });
  }

  unsubscribeLevel2() {
    this.level2Workspace = null;
    return !this.isReady || this.sendControl('level2_unsubscribe', {});
  }

  scrollWheel(ref, delta) { return this.sendControl('scroll_wheel', { ref, delta }); }
  attachPreview(ref, path) { return this.sendControl('attach_preview', { ref, path }); }

  /** Request one child Agent; the result is delivered through onFrame. */
  createAgent({ workspace, anchor_ref, provider, name, bypass = false, extra_args }) {
    if (!this.isReady) return null;
    const reqId = this.nextReqId++;
    if (!this.sendControl('create_agent', {
      req_id: reqId, workspace, anchor_ref, provider, name, bypass, extra_args,
    })) return null;
    return reqId;
  }

  /** Request one child Agent in its conversation; the result is delivered through onFrame. */
  createConversation({ workspace, anchor_ref, provider, name, bypass, extra_args }) {
    if (!this.isReady || !this.capabilities.includes('agent_gui_v1')) return null;
    const reqId = this.nextReqId++;
    if (!this.sendControl('conversation_create', {
      req_id: reqId, workspace, anchor_ref, provider, name, bypass: bypass || undefined, extra_args: extra_args || undefined,
    })) return null;
    return reqId;
  }

  /** Ask for one session's command list; the result is delivered through onFrame. */
  requestSlashCommands(ref) {
    if (!this.isReady || !this.capabilities.includes('slash_commands_v1')) return null;
    const reqId = this.nextReqId++;
    return this.sendControl('slash_commands_request', { req_id: reqId, ref }) ? reqId : null;
  }

  /** Terminate exactly one pane; the result is delivered through onFrame. */
  closeSession(ref) {
    if (!this.isReady) return null;
    const reqId = this.nextReqId++;
    if (!this.sendControl('close_session', { req_id: reqId, ref })) return null;
    return reqId;
  }

  inputAttachment(ref, path, text = '') {
    if (typeof path !== 'string' || !path.startsWith('/')) {
      this.onLocalError('invalid_field', 'attachment path must be absolute');
      return null;
    }
    return this.sendExtendedInput({ ref, text, attachment_path: path });
  }

  inputBytes(ref, bytes) {
    const value = bytes instanceof Uint8Array
      ? bytes
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : Array.isArray(bytes) && bytes.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
          ? Uint8Array.from(bytes)
          : null;
    if (!value || value.length === 0) {
      this.onLocalError('invalid_field', 'input bytes must be non-empty');
      return null;
    }
    return this.sendExtendedInput({ ref, bytes: value });
  }

  keys(ref, key) {
    return key === 'backspace' ? this.sendExtendedInput({ ref, keys: [key] }) : super.keys(ref, key);
  }

  // Upstream input()/keys() close over its codec, so only new input variants
  // need this entry. Allocation and ACK/timeout/disconnect handling remain core.
  sendExtendedInput(payload) {
    const reqId = this.nextReqId++;
    if (!this.sendControl('input', { req_id: reqId, ...payload })) return null;
    this.registerPending(reqId);
    return reqId;
  }

  sendControl(type, payload) {
    if ((isConversationFrame(type) || type === 'conversation_create') && !this.capabilities.includes('conversation_v1')) return false;
    let ok;
    if (!isExtension(type, payload)) ok = super.sendControl(type, payload);
    else {
      try { ok = this.sendRaw(encodeControl(type, payload)); }
      catch (e) { this.onLocalError(e.code, e.message); return false; }
    }
    if (type === 'subscribe' && this.tracingReplay) this.traceGeometry('subscribe', payload, 'reconnect', ok);
    return ok;
  }

  handleMessage(data) {
    if (typeof data !== 'string') {
      let frame;
      try { frame = decodeBinary(new Uint8Array(data)); }
      catch (e) { this.onLocalError(e.code, e.message); return; }
      this.onBinary(frame);
      return;
    }
    let root;
    try { root = JSON.parse(data); } catch { return super.handleMessage(data); }
    if (!isExtension(root?.type, root?.payload) && !isConversationFrame(root?.type)) return super.handleMessage(data);
    let frame;
    try { frame = decodeControl(data); }
    catch (e) { this.onLocalError(e.code, e.message); return; }
    if (frame) this.handleFrame(frame.type, frame.payload);
  }
}

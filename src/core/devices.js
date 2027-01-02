/*
 * DeviceManager — the single boundary between the UI and the protocol layer
 * (CLIENT-CONTRACT §2).
 *
 * One daemon connection = one Device = one core Client. The manager
 * owns N of them and publishes one merged, device-tagged model. Addressing is
 * always by uid (`${deviceId}::${ref}`) / spaceKey (`${deviceId}::${cwd}`):
 * bare refs must never cross device boundaries, two hosts collide on
 * `socket\x1f%paneId` far too easily.
 *
 * What this layer does NOT do: re-implement seq recovery, backoff or
 * subscription replay — the core Client already owns those (§3.6, §3.7).
 */

import { Client, ClientState } from './client.js';
import { inferCanonicalProvider, normalizeProvider, DEFAULT_LAUNCHERS } from './providers.js';
import { uploadImage } from './upload.js';
import { DEFAULT_LOCAL_DEVICE, findLocalDevice, isLocalDevice, isLocalUrl } from './local.js';
import { askWhoami, dialOrder, isHostId, probeTarget, proveRoute } from './hostIdentity.js';
import { nativeCapabilities } from './nativeCapabilities.js';
import { buildPairingPayload } from './pairing.js';
import { normalizeCwd, isSameSpaceKey, windowsToWsl } from '../lib/wslPath.js';
import { safeRandomUUID } from '../lib/uuid.js';
import { directoryLabels } from '../lib/workspaceRows.js';
import { keepSame } from '../lib/keepSame.js';
import { isConversationFrame } from './protocol.js';
import * as store from './store.js';

const MODEL_DEBOUNCE_MS = 100;
const LIFECYCLE_TIMEOUT_MS = 10000;
/** A conversation is reported only once its agent answers, so it takes longer than opening a window. */
export const CONVERSATION_CREATE_TIMEOUT_MS = 45000;
const isUnsupported = (code, reason) => code === 'unsupported_type' || code === 'unknown frame type'
  || /unsupported_type|unknown frame type/.test(String(reason || ''));
/**
 * Go Core answers an unknown frame with a bare error{code:unsupported_type,
 * reason:'unknown frame type'}: no req_id, no frame type. Only a reason that
 * names nothing else (or names close_session) can even hint at a close.
 */
const isGenericUnsupported = (reason) => {
  const text = String(reason || '').trim().toLowerCase();
  return text === '' || text === 'unknown frame type' || text === 'unsupported_type' || /(^|\W)close_session(\W|$)/.test(text);
};
/** Error code DeviceManager uses for a qualified, nonterminal close warning. */
export const CLOSE_MAYBE_UNSUPPORTED = 'close_maybe_unsupported';

/** Client-side workspace aggregate (§0.2): the server no longer computes it. */
const VALID_STATUSES = new Set(['working', 'idle']);

/**
 * 全局状态解析与闭集归一（2026-09-17 裁定）：
 * 1. listing / list_delta 为全局单一状态真相源：只要显式携带 activity 或 status（包括 'unknown'），权威以其为准，绝不被旧 level2 覆盖；
 * 2. 仅当 listing 完全缺少状态字段时（兼容旧协议），才允许 level2 补充状态；
 * 3. 闭集归一：仅 'working' 与 'idle' 保留，非法值或未知值一律归一为 'unknown'。
 */
export function normalizeSessionStatus(session, liveSession) {
  if (!session || typeof session !== 'object') return 'unknown';
  let raw;
  if (session.activity !== undefined) {
    raw = session.activity;
  } else if (session.status !== undefined) {
    raw = session.status;
  } else if (liveSession?.status !== undefined) {
    raw = liveSession.status;
  }
  return VALID_STATUSES.has(raw) ? raw : 'unknown';
}

function aggregateState(sessions) {
  if (sessions.some((s) => s.status === 'working' || s.state === 'working')) return 'working';
  if (sessions.some((s) => s.status === 'idle' || s.state === 'idle')) return 'idle';
  return 'unknown';
}

/**
 * Provider DTOs are authoritative. Only a completely absent provider field
 * uses the old session-name inference fallback; explicit unknown/invalid
 * values fail closed instead of being replaced by a title-derived provider.
 * Pi sessions (name 'pi' or pi-semantic) are recognised even when server reports unknown or empty.
 */
export function providerOf(name, serverProvider) {
  if (serverProvider === undefined || serverProvider === null || serverProvider === '') {
    return inferCanonicalProvider(name);
  }
  const norm = normalizeProvider(serverProvider);
  if (norm === 'unknown') {
    const inferred = inferCanonicalProvider(name);
    if (inferred === 'pi' || name === 'pi') {
      return 'pi';
    }
  }
  return norm;
}

function labelSpaces(spaces) {
  const labels = directoryLabels(spaces.map((s) => s.cwd));
  spaces.forEach((s, i) => { s.label = labels[i]; });
  return spaces;
}

/** Every address a device may be dialled at, in dial order; a paired host uses private routes or loopback only. */
function dialList(d) {
  const routes = dialOrder([d.url, ...(d.routes || [])]);
  return isLocalUrl(d.url) ? [d.url, ...routes] : routes;
}

/**
 * Owns every device connection and publishes the merged model.
 * @contract
 * @pre storage holds the v1 schema (§4); wsFactory is injectable for tests
 * @post every callback payload carries deviceId; tokens never leave this module
 *      except an explicit createPairingPayload() QR handoff
 * @err connection/auth failures surface as device state + lastError, not throws
 * @inv while running, exactly the checked devices hold a link; an unchecked device keeps
 *      only its subscription intent (no socket, catalog or pending request)
 */
export class DeviceManager {
  /**
   * @param {Object} [opts]
   * @param {Storage} [opts.storage]
   * @param {(url:string)=>WebSocket} [opts.wsFactory]
   * @param {{whoami:Function,identify:Function}} [opts.hostProbe] identity requests; default: the native commands
   * @param {boolean} [opts.autoLocal] add the default loopback Local device
   * @param {{baseMs:number,maxMs:number,factor:number,jitter:number}} [opts.backoff]
   * @param {number} [opts.modelDebounceMs]
   * @param {(workspaces:Object[])=>void} [opts.onModelChange]
   * @param {(devices:Object[])=>void} [opts.onDeviceChange]
   * @param {(e:{deviceId:string,uid:string,frame:Object})=>void} [opts.onBinary]
   * @param {(e:{deviceId:string,reqId:number,ok:boolean,reason:string|null})=>void} [opts.onInputResult]
   * @param {(e:{deviceId:string,kind:string,reqId:number,payload:Object})=>void} [opts.onLifecycleResult]
   * @param {(e:{deviceId:string,reqId:number,uid:string,outcome:'closed'|'failed'|'unsupported'|'timeout'|'disconnected',reason:string|null})=>void} [opts.onCloseOutcome]
   *        one call per closeSession(); 'closed' only after this close's ok result AND this host's catalog lost the ref
   * @param {number} [opts.lifecycleTimeoutMs] deadline for a close/create answer (default 10 s)
   * @param {(e:{uid:string,type:string,payload:Object})=>void} [opts.onConversation] every conversation frame and command list, by session
   * @param {(deviceId:string)=>void} [opts.onCapabilityChange]
   * @param {(e:{deviceId:string,code:string,message:string})=>void} [opts.onError]
   * @param {(e:{deviceId:string,sessions:{uid:string,deviceId:string,ref:string,cwd:string,name:string}[],pendingCloseUids:Set<string>})=>void} [opts.onWorkspaceCatalog]
   *        once per accepted full listing / applied delta of a checked host, after close evidence;
   *        sessions in wire order, pendingCloseUids = closes unresolved entering that catalog
   */
  constructor(opts = {}) {
    this.storage = opts.storage !== undefined ? opts.storage : globalThis.localStorage;
    this.wsFactory = opts.wsFactory;
    this.backoff = opts.backoff;
    this.nativeInvoke = opts.nativeInvoke;
    this.fetchImpl = opts.fetchImpl;
    this.cryptoImpl = opts.cryptoImpl;
    this.hostProbe = opts.hostProbe || nativeCapabilities.hostIdentity;
    this.modelDebounceMs = opts.modelDebounceMs ?? MODEL_DEBOUNCE_MS;

    this.onModelChange = opts.onModelChange || (() => {});
    this.onDeviceChange = opts.onDeviceChange || (() => {});
    this.onBinary = opts.onBinary || (() => {});
    this.onInputResult = opts.onInputResult || (() => {});
    this.onLifecycleResult = opts.onLifecycleResult || (() => {});
    this.onCloseOutcome = opts.onCloseOutcome || (() => {});
    this.lifecycleTimeoutMs = opts.lifecycleTimeoutMs ?? LIFECYCLE_TIMEOUT_MS;
    this.onCapabilityChange = opts.onCapabilityChange || (() => {});
    this.onError = opts.onError || (() => {});
    this.onPresenceUpdate = opts.onPresenceUpdate || (() => {});
    this.onWorkspaceCatalog = opts.onWorkspaceCatalog || (() => {});
    this.onConversation = opts.onConversation || (() => {});

    // No checkedDevices key yet (first run / older data) → everything is checked.
    const explicit = store.hasCheckedDevices(this.storage);
    const checked = new Set(store.loadCheckedDevices(this.storage));
    const loaded = opts.seedDevices !== undefined
      ? opts.seedDevices
      : store.loadDevices(this.storage);
    this._devices = loaded
      .map((d) => ({
        ...d,
        url: d.id === 'local' && (d.url === 'ws://localhost:9900/ws' || d.url === 'ws://127.0.0.1:9900/ws')
          ? DEFAULT_LOCAL_DEVICE.url
          : d.url,
        checked: explicit ? checked.has(d.id) : true,
      }));
    // Production opts in to keeping one trusted loopback target available;
    // tests remain isolated unless they explicitly request local discovery.
    if (opts.autoLocal === true && !this._devices.some((d) => isLocalUrl(d.url))) {
      this._devices.push({ ...DEFAULT_LOCAL_DEVICE, checked: true });
    }

    this._clients = new Map();   // deviceId -> Client
    this._status = new Map();    // deviceId -> { state, lastError }
    this._level2 = new Map();    // deviceId -> { cwd, seq, sessions: Map<ref, {...}>, lastSeen }
    this._listingFresh = new Map(); // deviceId -> boolean: 本代 listing 首帧是否已有效就绪
    this._launchers = new Map(); // deviceId -> auth_ack.agent_launchers
    this._closes = new Map();    // `${deviceId}::${reqId}` -> { deviceId, reqId, uid, ref, ok, removed, relisted, timer }
    this._creates = new Map();   // `${deviceId}::${reqId}` -> deadline timer, awaiting create_agent_result
    this._sessionDetails = new Map(); // uid -> { name, title, cwd, rows, cols, status, provider }
    this._epochs = new Map();    // deviceId -> link generation, +1 each time a link becomes READY
    this._localHostIdentity = null; // { host_id, name, port } from /pair/whoami
    this._connected = false;
    this._deferTokenlessLocal = false;
    this._modelTimer = null;
    this._model = [];            // last aggregated model; its unchanged objects are used again
  }

  // ---- devices ----

  /** @returns {{id,name,url,hostId,checked,state,lastError}[]} ⛔ never carries token. */
  get devices() {
    return this._devices.map((d) => {
      const st = this._status.get(d.id);
      return {
        id: d.id,
        name: d.name,
        url: d.url,
        hostId: d.hostId ?? null,
        checked: d.checked,
        state: st?.state ?? ClientState.STOPPED,
        lastError: st?.lastError ?? null,
      };
    });
  }

  /**
   * A known `hostId` updates that host's record, checks it and reconnects it; anything else is a
   * new record. A loopback address is always a plain local record.
   * @returns {string} the deviceId
   */
  addDevice({ name, url, token, hostId, routes }) {
    const host = isHostId(hostId) && !isLocalUrl(url)
      ? { hostId, routes: dialOrder(routes).filter((route) => route !== url) }
      : null;
    const known = host && this._devices.find((d) => d.hostId === hostId);
    if (known) {
      known.checked = true;
      this.updateDevice(known.id, { name, url, token, routes: host.routes });
      this._persistDevices();
      if (this._connected) this.reconnect(known.id);
      this._emitDevices();
      return known.id;
    }
    const id = safeRandomUUID(this.cryptoImpl);
    this._devices.push({ id, name, url, token, ...host, checked: true });
    this._persistDevices();
    if (this._connected) this._spawn(id);
    this._emitDevices();
    this._scheduleModel();
    return id;
  }

  /** Name-only edits keep the socket; url/token/routes edits rebuild the connection. */
  updateDevice(id, patch = {}) {
    const d = this._devices.find((x) => x.id === id);
    if (!d) return false;
    const reconnect = (patch.url !== undefined && patch.url !== d.url)
      || (patch.token !== undefined && patch.token !== d.token)
      || (patch.routes !== undefined && patch.routes.join() !== (d.routes || []).join());
    if (!reconnect && (patch.name === undefined || patch.name === d.name)) return true;
    if (patch.name !== undefined) d.name = patch.name;
    if (patch.url !== undefined) d.url = patch.url;
    if (patch.token !== undefined) d.token = patch.token;
    if (patch.routes !== undefined) d.routes = patch.routes;
    this._persistDevices();
    if (reconnect) {
      // The replacement connection keeps mirroring what the open panes show.
      const previous = this._clients.get(id);
      const subscriptions = [...(previous?.activeSubscriptions || [])];
      this._kill(id);
      this._status.delete(id);
      if (this._connected) this._spawn(id);
      const next = this._clients.get(id);
      for (const [ref, dims] of next ? subscriptions : []) next.activeSubscriptions.set(ref, { ...dims });
      if (next && previous) next.everReady = previous.everReady;
    }
    this._emitDevices();
    this._scheduleModel();
    return true;
  }

  renameDevice(id, newName) {
    const trimmed = typeof newName === 'string' ? newName.trim() : '';
    if (!trimmed) return false;
    return this.updateDevice(id, { name: trimmed });
  }

  removeDevice(id) {
    const i = this._devices.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this._kill(id);
    this._devices.splice(i, 1);
    this._status.delete(id);
    this._level2.delete(id);
    this._launchers.delete(id);
    const prefix = `${id}::`;
    for (const uid of [...this._sessionDetails.keys()]) {
      if (uid.startsWith(prefix)) this._sessionDetails.delete(uid);
    }
    const checkedIds = this._devices.filter((x) => x.checked).map((x) => x.id);
    this._persistDevices(false);
    store.forgetDevice(id, this.storage, checkedIds);
    this._emitDevices();
    this._scheduleModel();
    return true;
  }

  /**
   * Persist the selection. While running, unchecking retires only this device's
   * link, catalog and pending requests (its subscription intent stays for the
   * panes that still own it); checking starts one fresh link that lists and
   * resumes that intent once. Stopped: the preference only.
   */
  setChecked(id, checked) {
    const d = this._devices.find((x) => x.id === id);
    const next = checked === true;
    if (!d || d.checked === next) return false;
    d.checked = next;
    store.saveCheckedDevices(this._devices.filter((x) => x.checked).map((x) => x.id), this.storage);
    if (this._connected) {
      if (next) this._resume(id);
      else this._retire(id);
    }
    this._emitDevices();
    this._scheduleModel();
    return true;
  }

  // ---- connections ----

  /**
   * Link every checked device (an explicit empty selection links none).
   * `deferTokenlessLocal`: this computer's own service without a token waits for one
   * (updateDevice) instead of opening an anonymous connection.
   */
  connectAll({ deferTokenlessLocal = false } = {}) {
    this._connected = true;
    if (deferTokenlessLocal) this._deferTokenlessLocal = true;
    for (const d of this._devices) {
      if (!this._clients.has(d.id)) this._spawn(d.id);
      else if (d.checked) this._clients.get(d.id).connect(); // no-op unless STOPPED
    }
  }

  disconnectAll() {
    this._connected = false;
    for (const id of [...this._clients.keys()]) this._kill(id);
    this._emitDevices();
  }

  /** Retry a checked device that gave up (bad token, explicit stop). */
  reconnect(id) {
    if (!this._devices.some((d) => d.id === id && d.checked)) return false;
    const c = this._clients.get(id);
    if (!c) {
      this._spawn(id);
      return true;
    }
    this._setStatus(id, { lastError: null, authRejected: false });
    c.connect();
    return true;
  }

  /** Connect all devices or retry/connect a specific device by ID. */
  connect(id) {
    if (!id) {
      this.connectAll();
      return true;
    }
    return this.reconnect(id);
  }

  /** Check if a device has a configured non-empty authentication token. */
  hasDeviceToken(id) {
    const d = this._devices.find((x) => x.id === id);
    return typeof d?.token === 'string' && d.token.length > 0;
  }

  /** Retrieve the device authentication token. */
  getDeviceToken(id) {
    const d = this._devices.find((x) => x.id === id);
    return typeof d?.token === 'string' ? d.token : '';
  }

  isReady(deviceId) {
    return this._clients.get(deviceId)?.isReady === true;
  }

  /**
   * Link generation of a uid that its checked, ready host lists in its current accepted
   * catalog; null otherwise. Delayed actions compare it before writing (H1/H2).
   */
  liveEpoch(uid) {
    const t = this._route(uid);
    if (!t?.client.isReady || this._listingFresh.get(t.deviceId) !== true
      || !this._devices.some((d) => d.id === t.deviceId && d.checked)
      || !t.client.sessionsByRef?.has(t.ref)) return null;
    return this._epochs.get(t.deviceId) ?? 0;
  }

  /** Space key of a live uid's directory in its host's current accepted catalog, or null. */
  liveSpaceKey(uid) {
    if (this.liveEpoch(uid) === null) return null;
    const t = this._route(uid);
    const w = (t.client.workspaces || []).find((x) => (x.sessions || []).some((s) => s.ref === t.ref));
    return w ? `${t.deviceId}::${normalizeCwd(w.cwd)}` : null;
  }

  /** Last catalog grid of a session's host pane, or null. */
  sessionGrid(uid) {
    const t = this._route(uid);
    const s = t?.client.session?.(t.ref);
    return Number.isInteger(s?.rows) && Number.isInteger(s?.cols) ? { rows: s.rows, cols: s.cols } : null;
  }

  /**
   * Explicitly hand pairing material to the QR modal. Prefer a reachable
   * non-loopback device, then fall back to this computer's record.
   * If that record's host identity is known, binds host_id and metadata (Issue #207); a paired
   * remote host carries its own identity and every route.
   * @returns {{v:number,url:string,token:string,ts_authkey:string,candidates:string[],host_id?:string,port?:number,name?:string}|null}
   */
  createPairingPayload() {
    const withToken = this._devices.filter((d) => typeof d.token === 'string' && d.token.length > 0);
    const local = findLocalDevice(this._devices);
    const source = withToken.find((d) => !isLocalUrl(d.url)) || withToken.find((d) => d === local) || withToken[0];
    if (!source) return null;
    const identity = source === local ? this._localHostIdentity : null;
    const routes = source.hostId ? dialList(source) : [];
    try {
      if (routes.length > 0) {
        return buildPairingPayload({
          url: routes[0],
          token: source.token,
          candidates: routes,
          host_id: source.hostId,
          name: source.name,
          port: probeTarget(routes[0]).port,
        });
      }
      return buildPairingPayload({
        url: source.url,
        token: source.token,
        host_id: identity?.host_id,
        name: identity?.name,
        port: identity?.port,
      });
    } catch {
      return null;
    }
  }

  /** Return a token-free QR draft when the local endpoint needs manual pairing. */
  createPairingDraft() {
    const source = findLocalDevice(this._devices) || this._devices[0];
    if (!source) return null;
    const identity = isLocalUrl(source.url) ? this._localHostIdentity : null;
    return {
      v: 1,
      url: source.url,
      token: '',
      ts_authkey: '',
      candidates: [source.url],
      ...(identity ? {
        host_id: identity.host_id,
        name: identity.name,
        port: identity.port,
      } : {}),
    };
  }

  setLocalHostIdentity(identity) {
    if (!identity || typeof identity !== 'object') {
      this._localHostIdentity = null;
      return;
    }
    this._localHostIdentity = {
      host_id: typeof identity.host_id === 'string' ? identity.host_id.trim() : '',
      name: typeof identity.name === 'string' ? identity.name.trim() : '',
      port: Number(identity.port) || 9900,
    };
  }

  getLocalHostIdentity() {
    return this._localHostIdentity;
  }

  /**
   * Eagerly or on-demand fetch local daemon identity from /pair/whoami (Issue #207).
   */
  async fetchLocalHostIdentity() {
    const localDevice = findLocalDevice(this._devices) || this._devices[0];
    if (!localDevice) return null;
    const fetchFn = this.fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') return null;

    try {
      let whoamiUrl = 'http://127.0.0.1:9900/pair/whoami';
      if (localDevice.url) {
        try {
          const u = new URL(localDevice.url);
          const host = u.hostname === 'localhost' ? '127.0.0.1' : (u.hostname || '127.0.0.1');
          const port = u.port || '9900';
          whoamiUrl = `http://${host}:${port}/pair/whoami`;
        } catch {}
      }

      const res = await fetchFn(whoamiUrl);
      if (!res || !res.ok) return null;
      const data = await res.json();
      if (data && data.host_id) {
        this.setLocalHostIdentity(data);
        return this._localHostIdentity;
      }
    } catch {
      return null;
    }
    return null;
  }

  /** Persist a manually supplied secure token for the next pairing handoff. */
  savePairingToken(token) {
    if (typeof token !== 'string' || token.length === 0) return false;
    const source = findLocalDevice(this._devices) || this._devices[0];
    if (!source) return false;
    source.token = token;
    this._persistDevices();
    return true;
  }

  // ---- aggregated model ----

  /** @returns {Object[]} AggregatedWorkspace[] for checked devices, sorted by device then cwd. */
  get workspaces() {
    const out = [];
    for (const d of this._devices) {
      if (!d.checked) continue;
      const client = this._clients.get(d.id);
      if (!client) continue;
      const lvl = this._level2.get(d.id);
      // 连接代新鲜度判定（2026-09-17 裁定）：
      // 客户端必须处于 READY 且已收到当前连接代的有效 listing 首帧；
      // 若处于断线、重连或重连后首帧未到，状态降级为 unknown，不报虚假 working。
      const devStatus = this._status.get(d.id);
      const isReady = devStatus ? devStatus.state === ClientState.READY : (client.isReady !== false);
      const isFresh = isReady && (this._listingFresh.has(d.id) ? this._listingFresh.get(d.id) === true : true);

      const workspaceGroups = new Map();
      for (const w of client.workspaces) {
        const normWcwd = normalizeCwd(w.cwd);
        let group = workspaceGroups.get(normWcwd);
        if (!group) {
          group = {
            cwd: normWcwd,
            sessionCount: w.session_count,
            aggregateState: w.aggregate_state,
            sessions: [],
          };
          workspaceGroups.set(normWcwd, group);
        }
        const live = lvl && normalizeCwd(lvl.cwd) === normWcwd ? lvl.sessions : null;
        for (const s of w.sessions || []) {
          const uid = `${d.id}::${s.ref}`;
          const detail = this._sessionDetails.get(uid);
          const x = live?.get(s.ref);

          // R1: 以 listing/list_delta 为全局单一真相源，绝不让旧 level2 压制全局状态
          // R4: 状态闭集归一化
          const effectiveSession = s.status ? s : (detail || s);
          const title = s.title || detail?.title || x?.title || '';
          const name = detail?.name ?? s.name;
          // level2 is newer than listing when it supplies a provider; if its
          // field is absent, retain the reliable listing DTO value.
          const provider = providerOf(name, x?.provider !== undefined ? x.provider : (s.provider || detail?.provider));
          // A plain terminal is neither busy nor idle, whatever the host reports.
          const status = isFresh && provider !== 'terminal' ? normalizeSessionStatus(effectiveSession, x) : 'unknown';

          group.sessions.push({
            uid,
            deviceId: d.id,
            deviceName: d.name,
            ref: s.ref,
            name,
            cwd: normalizeCwd(s.cwd || normWcwd),
            rows: s.rows ?? detail?.rows,
            cols: s.cols ?? detail?.cols,
            title,
            status,
            state: status,
            // Only the listing says which team a session is in; level2 and names never do.
            team: s.team || '',
            provider,
            ...(s.conversation !== undefined ? { conversation: s.conversation } : {}),
            ...(s.conversation_mode !== undefined ? { conversation_mode: s.conversation_mode } : {}),
          });
        }
        if (w.session_count !== undefined) {
          group.sessionCount = Math.max(group.sessionCount ?? 0, w.session_count);
        }
      }

      for (const [normWcwd, group] of workspaceGroups) {
        out.push({
          spaceKey: `${d.id}::${normWcwd}`,
          deviceId: d.id,
          deviceName: d.name,
          cwd: normWcwd,
          label: '',
          sessionCount: group.sessionCount ?? group.sessions.length,
          aggregateState: aggregateState(group.sessions),
          sessions: group.sessions,
        });
      }
    }
    out.sort((a, b) => (a.deviceName < b.deviceName ? -1 : a.deviceName > b.deviceName ? 1
      : a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0));
    return this._reuseModel(labelSpaces(out));
  }

  /** The model just built, with every session, workspace and list equal to the last one's kept as is. */
  _reuseModel(built) {
    const spaces = new Map(this._model.map((w) => [w.spaceKey, w]));
    const sessions = new Map(this._model.flatMap((w) => w.sessions.map((s) => [s.uid, s])));
    this._model = keepSame(this._model, built.map((w) => {
      const prev = spaces.get(w.spaceKey);
      return keepSame(prev, {
        ...w,
        sessions: keepSame(prev?.sessions, w.sessions.map((s) => keepSame(sessions.get(s.uid), s))),
      });
    }));
    return this._model;
  }

  /** Uids in the current accepted catalog of every checked, ready host; builds no model. */
  get liveUids() {
    const uids = new Set();
    for (const d of this._devices) {
      if (!d.checked || !this.hasCatalog(d.id)) continue;
      for (const ref of this._clients.get(d.id).sessionsByRef.keys()) uids.add(`${d.id}::${ref}`);
    }
    return uids;
  }

  space(spaceKey) {
    return this.workspaces.find((w) => isSameSpaceKey(w.spaceKey, spaceKey));
  }

  agent(uid) {
    for (const w of this.workspaces) {
      const s = w.sessions.find((x) => x.uid === uid);
      if (s) return s;
    }
    return undefined;
  }

  /** 直通查询指定会话状态快照 */
  getSessionStatus(uid) {
    const s = this.agent(uid);
    return s ? { status: s.status, state: s.state, title: s.title, provider: s.provider } : null;
  }

  /** 直通全域会话状态快照映射 */
  get globalSessionStatus() {
    const map = new Map();
    for (const w of this.workspaces) {
      for (const s of w.sessions || []) {
        map.set(s.uid, { status: s.status, state: s.state, title: s.title, provider: s.provider });
      }
    }
    return map;
  }

  /** Return only launchers advertised by this authenticated device, falling back to canonical defaults. */
  getAgentLaunchers(deviceId) {
    const advertised = this._launchers.get(deviceId);
    if (Array.isArray(advertised) && advertised.length > 0) {
      return advertised.map((launcher) => ({ ...launcher }));
    }
    return DEFAULT_LAUNCHERS.map((launcher) => ({ ...launcher }));
  }

  // ---- session actions (routed by uid) ----

  subscribe(uid, rows, cols, reason = 'user', opts = {}) {
    const t = this._route(uid);
    return t ? t.client.subscribe(t.ref, rows, cols, reason, opts) : false;
  }

  getPresence(uid) {
    const t = this._route(uid);
    return t ? t.client.presenceByRef.get(t.ref) || null : null;
  }

  unsubscribe(uid) {
    const t = this._route(uid);
    return t ? t.client.unsubscribe(t.ref) : false;
  }

  /** @returns {{deviceId:string,reqId:number}|null} */
  input(uid, text) {
    const t = this._route(uid);
    const reqId = t ? t.client.input(t.ref, text) : null;
    return reqId === null ? null : { deviceId: t.deviceId, reqId };
  }

  /** Send an already-uploaded absolute host path in attachment_path only. */
  inputAttachment(uid, path, text = '') {
    const t = this._route(uid);
    const reqId = t ? t.client.inputAttachment(t.ref, path, text) : null;
    return reqId === null ? null : { deviceId: t.deviceId, reqId };
  }

  inputBytes(uid, bytes) {
    const t = this._route(uid);
    const reqId = t ? t.client.inputBytes(t.ref, bytes) : null;
    return reqId === null ? null : { deviceId: t.deviceId, reqId };
  }

  /** Attach an already-uploaded absolute path without creating an input ack. */
  attachPreview(uid, path) {
    const t = this._route(uid);
    return t ? t.client.attachPreview(t.ref, path) : false;
  }

  /**
   * Request a new Agent on the exact device/workspace/anchor selected by UI. `openMode` 'gui' starts it
   * in its conversation; that request never falls back to a terminal.
   */
  createAgent({ deviceId, workspace, anchorRef, provider, name, bypass = false, extraArgs, openMode = 'terminal' }) {
    const client = this._clients.get(deviceId);
    const gui = openMode === 'gui';
    const request = { workspace, anchor_ref: anchorRef, provider, name, bypass, ...(extraArgs ? { extra_args: extraArgs } : {}) };
    const reqId = gui ? client?.createConversation(request) : client?.createAgent(request);
    if (reqId === null || reqId === undefined) return null;
    const key = `${deviceId}::${reqId}`;
    const timer = setTimeout(() => this._creates.delete(key), gui ? CONVERSATION_CREATE_TIMEOUT_MS : this.lifecycleTimeoutMs);
    timer.unref?.();
    this._creates.set(key, timer);
    return { deviceId, reqId };
  }

  /**
   * Request termination of exactly one uid; wire addressing stays bare ref.
   * The outcome arrives once through onCloseOutcome. This request belongs to
   * the connection it was written on: losing that connection fails it closed.
   */
  closeSession(uid) {
    const t = this._route(uid);
    const reqId = t?.client.closeSession(t.ref);
    if (reqId === null || reqId === undefined) return null;
    const close = { deviceId: t.deviceId, reqId, uid, ref: t.ref, ok: false, removed: false, relisted: false };
    close.timer = setTimeout(() => this._settleClose(close, 'timeout'), this.lifecycleTimeoutMs);
    close.timer.unref?.();
    this._closes.set(`${t.deviceId}::${reqId}`, close);
    return { deviceId: t.deviceId, reqId };
  }

  /**
   * Shared Ctrl+V / file-picker chain: upload once, then leave a preview — only
   * on the link generation the action started on.
   */
  async uploadAndPreview(uid, attachment, epoch = this.liveEpoch(uid)) {
    const t = this._route(uid);
    const d = this._devices.find((x) => x.id === t?.deviceId);
    if (!t || !d) throw new Error('未找到设备');
    if (epoch === null || this.liveEpoch(uid) !== epoch) throw new Error('未连接，图片未发送');
    const path = await uploadImage({
      // The address in use, not the saved one: only it has proved it may see the token.
      url: t.client.liveUrl || d.url,
      token: d.token,
      name: attachment?.name,
      mime: attachment?.mime,
      bytes: attachment?.bytes,
      nativeInvoke: this.nativeInvoke,
      fetchImpl: this.fetchImpl,
    });
    if (this.liveEpoch(uid) !== epoch) throw new Error('连接已变化，图片未发送');
    if (!this.attachPreview(uid, path)) throw new Error('未发送图片预览');
    return { path };
  }

  /** Whether the device's current link has delivered its session list. */
  hasCatalog(deviceId) {
    return this.isReady(deviceId) && this._listingFresh.get(deviceId) === true;
  }

  /** What a conversation needs of its live link, or null; the route is the address in use. */
  conversationLink(uid) {
    const epoch = this.liveEpoch(uid);
    if (epoch === null) return null;
    const { deviceId, client } = this._route(uid);
    return { route: client.liveUrl, token: this.getDeviceToken(deviceId), capabilities: client.capabilities, epoch };
  }

  /** Whether this device can start `provider` in its conversation. */
  supportsGui(deviceId, provider) {
    return this._clients.get(deviceId)?.capabilities.includes('agent_gui_v1') === true
      && this._launchers.get(deviceId)?.some((launcher) => launcher.provider === provider && launcher.supports_gui === true) === true;
  }

  /** @returns {number|null} the request's number, or null when it was not written */
  requestSlashCommands(uid) {
    const t = this._route(uid);
    return t ? t.client.requestSlashCommands(t.ref) : null;
  }

  /** @returns {boolean} whether the conversation frame was written; false on a host without conversations. */
  sendConversation(uid, type, payload) {
    return this._route(uid)?.client.sendControl(type, payload) ?? false;
  }

  /** @returns {{deviceId:string,reqId:number}|null} one named key, no Enter appended. */
  keys(uid, key) {
    const t = this._route(uid);
    const reqId = t ? t.client.keys(t.ref, key) : null;
    return reqId === null ? null : { deviceId: t.deviceId, reqId };
  }

  /** @returns {{deviceId:string,reqId:number}|null} */
  scrollback(uid, fromLine, count) {
    const t = this._route(uid);
    const reqId = t ? t.client.scrollback(t.ref, fromLine, count) : null;
    return reqId === null ? null : { deviceId: t.deviceId, reqId };
  }

  resize(uid, rows, cols, reason = 'fit') {
    const t = this._route(uid);
    return t ? t.client.resize(t.ref, rows, cols, reason) : false;
  }

  /** @returns {boolean} no ack; failure is an error frame. */
  scrollWheel(uid, delta) {
    const t = this._route(uid);
    return t ? t.client.scrollWheel(t.ref, delta) : false;
  }

  // ---- level2 (titles / status / provider) ----

  /**
   * Track one workspace's live second-level view. One cwd per device (the
   * server's level2WS is single-valued): a second call overwrites the first.
   */
  subscribeLevel2(spaceKey) {
    const sep = String(spaceKey).indexOf('::');
    if (sep < 0) return false;
    const deviceId = spaceKey.slice(0, sep);
    const rawCwd = spaceKey.slice(sep + 2);
    const cwd = normalizeCwd(rawCwd);
    const client = this._clients.get(deviceId);
    if (!client || cwd.length === 0) return false;
    const existing = this._level2.get(deviceId);
    if (existing?.cwd === cwd || (existing?.cwd && normalizeCwd(existing.cwd) === cwd)) return true; // already tracking: don't re-scan
    this._level2.set(deviceId, { cwd, seq: null, sessions: new Map(), lastSeen: 0 });
    this._scheduleModel();
    return client.subscribeLevel2(cwd);
  }

  unsubscribeLevel2(deviceId) {
    if (!deviceId) {
      let any = false;
      for (const [id, client] of this._clients) {
        if (this._level2.has(id)) {
          this._level2.delete(id);
          client.unsubscribeLevel2();
          any = true;
        }
      }
      if (any) this._scheduleModel();
      return any;
    }
    const id = String(deviceId).includes('::') ? deviceId.slice(0, deviceId.indexOf('::')) : deviceId;
    const client = this._clients.get(id);
    if (!client) return false;
    this._level2.delete(id);
    this._scheduleModel();
    return client.unsubscribeLevel2();
  }

  // ---- internals ----

  _route(uid) {
    const sep = String(uid).indexOf('::');
    if (sep < 0) return null;
    const deviceId = uid.slice(0, sep);
    const client = this._clients.get(deviceId);
    return client ? { deviceId, ref: uid.slice(sep + 2), client } : null;
  }

  /** New Client for the device; only a checked device connects (an unchecked one holds intent). */
  _spawn(deviceId) {
    const d = this._devices.find((x) => x.id === deviceId);
    if (!d) return;
    const local = isLocalUrl(d.url);
    const token = typeof d.token === 'string' ? d.token : '';
    if (!local && token.length === 0) {
      this._status.set(deviceId, { state: ClientState.STOPPED, lastError: 'token required' });
      this._emitDevices();
      return;
    }
    if (isLocalDevice(d) && token.length === 0 && this._deferTokenlessLocal) {
      this._status.set(deviceId, { state: ClientState.STOPPED, lastError: null });
      this._emitDevices();
      return;
    }
    const live = () => this._clients.get(deviceId) === client;
    const client = new Client({
      url: d.url,
      token,
      ...(d.hostId ? {
        routes: dialList(d),
        prove: (url) => proveRoute({ url, hostId: d.hostId, token, probe: this.hostProbe, cryptoImpl: this.cryptoImpl }),
      } : {}),
      wsFactory: this.wsFactory,
      backoff: this.backoff,
      // Client drops events of its own retired sockets; this drops every event of a
      // replaced or removed Client (its frames, acks and close status describe a
      // connection the device no longer has, and its req ids restart in the successor).
      onStateChange: (s) => { if (live()) this._onState(deviceId, s); },
      onFrame: (type, payload) => { if (live()) this._onFrame(deviceId, type, payload); },
      onBinary: (frame) => { if (live()) this.onBinary({ deviceId, uid: `${deviceId}::${frame.ref}`, frame }); },
      onLocalError: (code, message) => { if (live()) this.onError({ deviceId, code, message }); },
      onInputResult: (reqId, ok, reason) => { if (live()) this.onInputResult({ deviceId, reqId, ok, reason }); },
      // A rejected token closes the socket right after auth_ack; keep the
      // actionable cause instead of the generic "WebSocket closed (1005)".
      onConnectionIssue: (reason) => {
        if (!live() || this._status.get(deviceId)?.authRejected) return;
        this._setStatus(deviceId, { lastError: reason });
      },
    });
    this._clients.set(deviceId, client);
    this._launchers.set(deviceId, []);
    this._listingFresh.set(deviceId, false);
    this._status.set(deviceId, { state: ClientState.STOPPED, lastError: null });
    if (d.checked) client.connect();
  }

  /** Uncheck while running: stop this link and forget its catalog; keep subscription intent. */
  _retire(deviceId) {
    const client = this._clients.get(deviceId);
    if (!client) return;
    // STOPPED fails this host's closes/creates and pending inputs (via _onState / core).
    client.disconnect();
    client.sessionsByRef.clear();
    client.workspaces = [];
    const prefix = `${deviceId}::`;
    for (const uid of [...this._sessionDetails.keys()]) {
      if (uid.startsWith(prefix)) this._sessionDetails.delete(uid);
    }
  }

  /** Check while running: one fresh link (list + replay of still-owned subscriptions). */
  _resume(deviceId) {
    const client = this._clients.get(deviceId);
    if (!client) {
      this._spawn(deviceId);
      return;
    }
    this._setStatus(deviceId, { lastError: null, authRejected: false });
    client.connect();
  }

  _kill(deviceId) {
    const c = this._clients.get(deviceId);
    if (!c) return;
    c.disconnect();
    this._clients.delete(deviceId);
    this._level2.delete(deviceId);
    this._listingFresh.delete(deviceId);
    this._launchers.delete(deviceId);
  }

  /**
   * Ask a connected paired host for its other addresses. Each one is saved only after it proved
   * itself, for the next race; the current connection stays. Failures are silent.
   */
  async _learnRoutes(deviceId) {
    const client = this._clients.get(deviceId);
    const find = () => this._devices.find((x) => x.id === deviceId);
    const { hostId, token } = find();
    try {
      const reply = await askWhoami(this.hostProbe, probeTarget(client.liveUrl));
      if (reply.host_id !== hostId || !Array.isArray(reply.addresses)) return;
      const scheme = new URL(client.liveUrl).protocol;
      const known = dialList(find());
      const fresh = dialOrder(reply.addresses.map((ip) => `${scheme}//${ip}:${reply.port}/ws`))
        .filter((url) => !known.includes(url));
      const proven = (await Promise.all(fresh.map((url) => (
        proveRoute({ url, hostId, token, probe: this.hostProbe, cryptoImpl: this.cryptoImpl }).then(() => url, () => null)
      )))).filter(Boolean);
      const d = find();
      // Paired again meanwhile: these proofs belong to the previous identity or token.
      if (proven.length === 0 || d?.hostId !== hostId || d.token !== token) return;
      d.routes = dialOrder([...(d.routes || []), ...proven]).filter((url) => url !== d.url);
      const current = this._clients.get(deviceId);
      if (current?.routes) current.routes = dialList(d);
      this._persistDevices(false);
    } catch { /* the known routes stay as they are */ }
  }

  _onState(deviceId, state) {
    // Reconnect replays level2_subscribe, and the server restarts its seq with
    // it — forget the old one so the first frame back isn't read as a gap.
    const lvl = this._level2.get(deviceId);
    if (lvl && state === ClientState.READY) lvl.seq = null;
    const ok = state === ClientState.READY;
    if (ok) this._epochs.set(deviceId, (this._epochs.get(deviceId) ?? 0) + 1);
    if (!ok) {
      // Requests written on the lost connection can no longer be answered on it.
      for (const close of [...this._closes.values()]) {
        if (close.deviceId === deviceId) this._settleClose(close, 'disconnected');
      }
      for (const key of [...this._creates.keys()]) if (key.startsWith(`${deviceId}::`)) this._retireCreate(key);
      this._listingFresh.set(deviceId, false);
      const client = this._clients.get(deviceId);
      // Before the first link there was nothing to lose: panes keep the size they registered.
      if (client?.everReady) {
        const subKeys = client.activeSubscriptions?.keys ? [...client.activeSubscriptions.keys()] : [];
        const presKeys = client.presenceByRef?.keys ? [...client.presenceByRef.keys()] : [];
        const activeRefs = new Set([...subKeys, ...presKeys]);
        for (const ref of activeRefs) {
          this.onPresenceUpdate({
            deviceId,
            uid: `${deviceId}::${ref}`,
            ref,
            hasMobile: false,
            mobileCount: 0,
            desktopCount: 0,
            disconnected: true,
          });
        }
        client.presenceByRef?.clear?.();
      }
    }
    if (!ok && (this._launchers.get(deviceId)?.length || 0) > 0) {
      this._launchers.set(deviceId, []);
      this.onCapabilityChange(deviceId);
    }
    this._setStatus(deviceId, { state, lastError: ok ? null : undefined, authRejected: ok ? false : undefined });
    this._scheduleModel();
    if (ok && this._devices.find((d) => d.id === deviceId)?.hostId) this._learnRoutes(deviceId);
  }

  _recordListingSessions(deviceId, payload) {
    const liveRefs = new Set();
    for (const w of payload.workspaces || []) {
      const canonicalCwd = normalizeCwd(w.cwd);
      for (const s of w.sessions || []) {
        liveRefs.add(s.ref);
        const uid = `${deviceId}::${s.ref}`;
        const canonicalSessionCwd = s.cwd ? normalizeCwd(s.cwd) : canonicalCwd;
        this._sessionDetails.set(uid, {
          ...s,
          cwd: canonicalSessionCwd,
        });
      }
    }
    const prefix = `${deviceId}::`;
    for (const uid of [...this._sessionDetails.keys()]) {
      if (uid.startsWith(prefix) && !liveRefs.has(uid.slice(prefix.length))) {
        this._sessionDetails.delete(uid);
      }
    }
  }

  _recordDeltaSessions(deviceId, payload) {
    for (const s of payload.added_sessions || []) {
      const uid = `${deviceId}::${s.ref}`;
      this._sessionDetails.set(uid, {
        ...s,
        cwd: s.cwd ? normalizeCwd(s.cwd) : s.cwd,
      });
    }
    for (const s of payload.changed_sessions || []) {
      const uid = `${deviceId}::${s.ref}`;
      const existing = this._sessionDetails.get(uid);
      const canonicalCwd = s.cwd ? normalizeCwd(s.cwd) : existing?.cwd;
      this._sessionDetails.set(uid, {
        ...existing,
        ...s,
        cwd: canonicalCwd || existing?.cwd || s.cwd,
        name: s.name !== undefined ? s.name : existing?.name,
        title: s.title !== undefined ? s.title : existing?.title,
      });
    }
    for (const ref of payload.removed_refs || []) {
      const uid = `${deviceId}::${ref}`;
      this._sessionDetails.delete(uid);
    }
  }

  _onFrame(deviceId, type, payload) {
    if (isConversationFrame(type) || type === 'slash_commands_result') {
      this.onConversation({ uid: `${deviceId}::${payload.ref}`, type, payload });
      return;
    }
    switch (type) {
      case 'auth_ack':
        this._launchers.set(deviceId, payload.ok === true && Array.isArray(payload.agent_launchers)
          ? payload.agent_launchers : []);
        this.onCapabilityChange(deviceId);
        if (payload.ok !== true) {
          const message = 'token 无效或已过期';
          this._setStatus(deviceId, { lastError: message, authRejected: true });
          this.onError({ deviceId, code: 'auth', message });
        }
        return;
      case 'listing': {
        const pending = this._pendingCloseUids(deviceId);
        this._listingFresh.set(deviceId, true);
        this._recordListingSessions(deviceId, payload);
        const listed = new Set((payload.workspaces || []).flatMap((w) => (w.sessions || []).map((s) => s.ref)));
        // A reply to a list sent before the close describes the catalog before it.
        this._closeEvidence(deviceId, (ref) => !listed.has(ref), payload.req_id);
        this._emitCatalog(deviceId, pending);
        return;
      }
      case 'list_delta': {
        const pending = this._pendingCloseUids(deviceId);
        this._recordDeltaSessions(deviceId, payload);
        // Mirrors the core apply order: removed_refs wins over added/changed.
        const removed = new Set(payload.removed_refs || []);
        const present = new Set([...(payload.added_sessions || []), ...(payload.changed_sessions || [])].map((s) => s.ref));
        this._closeEvidence(deviceId, (ref) => (removed.has(ref) ? true : present.has(ref) ? false : undefined));
        this._emitCatalog(deviceId, pending);
        return;
      }
      case 'presence_update': {
        const uid = `${deviceId}::${payload.ref}`;
        this.onPresenceUpdate({
          deviceId,
          uid,
          ref: payload.ref,
          hasMobile: payload.has_mobile === true,
          mobileCount: payload.mobile_count ?? 0,
          desktopCount: payload.desktop_count ?? 0,
          disconnected: payload.disconnected === true,
        });
        return;
      }
      case 'conversation_created':
      case 'create_agent_result':
        this._retireCreate(`${deviceId}::${payload.req_id}`);
        this.onLifecycleResult({ deviceId, kind: type, reqId: payload.req_id, payload });
        return;
      case 'close_session_result': {
        const close = this._closes.get(`${deviceId}::${payload.req_id}`);
        // Stale, another request's number, or a repeat/contradiction after ok: the
        // accepted close now waits only for its catalog.
        if (!close || close.ok) return;
        if (payload.ok !== true) {
          this._settleClose(close, isUnsupported(payload.code, payload.reason) ? 'unsupported' : 'failed', payload.reason || null);
        } else {
          close.ok = true;
          if (close.removed) this._settleClose(close, 'closed');
          else if (!close.relisted) {
            // The host may have folded a pre-close list into a post-close scan and
            // skipped the delta: ask once for a catalog that answers after this close.
            close.relisted = true;
            this._clients.get(deviceId)?.list();
          }
        }
        return;
      }
      case 'level2_frame':
      case 'level2_heartbeat': {
        const lvl = this._level2.get(deviceId);
        if (!lvl || normalizeCwd(lvl.cwd) !== normalizeCwd(payload.workspace)) return; // stale: we moved on
        const gap = lvl.seq !== null && payload.seq !== lvl.seq + 1;
        lvl.seq = payload.seq;
        lvl.lastSeen = Date.now();
        if (type === 'level2_frame') {
          // Whole-view replacement, not a delta (§2.5).
          lvl.sessions = new Map((payload.sessions || []).map((s) => [s.ref, s]));
          this._scheduleModel();
        }
        if (gap) {
          lvl.seq = null;
          this._clients.get(deviceId)?.subscribeLevel2(lvl.cwd);
        }
        return;
      }
      case 'error': {
        // An unnumbered error never settles, clears or times anything: it cannot
        // be told apart from, say, a scroll_wheel refusal. A bare generic one on
        // the host whose single lifecycle request is a close still awaiting its
        // typed result is surfaced as a qualified warning; the close stays pending.
        const closes = [...this._closes.values()].filter((c) => c.deviceId === deviceId && !c.ok);
        const creating = [...this._creates.keys()].some((key) => key.startsWith(`${deviceId}::`));
        const hint = isUnsupported(payload.code, payload.reason) && isGenericUnsupported(payload.reason)
          && closes.length === 1 && !creating;
        this.onError(hint
          ? { deviceId, code: CLOSE_MAYBE_UNSUPPORTED, message: payload.reason || payload.code, uid: closes[0].uid, reqId: closes[0].reqId }
          : { deviceId, code: payload.code, message: payload.reason || payload.code });
        return;
      }
      default:
    }
  }

  _pendingCloseUids(deviceId) {
    return new Set([...this._closes.values()].filter((c) => c.deviceId === deviceId).map((c) => c.uid));
  }

  /** This host's complete accepted catalog, wire order; cwd = session dir, else its parent dir. */
  _emitCatalog(deviceId, pendingCloseUids) {
    // Queue first: the catalog listener may flush this exact update for a create.
    this._scheduleModel();
    const client = this._clients.get(deviceId);
    if (!client || !this._devices.some((d) => d.id === deviceId && d.checked)) return;
    const parent = new Map();
    for (const w of client.workspaces || []) for (const s of w.sessions || []) parent.set(s.ref, w.cwd);
    const sessions = [...(client.sessionsByRef?.values() || [])].map((s) => {
      const uid = `${deviceId}::${s.ref}`;
      const detail = this._sessionDetails.get(uid);
      const name = detail?.name ?? s.name;
      return {
        uid,
        deviceId,
        ref: s.ref,
        cwd: windowsToWsl(detail?.cwd || s.cwd || parent.get(s.ref) || ''),
        name: typeof name === 'string' ? name : '',
      };
    });
    this.onWorkspaceCatalog({ deviceId, sessions, pendingCloseUids });
  }

  /** Latest same-host catalog fact per pending close: true = ref gone, false = ref present again. */
  _closeEvidence(deviceId, isGone, listReqId) {
    for (const close of [...this._closes.values()]) {
      if (close.deviceId !== deviceId) continue;
      const gone = isGone(close.ref);
      // Presence always vetoes; absence counts only from a catalog asked for after the close.
      if (gone === undefined || (gone && listReqId < close.reqId)) continue;
      close.removed = gone;
      if (close.ok && gone) this._settleClose(close, 'closed');
    }
  }

  _retireCreate(key) {
    clearTimeout(this._creates.get(key));
    this._creates.delete(key);
  }

  _settleClose(close, outcome, reason = null) {
    const key = `${close.deviceId}::${close.reqId}`;
    if (this._closes.get(key) !== close) return;
    this._closes.delete(key);
    clearTimeout(close.timer);
    this.onCloseOutcome({ deviceId: close.deviceId, reqId: close.reqId, uid: close.uid, outcome, reason });
  }

  _setStatus(deviceId, patch) {
    const next = { ...(this._status.get(deviceId) || { state: ClientState.STOPPED, lastError: null, authRejected: false }) };
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) next[k] = v;
    this._status.set(deviceId, next);
    this._emitDevices();
  }

  _emitDevices() {
    this.onDeviceChange(this.devices);
  }

  /** A successful create can skip the wait, never the accepted catalog. */
  flushCreated(uid, epoch) {
    if (this._modelTimer === null || epoch === null || this.liveEpoch(uid) !== epoch) return;
    clearTimeout(this._modelTimer);
    this._publishModel();
  }

  _publishModel() {
    this._modelTimer = null;
    this.onModelChange(this.workspaces);
  }

  /** Several devices push at once; coalesce so the UI re-renders once. */
  _scheduleModel() {
    if (this._modelTimer) return;
    this._modelTimer = setTimeout(() => this._publishModel(), this.modelDebounceMs);
    if (this._modelTimer.unref) this._modelTimer.unref();
  }

  _persistDevices(saveChecked = true) {
    store.saveDevices(this._devices, this.storage);
    if (saveChecked) {
      store.saveCheckedDevices(this._devices.filter((d) => d.checked).map((d) => d.id), this.storage);
    }
  }
}

export { ClientState };

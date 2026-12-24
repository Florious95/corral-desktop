import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';
import { TerminalIcon } from '../../lib/icons.jsx';
import { TerminalView } from '../../term/TerminalView.js';
import { SameWidthController } from '../../term/sameWidth.js';
import { geomTrace, bookOf, isGeomTraceEnabled } from '../../term/geomTrace.js';
import { NativeInputPump } from '../../term/nativeInput.js';
import { WheelAccumulator } from '../../term/wheelScroll.js';
import { BINARY_KIND } from '../../core/binary.js';
import { fetchOlder, acceptScrollback } from '../../../deps/corral-core/web/js/scrollback.js';
import { parseAnsi } from './ansi.js';
import { MOBILE_GRID, PRESENCE_MODE } from '../../core/presence.js';
import { computeGridDimensions, displayDensity, terminalRowPixels } from '../../term/fontMetrics.js';
import { terminalFontFamily } from '../../term/terminalFont.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';
import { settledWorkspaceResize } from '../../term/workspaceGrid.js';

export { MOBILE_GRID, PRESENCE_MODE };

/** A dialog, menu or text editor outside the terminal stage keeps the keyboard (H2). */
function focusHeldElsewhere() {
  const el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el || el.closest?.('.terminal-stage')) return false;
  return Boolean(el.closest?.('[role="dialog"], [role="menu"]')
    || el.matches?.('input, textarea, select, [contenteditable="true"]'));
}

/** scrollback 请求没等到回复时的兜底解锁（ms）。不解锁的话历史面板会永久卡在 pending。 */
const SCROLLBACK_TIMEOUT_MS = 10000;
/**
 * A host pane already at a resized grid sends no reflow snapshot; stop waiting after this.
 * Core may take up to 800ms (reflow hard cap) before a changed-grid snapshot, so the wait
 * outlasts that budget.
 */
const RESIZE_SNAPSHOT_GRACE_MS = 1000;

/** A pane starts in takeover unless a phone is already watching the session. */
const initialPresenceMode = (client) => (
  client?.getPresence?.()?.hasMobile === true ? PRESENCE_MODE.AVOIDANCE : PRESENCE_MODE.TAKEOVER
);

/** 当前显示密度；缩放改变或窗口移到另一块屏幕时更新。 */
function useDisplayDensity() {
  const [density, setDensity] = useState(displayDensity);
  useEffect(() => {
    const query = window.matchMedia?.(`(resolution: ${density}dppx)`);
    const update = () => setDensity(displayDensity());
    query?.addEventListener?.('change', update);
    return () => query?.removeEventListener?.('change', update);
  }, [density]);
  return density;
}

/**
 * 一个分裂列的终端视图：网格落定后 subscribe → 同宽 snapshot 清屏重建 → delta 追加；
 * 容器尺寸变化 → fit 落定 → 重发 subscribe（resize 在几何未变时 no-op 不补快照）；
 * 捕获宽度 ≠ 网格宽度的帧 ⛔ 不画进 xterm（裁定 2026-08-23 同宽不变量）。
 * 上滚到顶 → 协议 scrollback 分页拉取，渲染进独立只读面板（⛔ 绝不写进活的 xterm 网格，§3.3）；
 * 面板借用侧栏那一列，不盖终端。
 *
 * @param {Object} props
 * @param {Object} props.agent          Agent（UI-SPEC §0）；`agent.key` 变化才会重挂
 * @param {Object} props.client         会话句柄，由 App 从 DeviceManager 适配。需提供：
 *                                      `isReady:boolean`、`subscribe(addr,rows,cols)`、
 *                                      `unsubscribe(addr)`、`resize(addr,rows,cols)`、
 *                                      `scrollback(addr,fromLine,count) -> reqId|{reqId}|null`、
 *                                      `onBinary(handler) -> 退订函数`（只投递本列的帧）
 * @param {string} [props.addr]         寻址键，默认 `agent.ref`（DeviceManager 走 uid 时传 agent.key）
 * @param {(handler:(frame:Object)=>void) => (() => void)} [props.subscribeBinary]
 *                                      可选：外部帧流订阅；不传则用 `client.onBinary`
 * @param {boolean} [props.focused]     是否为键盘焦点列（映射到 xterm focus/blur）
 * @param {(rows:number, cols:number) => void} [props.onResize]
 * @param {(text:string) => void} [props.onText]
 * @param {(key:string) => void} [props.onKey]
 * @param {(bytes:Uint8Array) => void} [props.onBytes]
 * @param {() => void} [props.onEnter]
 * @param {() => void} [props.onCtrlV]
 * @param {(event:ClipboardEvent) => void} [props.onPaste]
 * @param {HTMLElement|null} [props.historyDock]  历史面板的容器；轮到本窗格显示时才有
 * @param {(uid:string, close:() => void) => void} [props.onShowHistory]
 * @param {(uid:string) => void} [props.onHideHistory]
 * @param {number} [props.streamRun]        a higher number: the host ended this stream; subscribe again
 * @param {string} props.agent.provider     Cursor uses a software input cursor; hide its parked xterm cursor
 */
export default function TerminalPane({
  agent, client, addr, subscribeBinary, focused = false, interactive, onResize,
  onText, onKey, onBytes, onEnter,
  onCtrlV, onPaste, onForceTextPaste, onDirectory,
  fontFamily, fontSize,
  containerWidth, containerHeight,
  isVisible = true,
  historyDock = null, onShowHistory, onHideHistory,
  streamRun = 0,
}) {
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  const gRef = useRef(null);
  const clientRef = useRef(client);
  const subRef = useRef(subscribeBinary);
  const onResizeRef = useRef(onResize);
  clientRef.current = client;
  subRef.current = subscribeBinary;
  onResizeRef.current = onResize;

  const [ready, setReady] = useState(false);
  const [renderDiag, setRenderDiag] = useState({ rendered: false, renderer: 'dom', canvasCount: 0 });
  const [history, setHistory] = useState(null);   // { fromLine, lineCount, text }
  const [hint, setHint] = useState('');
  const [, setGridShown] = useState('');         // re-render when the grid (data-cols / data-rows) changes
  // The mode sets the body's padding, so it must be right before the first measurement.
  const [presenceMode, setPresenceMode] = useState(() => initialPresenceMode(client));
  const onTextRef = useRef(onText);
  const onKeyRef = useRef(onKey);
  const onBytesRef = useRef(onBytes);
  const onEnterRef = useRef(onEnter);
  const onCtrlVRef = useRef(onCtrlV);
  const onPasteRef = useRef(onPaste);
  const onForceTextPasteRef = useRef(onForceTextPaste);
  const onDirectoryRef = useRef(onDirectory);
  onDirectoryRef.current = onDirectory;
  const pendingFocusRef = useRef(false);
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const lastWidthRef = useRef(0);
  const lastHeightRef = useRef(0);
  const syncRenderSleepRef = useRef(null);
  const resubscribeRef = useRef(null);
  const releaseRef = useRef(null);
  onTextRef.current = onText;
  onKeyRef.current = onKey;
  onBytesRef.current = onBytes;
  onEnterRef.current = onEnter;
  onCtrlVRef.current = onCtrlV;
  onPasteRef.current = onPaste;
  onForceTextPasteRef.current = onForceTextPaste;

  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;

  // 窗格点击物理聚焦唤醒入口（裁决 §4.3, §4.4, §4.5）
  const handlePaneMouseDown = useCallback((e) => {
    // 只有主键（左键）有效点击可交互终端内容才同步请求聚焦
    if (e.button !== 0) return;
    // H2: only the live focused pane takes the keyboard (a live sibling gets it via App
    // focus). Liveness is the host's current catalog, not the last rendered projection.
    if (!focusedRef.current || interactiveRef.current === false) return;
    if (clientRef.current?.liveEpoch && clientRef.current.liveEpoch() === null) return;
    // 排除项：点击历史面板及其文字、按钮、表单控件等不抢焦点
    if (e.target?.closest?.('.terminalpane-history, button, input, select, textarea, [data-no-focus="true"]')) {
      return;
    }
    const view = viewRef.current;
    if (view) {
      view.focus();
    } else {
      pendingFocusRef.current = true;
    }
  }, []);

  const target = addr || agent.ref;

  // 清理先于别的窗格登记，换标签时不会误关另一份。
  const historyShown = history !== null && isVisible !== false;
  const historyUid = agent.key;
  useLayoutEffect(() => {
    if (!historyShown) return undefined;
    onShowHistory?.(historyUid, () => { setHistory(null); setHint(''); });
    return () => onHideHistory?.(historyUid);
  }, [historyShown, historyUid, onShowHistory, onHideHistory]);
  const density = useDisplayDensity();

  const loadHistory = useCallback(() => {
    const g = gRef.current;
    if (!g || g.pendingScrollback) return;      // 单请求在飞
    fetchOlder(() => g, {
      onLoading: (n) => setHint(`加载 ${n} 行历史…`),
      onError: () => setHint('历史未发出：连接未就绪'),
    });
    const pending = g.pendingScrollback;
    if (!pending) return;
    clearTimeout(g.timer);
    g.timer = setTimeout(() => {
      if (g.pendingScrollback === pending) {
        g.pendingScrollback = null;
        setHint('历史未收到回执');
      }
    }, SCROLLBACK_TIMEOUT_MS);
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    let flashTimer = null;
    const showUnsupported = (label) => {
      setHint(`协议发不了：${label}`);
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => setHint(''), 2500);
    };
    // 1. 首帧几何前置纯数学投影（彻底消灭 80x24 与 46x44 盲订）：
    const paddingX = 10;
    const paddingY = 0;
    const effectiveW = host.clientWidth || (containerWidth ? Math.max(0, containerWidth - paddingX) : 0);
    const effectiveH = host.clientHeight || (containerHeight ? Math.max(0, containerHeight - paddingY) : 0);

    let initialCols = null;
    let initialRows = null;
    if (effectiveW > 0 && effectiveH > 0) {
      lastWidthRef.current = effectiveW;
      lastHeightRef.current = effectiveH;
      const grid = computeGridDimensions({
        width: effectiveW,
        height: effectiveH,
        fontFamily: terminalFontFamily(fontFamily),
        fontSize,
      });
      initialCols = grid.cols;
      initialRows = grid.rows;
    }

    // Link generation the pending input batch was typed on: buffered text, keys, bytes
    // or Enter from an older link (or typed while offline) never reach a newer one (H1/H2).
    let typedEpoch = null;
    const seedEpoch = () => {
      // A new batch starts when nothing is buffered; a continuing one keeps its origin.
      if (!pump.pending) typedEpoch = clientRef.current?.liveEpoch ? clientRef.current.liveEpoch() : undefined;
    };
    const pump = new NativeInputPump({
      deferText: nativeCapabilities.platform !== 'macos',
      sendText: (text) => onTextRef.current?.(text, typedEpoch),
      sendKey: (key) => onKeyRef.current?.(key, typedEpoch),
      sendBytes: (bytes) => onBytesRef.current?.(bytes, typedEpoch),
      sendEnter: () => onEnterRef.current?.(typedEpoch),
      onUnsupported: showUnsupported,
    });
    const gate = new SameWidthController();
    let firstSub = true;
    let lastSubscribe = null;
    let resizeGraceTimer = null;
    // Live deltas received while a resize waits for its reflow snapshot: superseded by
    // that snapshot (old geometry), or painted in order when none comes (same grid).
    let heldDeltas = [];

    // 默认进入 TAKEOVER 模式，首订携带最终真实尺寸，彻底消除 500ms 盲等与二次弹跳
    let currentMode = initialPresenceMode(clientRef.current);
    const isMobileActive = currentMode === PRESENCE_MODE.AVOIDANCE;
    setPresenceMode(currentMode);
    if (!isMobileActive && initialCols && initialRows) {
      gate.settle(initialRows, initialCols);
    }

    let isManualReflowing = false;
    // D1: 'preview' while a stage divider is held (signalled by SplitPanes).
    let dividerPhase = null;
    // A settled divider step not yet reflected in this host's size: its next
    // measurement is a real layout change even when it is only 1px.
    let dividerStepPending = false;
    // A fit landed while the divider was held: its grid was not adopted (the committed
    // receive grid keeps painting deltas), so the view is re-fitted once the hold ends.
    let heldFit = false;
    let view;
    // Registered before the link was ready: the first connection sends this size without knowing
    // whether a phone is watching.
    let sizedBeforeLink = false;
    let released = false;
    releaseRef.current = () => {
      if (released) return;
      released = true;
      clientRef.current?.unsubscribe(target);
    };
    const sendIfNeeded = (act, reason, { force = false } = {}) => {
      if (released) return;
      const tracing = isGeomTraceEnabled();
      const fit = view?.lastFit || {};
      if (tracing) geomTrace('derived', {
        ref: target,
        container_width_px: fit.container_width_px ?? null,
        cell_width_px: fit.cell_width_px ?? null,
        derived_cols: fit.derived_cols ?? (act && act.cols) ?? (gate.grid && gate.grid.cols) ?? null,
        derived_rows: fit.derived_rows ?? (act && act.rows) ?? (gate.grid && gate.grid.rows) ?? null,
        last_sent_cols: gate.sent ? gate.sent.cols : null,
        last_sent_rows: gate.sent ? gate.sent.rows : null,
      });
      if (!act || act.type !== 'subscribe') {
        if (tracing) geomTrace('subscribe', {
          ref: target,
          rows: gate.grid ? gate.grid.rows : null,
          cols: gate.grid ? gate.grid.cols : null,
          reason,
          ok: false,
          skipped: 'gate_none',
          grid_cols: gate.grid ? gate.grid.cols : null,
          ...bookOf(target),
        });
        return;
      }
      const subscribeKey = `${target}:${act.rows}x${act.cols}`;
      // An already subscribed stream changes grid with one settled `resize` (D1/W4):
      // never while a divider is held, never to the same grid, no re-subscribe.
      const ready = clientRef.current?.isReady === true;
      if (!force && gate.sent && ready) {
        const next = settledWorkspaceResize({
          phase: dividerPhase === 'preview' ? 'preview' : 'settled',
          ready,
          subscribed: true,
          desktopOwns: currentMode === PRESENCE_MODE.TAKEOVER,
          lastSent: gate.sent,
          next: { rows: act.rows, cols: act.cols },
        });
        // A host pane that changes size reflows and answers with a fresh snapshot
        // (sameWidth C); one already at that grid answers nothing and keeps sending
        // deltas, so the wait for a snapshot is bounded.
        if (next && clientRef.current?.resize(target, next.rows, next.cols, reason) !== false) {
          lastSubscribe = subscribeKey;
          const paneGrid = clientRef.current?.sessionGrid?.();
          gate.noteResized(next.rows, next.cols, { hostMatches: paneGrid?.rows === next.rows && paneGrid?.cols === next.cols });
          clearTimeout(resizeGraceTimer);
          resizeGraceTimer = gate.awaitingSnapshot
            ? setTimeout(() => {
              resizeGraceTimer = null;
              const held = heldDeltas;
              heldDeltas = [];
              if (gate.settleWithoutSnapshot()) for (const data of held) view.writeDelta(data);
            }, RESIZE_SNAPSHOT_GRACE_MS)
            : null;
        }
        return;
      }
      if (!force && lastSubscribe === subscribeKey) {
        if (tracing) geomTrace('subscribe', {
          ref: target,
          rows: act.rows,
          cols: act.cols,
          reason,
          ok: false,
          skipped: 'same_geometry',
          ...bookOf(target),
        });
        return;
      }
      const sent = clientRef.current?.subscribe(target, act.rows, act.cols, reason, {
        client_type: 'desktop',
        retain_pane_size: true,
      });
      if (sent === false) return;
      if (!ready) sizedBeforeLink = true;
      lastSubscribe = subscribeKey;
      gate.noteSent(act.rows, act.cols);
    };
    // A recovery subscribe is intentional even at the same geometry; all
    // ordinary settled-grid callbacks still pass through the dedupe gate.
    const resubscribe = (reason) => {
      const grid = gate.grid;
      if (grid) sendIfNeeded({ type: 'subscribe', rows: grid.rows, cols: grid.cols }, reason, { force: true });
    };
    resubscribeRef.current = resubscribe;
    const paneHost = host.closest?.('.pane-host');
    const isPaneVisible = (paneHost ? !paneHost.classList.contains('is-hidden') && paneHost.style.visibility !== 'hidden' : true) && (isVisible !== false);

    view = new TerminalView(host, {
      traceRef: target,
      fontFamily,
      fontSize,
      renderSleep: !isPaneVisible,
      initialCols: currentMode === PRESENCE_MODE.TAKEOVER ? initialCols : null,
      initialRows: currentMode === PRESENCE_MODE.TAKEOVER ? initialRows : null,
      onFirstPaint: (info) => {
        setRenderDiag({
          rendered: true,
          renderer: info.renderer,
          canvasCount: info.canvasCount,
        });
      },
      onResize: (rows, cols) => {
        setGridShown(`${rows}x${cols}`);
        if (dividerPhase === 'preview') {
          heldFit = true;
          return;
        }
        const act = gate.settle(rows, cols);
        if (!isManualReflowing) {
          const reason = firstSub ? 'activate' : 'settle';
          sendIfNeeded(act, reason);
          if (act && act.type === 'subscribe') firstSub = false;
        }
        onResizeRef.current?.(rows, cols);
      },
      onWriteBackpressure: () => resubscribe('write_backpressure'),
      onHistoryBoundary: () => loadHistory(),
      hideCursor: agent.provider === 'cursor',
      onData: (data) => { seedEpoch(); pump.onData(data); },
      onBinary: (data) => { seedEpoch(); pump.onBinary(data); },
      onDirectory: (payload) => onDirectoryRef.current?.(agent.key, payload),
      onPaste: (ev) => onPasteRef.current?.(ev),
      onCtrlV: () => onCtrlVRef.current?.(),
      onForceTextPaste: () => onForceTextPasteRef.current?.(),
      onCopyError: () => setHint('复制失败，请重试'),
    });
    view.readyWebgl?.then(() => {
      if (viewRef.current === view) {
        if (view.container?.clientWidth) lastWidthRef.current = view.container.clientWidth;
        if (view.container?.clientHeight) lastHeightRef.current = view.container.clientHeight;
        setRenderDiag((prev) => ({
          ...prev,
          renderer: view.rendererType,
          canvasCount: view.canvasCount,
        }));
      }
    });
    const wheel = new WheelAccumulator((delta) => {
      clientRef.current?.scrollWheel?.(target, delta);
    });
    const onWheel = (ev) => {
      // 捕获阶段先于 xterm 的 SGR 鼠标编码。preventDefault 才能拦住编码，passive 不行。
      ev.preventDefault();
      ev.stopPropagation();
      wheel.onWheel(ev);
      view.handleHistoryWheel(ev.deltaY);
    };
    host.addEventListener('wheel', onWheel, { capture: true, passive: false });
    // H2: xterm's own target mousedown focuses its textarea before any React handler runs.
    // A pane the host's current catalog no longer has never takes the press (no focus,
    // no mouse report); it stops here without preventDefault.
    const onMouseDownGuard = (ev) => {
      if (clientRef.current?.liveEpoch && clientRef.current.liveEpoch() === null) ev.stopPropagation();
    };
    host.addEventListener('mousedown', onMouseDownGuard, true);

    // fetchOlder/acceptScrollback 直接读写这个对象上的 pendingScrollback / nextScrollbackLine。
    const g = {
      term: view,
      ref: target,
      client: {
        scrollback: (ref, from, count) => {
          const r = clientRef.current?.scrollback(ref, from, count);
          // 裸 Client 回 reqId|null；DeviceManager 回 {deviceId, reqId}|null。
          return r && typeof r === 'object' ? r.reqId : (r ?? null);
        },
      },
      pendingScrollback: null,
      nextScrollbackLine: null,
      timer: null,
      showScrollbackPanel: (fromLine, lineCount, data) => {
        clearTimeout(g.timer);
        setHistory({ fromLine, lineCount, text: new TextDecoder('utf-8').decode(data) });
        setHint('');
      },
    };
    gRef.current = g;

    const handleBinary = (frame) => {
      // App 未按 uid 过滤时的二次防线：别把别的列的帧画进这一列。
      if (frame.ref && frame.ref !== agent.ref && frame.ref !== target) return;
      switch (frame.kind) {
        case BINARY_KIND.SNAPSHOT: {
          const painted = gate.acceptSnapshot();
          if (isGeomTraceEnabled()) geomTrace('snapshot', {
            ref: frame.ref || target,
            frame_cols: agent.cols ?? null,
            frame_rows: agent.rows ?? null,
            grid_cols: gate.grid ? gate.grid.cols : (view.cols ?? null),
            grid_rows: gate.grid ? gate.grid.rows : (view.rows ?? null),
            painted,
            skipped: painted ? null : 'gate_reject',
            bytes_len: frame.data ? frame.data.byteLength || frame.data.length : 0,
          });
          if (!painted) return;
          heldDeltas = [];
          clearTimeout(resizeGraceTimer);
          resizeGraceTimer = null;
          view.writeSnapshot(frame.data);
          setReady(true);
          break;
        }
        case BINARY_KIND.DELTA: {
          if (resizeGraceTimer && gate.awaitingSnapshot) {
            heldDeltas.push(frame.data);
            if (isGeomTraceEnabled()) geomTrace('delta', { ref: frame.ref || target, painted: false, skipped: 'held_for_reflow' });
            return;
          }
          const painted = gate.acceptDelta();
          if (isGeomTraceEnabled()) geomTrace('delta', {
            ref: frame.ref || target,
            frame_cols: agent.cols ?? null,
            grid_cols: gate.grid ? gate.grid.cols : (view.cols ?? null),
            painted,
            skipped: painted ? null : 'gate_reject',
            bytes_len: frame.data ? frame.data.byteLength || frame.data.length : 0,
          });
          if (!painted) return;
          view.writeDelta(frame.data);
          break;
        }
        case BINARY_KIND.SCROLLBACK:
          acceptScrollback(g, frame);
          break;
        default:
          break;
      }
    };
    // 订阅二进制帧：优先 subscribeBinary prop，其次 client 自带的 onBinary（App 的薄 shim 走这条）。
    const c = clientRef.current;
    const attach = subRef.current || (c && typeof c.onBinary === 'function' ? (fn) => c.onBinary(fn) : null);
    const off = attach ? attach(handleBinary) : null;

    const triggerTakeover = () => {
      if (currentMode !== PRESENCE_MODE.TAKEOVER) {
        currentMode = PRESENCE_MODE.TAKEOVER;
        setPresenceMode(PRESENCE_MODE.TAKEOVER);
        if (viewRef.current && hostRef.current) {
          isManualReflowing = true;
          try {
            viewRef.current.clearFixedGrid();
            viewRef.current.fit({ immediate: true, sync: true });
          } finally {
            isManualReflowing = false;
          }
          const fit = viewRef.current.lastFit;
          if (fit?.derived_rows && fit?.derived_cols) {
            gate.settle(fit.derived_rows, fit.derived_cols);
            sendIfNeeded({ type: 'subscribe', rows: fit.derived_rows, cols: fit.derived_cols }, 'takeover', { force: true });
            firstSub = false;
          }
        }
      }
    };

    if (isMobileActive) {
      view.setFixedGrid(MOBILE_GRID, { sync: true });
    }

    // 监听多端 presence 广播：动静双模流转，消除死循环与重复发送 (R2)
    const offPresence = clientRef.current?.onPresence?.((evt) => {
      // 若断开连接，立即将模式降级为 UNKNOWN 并锁定 46x44 (R3)
      if (evt.disconnected) {
        currentMode = PRESENCE_MODE.UNKNOWN;
        setPresenceMode(PRESENCE_MODE.UNKNOWN);
        if (viewRef.current) {
          isManualReflowing = true;
          try {
            viewRef.current.setFixedGrid(MOBILE_GRID, { sync: true });
          } finally {
            isManualReflowing = false;
          }
          gate.settle(MOBILE_GRID.rows, MOBILE_GRID.cols);
          gate.noteSent(MOBILE_GRID.rows, MOBILE_GRID.cols);
        }
        return;
      }

      if (evt.hasMobile) {
        // 手机在线/重回 -> 避让模式 (avoidance)：保持 46x44 物理底锚，绝不发桌面 resize
        if (currentMode !== PRESENCE_MODE.AVOIDANCE || gate.grid?.rows !== MOBILE_GRID.rows || gate.grid?.cols !== MOBILE_GRID.cols) {
          currentMode = PRESENCE_MODE.AVOIDANCE;
          setPresenceMode(PRESENCE_MODE.AVOIDANCE);
          if (viewRef.current) {
            isManualReflowing = true;
            try {
              viewRef.current.setFixedGrid(MOBILE_GRID, { sync: true });
            } finally {
              isManualReflowing = false;
            }
            const phoneSizeOwed = sizedBeforeLink && (gate.sent?.rows !== MOBILE_GRID.rows || gate.sent?.cols !== MOBILE_GRID.cols);
            if (phoneSizeOwed || gate.grid?.rows !== MOBILE_GRID.rows || gate.grid?.cols !== MOBILE_GRID.cols) {
              gate.settle(MOBILE_GRID.rows, MOBILE_GRID.cols);
              sendIfNeeded({ type: 'subscribe', rows: MOBILE_GRID.rows, cols: MOBILE_GRID.cols }, 'presence_avoidance', { force: true });
              firstSub = false;
            }
          }
        }
      } else {
        // 手机离开 -> 仅在初次从避让/未知切入接管态（currentMode !== TAKEOVER）时，才执行一次接管！
        // R2: 杜绝死循环！若已经处于 TAKEOVER，重复收到 false 绝对不重复发订阅
        triggerTakeover();
      }
    });

    // The frame listener must be live before open() can report its initial grid
    // and trigger the first subscribe.
    viewRef.current = view;
    view.open();
    // Hidden resident panes are content-visibility skipped, so xterm records
    // a zero client rect during open. Preserve the projected non-zero geometry
    // used for the initial grid; revealing an unchanged split must stay silent.
    if (initialCols && initialRows && effectiveW > 0 && effectiveH > 0 && view.lastFit) {
      view.lastFit.container_width_px = effectiveW;
      view.lastFit.container_height_px = effectiveH;
    }
    if (pendingFocusRef.current || (focused && !focusHeldElsewhere())) {
      view.focus();
      pendingFocusRef.current = false;
    }

    const ro = new ResizeObserver(() => {
      // 1. 若窗格处于后台隐藏态，直接忽略，避免切 Tab 时触发虚假重排
      if (host.closest('.is-hidden')) return;
      // A held divider only previews: the grid stays until release (D1).
      if (dividerPhase === 'preview') return;

      // 2. 真实物理尺寸防抖守卫：<2px 视为抖动；但刚落定的分隔条步进（键盘 1px）是真实布局变化，
      //    跨格子边界时由 isFitCurrent / fit 产生真实网格变化
      const curW = host.clientWidth;
      const curH = host.clientHeight;
      if (curW === 0 || curH === 0) return;

      if (heldFit) {
        lastWidthRef.current = curW;
        lastHeightRef.current = curH;
        refitAfterHold(curW, curH);
        return;
      }

      const deltaW = Math.abs(curW - lastWidthRef.current);
      const deltaH = Math.abs(curH - lastHeightRef.current);
      if (deltaW === 0 && deltaH === 0) return;
      if (!dividerStepPending) {
        if (deltaW < 2 && deltaH < 2) return;
      }
      dividerStepPending = false;

      lastWidthRef.current = curW;
      lastHeightRef.current = curH;

      if (currentMode === PRESENCE_MODE.TAKEOVER) {
        view.fit({ width: curW, height: curH });
      } else {
        // 避让模式下只测量容器，保持 46x44 网格不向服务端发送桌面 resize
        view.fit({ immediate: false, sync: true, width: curW, height: curH });
      }
    });
    ro.observe(host);

    const handleLayoutSettled = () => {
      if (!['macos', 'windows'].includes(nativeCapabilities.platform) || currentMode !== PRESENCE_MODE.TAKEOVER
          || host.closest('.is-hidden')) return;
      const curW = host.clientWidth;
      const curH = host.clientHeight;
      if (curW === 0 || curH === 0) return;
      const deltaW = Math.abs(curW - lastWidthRef.current);
      const deltaH = Math.abs(curH - lastHeightRef.current);
      if (deltaW < 2 && deltaH < 2) return;

      lastWidthRef.current = curW;
      lastHeightRef.current = curH;
      view.fit({ immediate: true, sync: true, width: curW, height: curH });
    };
    const stage = host.closest('.terminal-stage');
    stage?.addEventListener('terminal:layout-settled', handleLayoutSettled);

    // Re-fit after a held fit was discarded; a view already at another grid adopts it.
    function refitAfterHold(width, height) {
      heldFit = false;
      view.fit({ immediate: true, sync: true, force: true, width, height });
      const { rows, cols } = view;
      if (Number.isInteger(rows) && Number.isInteger(cols) && gate.grid
          && (rows !== gate.grid.rows || cols !== gate.grid.cols)) {
        sendIfNeeded(gate.settle(rows, cols), 'settle');
      }
    }

    // Divider held → preview only. Released: measure the committed layout once (a 1px
    // step that crosses a cell boundary is a real grid change). Cancelled: the restored
    // layout is measured by the observer, which re-fits if a held fit was discarded.
    // Either way a grid held back during the hold goes out once, so deltas never starve.
    const handleDivider = (ev) => {
      const phase = ev?.detail?.phase;
      dividerPhase = phase === 'preview' ? 'preview' : null;
      if (dividerPhase) {
        view.holdGrid?.(true);
        return;
      }
      if (view.holdGrid?.(false)) heldFit = true;
      if (host.closest('.is-hidden')) return;
      const curW = host.clientWidth;
      const curH = host.clientHeight;
      // Cancelled with nothing moved: no observer callback will come, re-fit now.
      if (phase === 'cancel' && heldFit && curW === lastWidthRef.current && curH === lastHeightRef.current) {
        refitAfterHold(curW, curH);
      }
      if (phase === 'settled' && curW > 0 && curH > 0) {
        const unchanged = curW === lastWidthRef.current && curH === lastHeightRef.current;
        dividerStepPending = unchanged && !heldFit;
        if (heldFit) {
          lastWidthRef.current = curW;
          lastHeightRef.current = curH;
          refitAfterHold(curW, curH);
        } else if (!unchanged) {
          lastWidthRef.current = curW;
          lastHeightRef.current = curH;
          view.fit({ immediate: true, sync: true, width: curW, height: curH });
        }
      }
      const act = gate.nextAction();
      if (act.type === 'subscribe' && gate.sent) sendIfNeeded(act, 'divider_settle');
    };
    stage?.addEventListener('terminal:divider', handleDivider);

    const handleReflow = (ev) => {
      const targetUid = ev?.detail?.uid;
      if (targetUid && targetUid !== target && targetUid !== agent.key && targetUid !== agent.ref) return;
      if (!viewRef.current || !hostRef.current) return;

      // R4 (P1): 手动“适应当前窗口”必须严格遵守当前 presence：
      // 当手机在线 (has_mobile: true) 或状态未知 (unknown) 时，严禁下发桌面大尺寸抢占！
      // 只允许在当前 46x44 尺寸上发一次强制 subscribe 恢复快照与对齐
      if (currentMode === PRESENCE_MODE.AVOIDANCE) {
        gate.settle(MOBILE_GRID.rows, MOBILE_GRID.cols);
        sendIfNeeded({ type: 'subscribe', rows: MOBILE_GRID.rows, cols: MOBILE_GRID.cols }, 'reflow_mobile_recover', { force: true });
        firstSub = false;
        return;
      }

      // 仅当手机离开 (takeover) 时，才允许测量桌面尺寸并发送铺满桌面视口
      currentMode = PRESENCE_MODE.TAKEOVER;
      setPresenceMode(PRESENCE_MODE.TAKEOVER);
      isManualReflowing = true;
      try {
        viewRef.current.clearFixedGrid();
        viewRef.current.fit({ immediate: true, sync: true });
      } finally {
        isManualReflowing = false;
      }
      const fit = viewRef.current.lastFit;
      if (fit && fit.derived_rows && fit.derived_cols) {
        // 原子同步：确保 gate.grid 在发送前与待发送尺寸严格一致，杜绝快照早到拒收死锁 (F1)
        gate.settle(fit.derived_rows, fit.derived_cols);
        sendIfNeeded({ type: 'subscribe', rows: fit.derived_rows, cols: fit.derived_cols }, 'reflow', { force: true });
        firstSub = false;
      }
    };
    const handleThemeChange = (ev) => {
      if (viewRef.current && typeof ev?.detail?.isDark === 'boolean') {
        viewRef.current.setDark(ev.detail.isDark);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('terminal:reflow', handleReflow);
      window.addEventListener('terminal:theme-change', handleThemeChange);
    }

    let mo = null;
    if (paneHost && typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(() => {
        const isHidden = Boolean(host.closest?.('.is-hidden') || paneHost.classList.contains('is-hidden') || paneHost.style.visibility === 'hidden');
        const sleeping = isHidden || (isVisibleRef.current === false);
        if (sleeping) {
          viewRef.current?.pauseRendering();
        } else {
          viewRef.current?.resumeRendering();
        }
      });
      mo.observe(paneHost, { attributes: true, attributeFilter: ['class', 'style', 'aria-hidden'] });
    }

    return () => {
      mo?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('terminal:reflow', handleReflow);
        window.removeEventListener('terminal:theme-change', handleThemeChange);
      }
      ro.disconnect();
      stage?.removeEventListener('terminal:layout-settled', handleLayoutSettled);
      stage?.removeEventListener('terminal:divider', handleDivider);
      host.removeEventListener('wheel', onWheel, { capture: true });
      host.removeEventListener('mousedown', onMouseDownGuard, true);
      wheel.dispose();
      clearTimeout(g.timer);
      clearTimeout(flashTimer);
      clearTimeout(resizeGraceTimer);
      pump.dispose();
      if (typeof off === 'function') off();
      if (typeof offPresence === 'function') offPresence();
      view.dispose();
      viewRef.current = null;
      resubscribeRef.current = null;
      gRef.current = null;
      pendingFocusRef.current = false;
      releaseRef.current?.();
    };
    // client / subscribeBinary 走 ref，身份变化不重挂；要换连接实例请由 App 用 React key 强制重挂。
  }, [agent.key, agent.ref, target, loadHistory]);

  // Unsubscribe in the commit that removes the pane. The cleanup above runs after paint, and a link
  // that becomes ready in between would replay a subscription whose pane is already gone.
  useLayoutEffect(() => () => releaseRef.current?.(), [agent.key, agent.ref, target, loadHistory]);

  const streamRunRef = useRef(streamRun);
  useEffect(() => {
    const ended = streamRun > streamRunRef.current;
    streamRunRef.current = streamRun;
    if (ended) resubscribeRef.current?.('stream_ended');
  }, [streamRun]);

  // Only a live focused pane holds the keyboard; becoming live again never steals it
  // from a dialog or editor (H2).
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    if (!focused) v.blur();
    else if (!focusHeldElsewhere()) v.focus();
  }, [focused]);

  // 动态响应终端字体与字号变更（Issue #193）
  useEffect(() => {
    if (viewRef.current && (fontFamily !== undefined || fontSize !== undefined)) {
      viewRef.current.updateFont({ fontFamily, fontSize });
    }
  }, [fontFamily, fontSize]);

  // 动态响应窗格可见性变更：即时同步驱动后台窗格进入/退出 Render Sleep（MVP Phase M2）
  useLayoutEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    const host = hostRef.current;
    const paneHost = host?.closest?.('.pane-host');
    const isHidden = Boolean(host?.closest?.('.is-hidden') || paneHost?.classList.contains('is-hidden') || paneHost?.style.visibility === 'hidden');
    const sleeping = isHidden || (isVisible === false);
    if (sleeping) {
      v.pauseRendering();
    } else {
      v.resumeRendering();
    }
  }, [isVisible]);

  return (
    <div
      className="terminalpane"
      data-platform={nativeCapabilities.platform}
      data-presence-mode={presenceMode}
      data-ready={ready ? 'true' : 'false'}
      data-rendered={renderDiag.rendered ? 'true' : 'false'}
      data-renderer={renderDiag.renderer}
      data-canvas-count={renderDiag.canvasCount}
      data-cols={viewRef.current?.cols ?? agent.cols ?? undefined}
      data-rows={viewRef.current?.rows ?? agent.rows ?? undefined}
      onMouseDown={handlePaneMouseDown}
    >
      <div className={`terminalpane-body${presenceMode === PRESENCE_MODE.TAKEOVER ? ' is-takeover' : ''}`}>
        <div
          className={`terminalpane-host${presenceMode === PRESENCE_MODE.TAKEOVER ? ' is-takeover' : ''}`}
          ref={hostRef}
          data-alignment="bottom-left"
        />

        {!ready && (
          <div className="terminalpane-placeholder">
            <div className="terminalpane-placeholder-box">
              <TerminalIcon size={20} stroke="var(--icon-placeholder)" />
            </div>
            <div className="terminalpane-placeholder-title">正在连接会话…</div>
            <div className="terminalpane-placeholder-sub">订阅 {agent.ref} · 等待首帧快照</div>
          </div>
        )}

        {hint && <div className="terminalpane-hint">{hint}</div>}
      </div>

      {historyShown && historyDock && createPortal(
        // 合成事件会沿 React 树冒泡回窗格，按下时不得因此聚焦终端。
        <div
          className="terminalpane-history"
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="terminalpane-history-head">
            <span className="terminalpane-history-title">
              <span>历史 {history.fromLine}..{history.fromLine + history.lineCount - 1}</span>
              <span>（{history.lineCount} 行）</span>
            </span>
            <div className="terminalpane-history-actions">
              <button type="button" className="chr-btn-reset chr-btn terminalpane-history-btn" onClick={loadHistory}>更早</button>
              <button
                type="button"
                className="chr-btn-reset chr-btn terminalpane-history-btn"
                aria-label="关闭历史面板"
                onClick={() => { setHistory(null); setHint(''); }}
              >
                关闭
              </button>
            </div>
          </div>
          <pre
            className="terminalpane-history-body"
            style={{ fontSize: fontSize ?? 13, lineHeight: `${terminalRowPixels(fontSize, density) / density}px` }}
          >
            {parseAnsi(history.text).map((seg, i) => (
              <span
                key={i}
                style={{
                  color: seg.fg || undefined,
                  background: seg.bg || undefined,
                  fontWeight: seg.bold ? 700 : undefined,
                }}
              >
                {seg.text}
              </span>
            ))}
          </pre>
        </div>,
        historyDock,
      )}
    </div>
  );
}

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { DeviceManager, CLOSE_MAYBE_UNSUPPORTED, CONVERSATION_CREATE_TIMEOUT_MS } from './core/devices.js';
import { DEFAULT_LOCAL_DEVICE, findLocalDevice, isLocalDevice, isLocalUrl } from './core/local.js';
import { createUidListeners } from './core/uidListeners.js';
import { geomTrace } from './term/geomTrace.js';
import {
  CloseLeftIcon, CloseRightIcon, PlusIcon, StarIcon, StarOutline, TerminalIcon, XIcon, PinIcon, SidebarIcon, ReflowIcon,
  CheckIcon, GridIcon, LayersIcon,
} from './lib/icons.jsx';

import TitleBar from './components/chrome/TitleBar.jsx';
import TabBar from './components/chrome/TabBar.jsx';
import WindowsWindowControls from './components/chrome/WindowsWindowControls.jsx';
import WslBootstrapCard from './components/chrome/WslBootstrapCard.jsx';
import DevicesPopover from './components/chrome/DevicesPopover.jsx';
import AddDeviceDialog from './components/chrome/AddDeviceDialog.jsx';
import NearbyHostsDialog from './components/chrome/NearbyHostsDialog.jsx';
import PairingDialog from './components/chrome/PairingDialog.jsx';
import NewAgentDialog from './components/chrome/NewAgentDialog.jsx';
import CloseAgentDialog from './components/chrome/CloseAgentDialog.jsx';
import ContextMenu from './components/chrome/ContextMenu.jsx';
import Toast from './components/chrome/Toast.jsx';
import SettingsDialog from './components/chrome/SettingsDialog.jsx';
import { loadSettings, saveFailureReason } from './core/settings.js';
import { watchFullscreen } from './lib/fullscreen.js';
import { createInputAckGate, submitPaneEnter, ACK_TIMEOUT, ACK_CLEARED } from './term/inputAckGate.js';
import Sidebar from './components/sidebar/Sidebar.jsx';
import { normalizeLayout, sidebarColumns } from './lib/sidebarView.js';
import { normalizeOrder } from './lib/sidebarOrder.js';
import { PINS_KEY, normalizePins, setPinned, orderSpaces } from './lib/sidebarPins.js';
import { createSidebarPeek } from './lib/sidebarPeek.js';
import { parseReportedDirectory, applyReportedDirectories } from './lib/reportedDirectory.js';
import { prunePicks, togglePick } from './components/sidebar/sweep.js';
import { fitsSideBySide, openSideBySide } from './lib/sideBySide.js';
import SplitPanes from './components/terminal/SplitPanes.jsx';
import TerminalPane from './components/terminal/TerminalPane.jsx';
import ConversationHost from './components/conversation/ConversationHost.jsx';
import { useConversations } from './components/conversation/useConversations.js';
import {
  loadWorkspaceFromStorage,
  saveWorkspaceToStorage,
  createMultiWorkspace,
  createWorkspaceTab,
  switchWorkspaceTab,
  closeWorkspaceTab,
  pinWorkspaceTab,
  reorderWorkspaceTabs,
  closeOtherWorkspaceTabs,
  closeRightWorkspaceTabs,
  renameWorkspaceTab,
  resetWorkspaceTabTitle,
  getAllWorkspaceSessions,
  smartOpenSession,
  addSessionToActiveTab,
  reconcileWorkspaceListing,
  layoutFits,
  isBlankTab,
  closeWorkspacePane,
  updateSplitRatio,
  removeSessionFromWorkspace,
  focusWorkspacePane,
  getLeaves,
  openSession,
  focusTab,
  closePane,
  pinTab,
  closeOtherTabs,
  closeRightTabs,
  dropNode,
  findLeaf,
  removeNode,
} from './lib/workspaceLayout.js';
import { TabDragController, resolveWorkspaceDrop } from './lib/tabDrag.js';
import { resolveSidebarSelection, resolveNewAgentAnchor, isNewAgentShortcut } from './lib/workspaceIntents.js';
import { projectLayoutAgents, focusedAgent } from './lib/layoutAgents.js';
import { getAgentFavKey, isAgentFav, toggleAgentFav } from './lib/favorites.js';
import { isSameSpaceKey } from './lib/wslPath.js';
import { directoryOf, mergeWorkspaceRows } from './lib/workspaceRows.js';
import { keepSame } from './lib/keepSame.js';
import { nativeCapabilities } from './core/nativeCapabilities.js';
import {
  readCtrlV,
  readClipboardFiles,
  formatClipboardFiles,
  choosePaste,
  readClipboardImage,
  extractPasteEventSnapshot,
  fileToImageAttachment,
} from './term/clipboard.js';

/** 关闭动画时长（token --d-close），行消失后延迟卸载 */
const CLOSE_MS = 190;
const LIFECYCLE_TIMEOUT_MS = 10000;
/** 右键菜单夹取尺寸（UI-SPEC §4.5） */
const MENU_W = 180, MENU_H = 168;

/* ——— localStorage（前缀 am.，UI-SPEC §7.4）。设备与 token 归 DeviceManager 管，这里不碰。 ———
   ponytail: 只读写 UI 本地态，坏数据一律回落缺省值，不做迁移。 */
const LS = {
  read(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback }
  },
  write(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch { return false }
  },
};

/** r2 goes through the frozen release reducer: own pin class only, identities and roots kept. */
function reorderTabs(state, fromIndex, toIndex) {
  const tabId = state?.tabs?.[fromIndex]?.id;
  return tabId ? resolveWorkspaceDrop(state, { kind: 'tab', tabId }, { kind: 'strip', toIndex }, {}) : state;
}

const newTabId = () => `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const deviceOfUid = (uid) => String(uid).slice(0, Math.max(0, String(uid).indexOf('::')));

/** ws://10.10.10.87:9900/ws → "10.10.10.87:9900 · WebSocket" */
function deviceSub(url) {
  try { return `${new URL(url).host} · WebSocket` } catch { return 'WebSocket' }
}

/**
 * One resident pane: its terminal, under its conversation. Renders again only for its own changes;
 * `io` holds stable handlers taking this pane's uid first.
 */
const PaneView = memo(function PaneView({
  agent, conversation, client, live, focused, containerWidth, containerHeight, isVisible,
  fontFamily, fontSize, historyDock, onDirectory, io,
}) {
  const uid = agent.key;
  return (
    <ConversationHost
      conversation={conversation}
      agent={agent}
      active={focused}
      onNotice={io.onNotice}
    >
      {(covered, streamRun) => (
        <TerminalPane
          agent={agent}
          client={client}
          containerWidth={containerWidth}
          containerHeight={containerHeight}
          isVisible={isVisible}
          fontFamily={fontFamily}
          fontSize={fontSize}
          focused={focused && !covered}
          interactive={live}
          onText={(text, epoch) => io.onText(uid, text, epoch)}
          onKey={(key, epoch) => io.onKey(uid, key, epoch)}
          onBytes={(bytes, epoch) => io.onBytes(uid, bytes, epoch)}
          onEnter={(epoch) => io.onEnter(uid, epoch)}
          onCtrlV={() => io.onCtrlV(uid)}
          onPaste={(event) => io.onPaste(uid, event)}
          onForceTextPaste={() => io.onForceTextPaste(uid)}
          onDirectory={onDirectory}
          historyDock={historyDock}
          onShowHistory={io.onShowHistory}
          onHideHistory={io.onHideHistory}
          streamRun={streamRun}
        />
      )}
    </ConversationHost>
  );
});

export default function App({ seedDevices } = {}) {
  /* ——— 协议层：DeviceManager 是 UI 与 Client 之间的唯一边界 ——— */
  const [binaryListeners] = useState(createUidListeners);
  const [presenceListeners] = useState(createUidListeners);
  const ackGate = useRef(null);
  if (ackGate.current === null) ackGate.current = createInputAckGate();
  const prevDevState = useRef(new Map());
  const dmRef = useRef(null);

  const [devices, setDevices] = useState([]);
  const [hostWorkspaces, setWorkspaces] = useState([]);
  // Directories reported by terminals (OSC 7): uid → { cwd, stale }. Local display only; the
  // host's next catalog marks an entry stale and the model built from it drops the entry.
  const reportedRef = useRef(new Map());
  const [reported, setReported] = useState(() => new Map());
  const publishReported = () => setReported(new Map([...reportedRef.current].map(([uid, r]) => [uid, r.cwd])));
  const workspaces = useMemo(() => applyReportedDirectories(hostWorkspaces, reported), [hostWorkspaces, reported]);
  // Every call is a new notice, also with the same text: its 2.5 s start again.
  const [toast, setToast] = useState(null);
  const setToastMsg = useCallback((text) => setToast(text ? { text } : null), []);
  const [lifecycleEvent, setLifecycleEvent] = useState(null);
  const [createPending, setCreatePending] = useState(null);
  const [closePending, setClosePending] = useState(null);
  const closePendingRef = useRef(null);
  const [closeConfirmAgent, setCloseConfirmAgent] = useState(null);
  const lifecycleTimerRef = useRef(new Map());
  const handledLifecycleNonceRef = useRef(null);
  const [capabilityRevision, setCapabilityRevision] = useState(0);

  const toastInputFail = (reason) => {
    setToastMsg(reason === 'timeout' ? '未收到回执' : `发送失败：${reason || '未知原因'}`);
  };

  const onErrorRef = useRef(null);
  const onCloseOutcomeRef = useRef(null);
  const onWorkspaceCatalogRef = useRef(null);
  const onConversationRef = useRef(null);
  // W2: each new link of a host may auto-open from its first nonempty catalog only.
  const autoOpenArmedRef = useRef(new Set());
  const catalogsRef = useRef(new Map()); // deviceId → last trusted catalog (Session[])
  // The model follows a catalog with a delay: a host's directories are known only once its
  // current link's catalog is in a published model.
  const listedRef = useRef(new Set()); // deviceIds with a catalog on the current link
  const modelledRef = useRef(new Set()); // those of them in the last published model
  // Bumped when a host's catalog first reaches the model on its current link. That catalog may equal
  // the one before the drop, so what waits for it cannot go by the model's identity.
  const [relisted, setRelisted] = useState(0);

  if (dmRef.current === null) {
    dmRef.current = new DeviceManager({
      seedDevices,
      autoLocal: true,
      onModelChange: (ws) => {
        if ([...listedRef.current].some((id) => !modelledRef.current.has(id))) setRelisted((n) => n + 1);
        modelledRef.current = new Set(listedRef.current);
        setWorkspaces(ws);
        const stale = [...reportedRef.current].filter(([, r]) => r.stale);
        for (const [uid] of stale) reportedRef.current.delete(uid);
        if (stale.length) publishReported();
      },
      onDeviceChange: (ds) => {
        const present = new Set(ds.map((d) => d.id));
        for (const id of [...prevDevState.current.keys()]) {
          if (!present.has(id)) {
            prevDevState.current.delete(id);
            ackGate.current.flush(ACK_CLEARED, id);
          }
        }
        for (const d of ds) {
          const prev = prevDevState.current.get(d.id);
          prevDevState.current.set(d.id, d.state);
          // Host-scoped: another host's text→ACK→Enter survives this one's state change.
          if (prev && prev !== d.state) ackGate.current.flush(ACK_CLEARED, d.id);
          if (prev !== d.state && d.state === 'ready') autoOpenArmedRef.current.add(d.id);
          else if (d.state !== 'ready') {
            autoOpenArmedRef.current.delete(d.id);
            listedRef.current.delete(d.id);
            modelledRef.current.delete(d.id);
          }
        }
        setDevices(ds);
      },
      onBinary: (evt) => binaryListeners.emit(evt.uid, evt.frame),
      onPresenceUpdate: (evt) => presenceListeners.emit(evt.uid, evt),
      onInputResult: (r) => {
        ackGate.current.onInputResult(r);
        // ack 一到就要让用户看见失败（C-077 / R-54）；超时/清场文案由 submitPaneEnter 发
        if (!r.ok && r.reason !== ACK_TIMEOUT && r.reason !== ACK_CLEARED) toastInputFail(r.reason);
      },
      onLifecycleResult: (r) => setLifecycleEvent({ ...r, nonce: `${Date.now()}-${Math.random()}` }),
      onCloseOutcome: (o) => onCloseOutcomeRef.current?.(o),
      onWorkspaceCatalog: (e) => onWorkspaceCatalogRef.current?.(e),
      onConversation: (e) => onConversationRef.current?.(e),
      onCapabilityChange: () => setCapabilityRevision((v) => v + 1),
      // ⛔ message 由 DeviceManager 保证不含 token
      onError: (err) => onErrorRef.current?.(err),
    });
  }
  const dm = dmRef.current;

  /* ——— UI 本地态 ——— */
  const [favs, setFavs] = useState(() => LS.read('corral.fav', []));
  const [workspace, setWorkspace] = useState(() => loadWorkspaceFromStorage());
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  const activeKey = workspace.activeUid;
  const visibleLeaves = useMemo(() => getLeaves(workspace.root), [workspace.root]);
  const visibleLeavesRef = useRef(visibleLeaves);
  visibleLeavesRef.current = visibleLeaves;

  const liveAgentKeysRef = useRef(new Set());
  const pendingPasteRef = useRef(new Map());

  // 'all' | 'fav' | a directory. A saved per-device key ("device::directory") is read as its directory.
  const [selected, setSelected] = useState(() => directoryOf(LS.read('corral.selected', 'all')));
  const [collapsed, setCollapsed] = useState(() => LS.read('corral.collapsed', false));
  const [sidebarLayout, setSidebarLayout] = useState(() => normalizeLayout(LS.read('corral.sidebarLayout')));
  const [sidebarOrder, setSidebarOrder] = useState(() => normalizeOrder(LS.read('corral.sidebarOrder')));
  const [pins, setPins] = useState(() => normalizePins(LS.read(PINS_KEY)));
  const [picks, setPicks] = useState([]);
  const [pendingOpen, setPendingOpen] = useState(null);
  // The window width only sizes the sidebar: a width giving the same columns and cards renders nothing.
  const readWindowWidth = () => globalThis.innerWidth ?? 1100;
  const [windowWidth, setWindowWidth] = useState(readWindowWidth);
  const windowWidthRef = useRef(windowWidth);
  const { columns, cardWidth } = sidebarColumns(windowWidth, sidebarLayout);
  useLayoutEffect(() => {
    const onResize = () => {
      const now = readWindowWidth();
      const before = sidebarColumns(windowWidthRef.current, sidebarLayout);
      if (keepSame(before, sidebarColumns(now, sidebarLayout)) === before) return;
      windowWidthRef.current = now;
      setWindowWidth(now);
    };
    onResize(); // another layout may size this width differently
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [sidebarLayout]);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [spacesOpen, setSpacesOpen] = useState(() => LS.read('corral.spacesOpen', true));
  const [agentsOpen, setAgentsOpen] = useState(() => LS.read('corral.agentsOpen', true));

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState(() => loadSettings());

  // Issue #255: 三态主题切换（light / dark / system）与系统自适应
  useEffect(() => {
    const mode = settings?.themeMode || 'system';
    const mql = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

    const applyTheme = () => {
      const isDark = mode === 'dark' || (mode === 'system' && (mql?.matches ?? false));
      if (typeof document !== 'undefined') {
        document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
        document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('terminal:theme-change', { detail: { isDark } }));
      }
    };

    applyTheme();

    if (mode === 'system' && mql) {
      const handler = () => applyTheme();
      mql.addEventListener?.('change', handler);
      return () => mql.removeEventListener?.('change', handler);
    }
  }, [settings?.themeMode]);

  const [devicesOpen, setDevicesOpen] = useState(false);
  const [addDeviceOpen, setAddDeviceOpen] = useState(false);
  const [nearbyOpen, setNearbyOpen] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingPayload, setPairingPayload] = useState(null);
  const [newAgentSpace, setNewAgentSpace] = useState(null);
  const [menu, setMenu] = useState(null); // { kind:'space'|'agent'|'picks'|'sidebarView'|'tab'|'pane', id, x, y, selection }

  const stageRef = useRef(null);
  const overlayRef = useRef(null);
  const ghostRef = useRef(null);
  const [draggingUid, setDraggingUid] = useState(null);
  const workspaceRevisionRef = useRef(0);

  /** The given UIDs their checked, ready host lists right now (not the last render). */
  const liveNow = useCallback((...uids) => new Set(uids.filter((uid) => uid && dmRef.current.liveEpoch(uid) !== null)), []);

  /** Candidate tree judged against the current stage (120×60 leaves). */
  const acceptsStage = useCallback((root) => {
    const el = stageRef.current;
    const w = el?.clientWidth || 0;
    const h = el?.clientHeight || 0;
    return w > 0 && h > 0 && layoutFits(root, { x: 0, y: 0, w, h });
  }, []);

  const dragCtrl = useRef(null);
  if (!dragCtrl.current) {
    dragCtrl.current = new TabDragController({
      getStageEl: () => stageRef.current,
      getTabBarEl: () => document.querySelector('.tb-tabbar'),
      getTabs: () => workspaceRef.current.tabs,
      getRoot: () => workspaceRef.current.root,
      getRevision: () => workspaceRevisionRef.current,
      onDropSplit: (sourceUid, targetUid, edge, startRevision, startRoot) => {
        setWorkspace((prev) => {
          const snapshot = (typeof startRevision === 'object' && startRevision !== null) ? startRevision : null;
          const revVal = snapshot ? snapshot.revision : startRevision;
          const expectedRoot = startRoot || snapshot?.root;

          // 原子校验（顾问 R2）：revision / root drift since the lift makes the release stale.
          const stale = (revVal !== undefined && workspaceRevisionRef.current !== revVal)
            || Boolean(expectedRoot && prev?.root !== expectedRoot);
          // A Tab header resolves to its durable focused live session, never its Tab ID.
          const source = snapshot?.source || { kind: 'agent', uid: sourceUid };
          const sessionUid = source.kind === 'tab'
            ? prev?.tabs?.find((t) => (t.id || t.uid) === source.tabId)?.activeUid
            : source.uid;
          return resolveWorkspaceDrop(prev, source, { kind: 'stage', targetUid, edge }, {
            liveUids: liveNow(sessionUid),
            accepting: acceptsStage,
            stale,
          });
        });
      },
      onReorderTabs: (fromIndex, toIndex, startRevision, sourceUid, startTabs) => {
        setWorkspace((prev) => {
          const snapshot = (typeof startRevision === 'object' && startRevision !== null) ? startRevision : null;
          const revVal = snapshot ? snapshot.revision : startRevision;
          const expectedUid = sourceUid || snapshot?.sourceUid;
          const expectedTabs = startTabs || snapshot?.tabs;

          // 1. 来源 Tab 校验：必须与当前 prev.tabs[fromIndex] 的 uid 吻合
          if (expectedUid && prev?.tabs && (prev.tabs[fromIndex]?.id !== expectedUid && prev.tabs[fromIndex]?.uid !== expectedUid)) {
            return prev;
          }
          // 2. tabs 完整快照校验：若排队更新导致 tabs 变动，安全取消
          if (expectedTabs && (!prev?.tabs || prev.tabs.length !== expectedTabs.length || prev.tabs.some((t, i) => (t.id || t.uid) !== (expectedTabs[i]?.id || expectedTabs[i]?.uid)))) {
            return prev;
          }
          // 3. 版本校验
          if (revVal !== undefined && workspaceRevisionRef.current !== revVal) {
            return prev;
          }
          // 4. 索引越界保护
          if (!prev?.tabs || fromIndex < 0 || fromIndex >= prev.tabs.length || toIndex < 0 || toIndex >= prev.tabs.length) {
            return prev;
          }
          if (typeof startRevision === 'number' && prev.tabs.length < startRevision) {
            return prev;
          }
          return reorderTabs(prev, fromIndex, toIndex);
        });
      },
      onStateChange: (state, info) => {
        setDraggingUid(state === 'dragging' ? info?.uid : null);
      },
      // r1 (Windows only): an Agent card released over the strip opens in the active Tab.
      onOpenTab: (uid, snapshot) => {
        setWorkspace((prev) => resolveWorkspaceDrop(prev, { kind: 'agent', uid }, { kind: 'strip', toIndex: null }, {
          liveUids: liveNow(uid),
          accepting: acceptsStage,
          stale: snapshot?.revision !== undefined && workspaceRevisionRef.current !== snapshot.revision,
        }));
      },
    });
  }

  useEffect(() => {
    if (dragCtrl.current && overlayRef.current && ghostRef.current) {
      dragCtrl.current.mountOverlays(overlayRef.current, ghostRef.current);
    }
    return () => dragCtrl.current?.dispose();
  }, []);

  const handleTabPointerDown = useCallback((e, tab, title) => {
    // Only a non-active, non-blank header with a live focused session can drop on the stage.
    const tabId = tab.id || tab.uid;
    const uid = tab.activeUid;
    const sessionUid = tabId !== workspaceRef.current.activeTabId && !isBlankTab(tab)
      && uid && dmRef.current.liveEpoch(uid) !== null ? uid : null;
    dragCtrl.current?.start(e, tab, title, { kind: 'tab', sessionUid });
  }, []);

  const handleAgentPointerDown = useCallback((e, ag, sidebar) => {
    dragCtrl.current?.start(e, { uid: ag.key }, ag.title, { instant: true, sidebar, kind: 'agent' });
  }, []);

  // 服务端删掉会话时的 190ms 退场动画：行先留着播动画，再卸载
  const [ghosts, setGhosts] = useState([]);
  const [closing, setClosing] = useState({});

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // StrictMode 双挂载不重连
    started.current = true;
    // Windows local auth is provisioned by the WSL bootstrap below. Do not
    // let an empty local token create the anonymous compatibility client: it
    // opens the socket and sends `list` before the daemon can authenticate.
    if (nativeCapabilities.platform !== 'windows') dm.connectAll();
    // Windows: checked hosts link now; a tokenless local waits for the WSL bootstrap's token.
    else dm.connectAll({ deferTokenlessLocal: true });
    setDevices(dm.devices);
    setWorkspaces(dm.workspaces);
  }, [dm]);

  useEffect(() => {
    let off;
    watchFullscreen(setNativeFullscreen).then((u) => { off = u; });
    return () => { if (typeof off === 'function') off(); };
  }, []);

  useEffect(() => { LS.write('corral.fav', favs) }, [favs]);
  useEffect(() => {
    workspaceRevisionRef.current += 1;
    saveWorkspaceToStorage(workspace);
  }, [workspace]);
  useEffect(() => { LS.write('corral.selected', selected) }, [selected]);
  useEffect(() => { dragCtrl.current?.cancel('sidebar-toggle') }, [collapsed]);
  useEffect(() => { LS.write('corral.spacesOpen', spacesOpen) }, [spacesOpen]);
  useEffect(() => { LS.write('corral.agentsOpen', agentsOpen) }, [agentsOpen]);
  const reportSaveFailure = useCallback((reason) => setToastMsg(`偏好设置保存失败：${reason}`), []);
  // 没存上也保持用户刚才的操作，只是重启后不保留。
  const savePreference = useCallback((key, value) => {
    try {
      const raw = JSON.stringify(value);
      localStorage.setItem(key, raw);
      if (localStorage.getItem(key) !== raw) throw new Error('preference not stored');
    } catch (error) { reportSaveFailure(saveFailureReason(error)) }
  }, [reportSaveFailure]);
  const chooseSidebarLayout = useCallback((layout) => {
    if (layout === sidebarLayout) return;
    setSidebarLayout(layout);
    savePreference('corral.sidebarLayout', layout);
  }, [sidebarLayout, savePreference]);
  const chooseSidebarOrder = useCallback((order) => {
    if (order === sidebarOrder) return;
    setSidebarOrder(order);
    savePreference('corral.sidebarOrder', order);
  }, [sidebarOrder, savePreference]);

  /* ——— 历史面板借用侧栏那一列 ——— */
  // 收起与否仍只由用户决定：借用时临时展开，不写进偏好，归还后回到用户最后的选择。
  const [historyUid, setHistoryUid] = useState(null);
  const [historyDock, setHistoryDock] = useState(null);
  const historyRef = useRef(null); // 正显示的那一份 { uid, close }
  const showHistory = useCallback((uid, close) => {
    if (historyRef.current && historyRef.current.uid !== uid) historyRef.current.close();
    historyRef.current = { uid, close };
    setHistoryUid(uid);
  }, []);
  const hideHistory = useCallback((uid) => {
    if (historyRef.current?.uid !== uid) return;
    historyRef.current = null;
    setHistoryUid(null);
  }, []);
  const borrowed = historyUid !== null;
  const folded = collapsed && !borrowed;
  const chooseCollapsed = (next) => {
    if (next) historyRef.current?.close();
    setCollapsed(next);
    savePreference('corral.collapsed', next);
  };

  /* ——— 派生模型：AggregatedWorkspace[] → Space[] / Agent[] ——— */
  const urlById = useMemo(() => {
    const m = new Map();
    for (const d of devices) m.set(d.id, d.url);
    return m;
  }, [devices]);

  const checkedDevices = useMemo(() => devices.filter((d) => d.checked), [devices]);
  // 勾选多于一台时会话行标出来源；是否就绪不影响。
  const multiDevice = checkedDevices.length > 1;

  // One row per directory; its sessions keep their own device's space key.
  const spaces = useMemo(() => orderSpaces(mergeWorkspaceRows(workspaces), pins), [workspaces, pins]);

  const newAgentTarget = useMemo(
    () => hostWorkspaces.find((w) => isSameSpaceKey(w.spaceKey, newAgentSpace)) || null,
    [hostWorkspaces, newAgentSpace],
  );
  const newAgentLaunchers = useMemo(
    () => newAgentTarget ? dm.getAgentLaunchers(newAgentTarget.deviceId) : [],
    [dm, newAgentTarget, capabilityRevision],
  );

  const favSet = useMemo(() => new Set(favs), [favs]);

  const lastAgents = useRef([]);
  const allAgents = useMemo(() => {
    const last = new Map(lastAgents.current.map((a) => [a.key, a]));
    const directoryNames = new Map(spaces.map((sp) => [sp.key, sp.name]));
    const out = [];
    for (const w of workspaces) {
      for (const s of w.sessions || []) {
        // 服务端协议中，s.name 是权威提取的准确会话展示名（如 "桌面端leader"）；
        // s.title 仅作为底层的 OSC 窗口外壳兜底。
        const sessionName = s.name || s.title || '';
        const curStatus = s.state || s.status || 'unknown';
        const favSpaceKey = s.homeSpaceKey || w.spaceKey;
        out.push(keepSame(last.get(s.uid), {
          key: s.uid,
          ref: s.ref,
          uid: s.uid,
          deviceId: w.deviceId,
          deviceName: w.deviceName,
          deviceUrl: w.deviceUrl || urlById.get(w.deviceId) || '',
          spaceKey: w.spaceKey,
          favSpaceKey,
          spaceName: w.cwd ? directoryNames.get(directoryOf(w.spaceKey)) : '',
          team: s.team,
          title: sessionName,
          // A Tab title never falls back to the terminal window title, so it needs the bare name.
          name: s.name || '',
          cwd: s.cwd || w.cwd,
          // DeviceManager already projects the authoritative DTO provider;
          // do not let the display title override it in the UI layer.
          provider: s.provider,
          state: curStatus,
          status: curStatus,
          fav: isAgentFav(favSpaceKey, s, favSet),
          conversation: s.conversation === true,
        }));
      }
    }
    lastAgents.current = keepSame(lastAgents.current, out);
    return lastAgents.current;
  }, [workspaces, spaces, urlById, favSet]);

  const agentByKey = useMemo(() => new Map(allAgents.map((a) => [a.key, a])), [allAgents]);
  const favCount = useMemo(() => allAgents.reduce((count, agent) => count + (agent.fav ? 1 : 0), 0), [allAgents]);
  const allWorkingCount = useMemo(() => (
    allAgents.filter((a) => a.state === 'working' || a.status === 'working').length
  ), [allAgents]);
  const favWorkingCount = useMemo(() => (
    allAgents.filter((a) => a.fav && (a.state === 'working' || a.status === 'working')).length
  ), [allAgents]);
  liveAgentKeysRef.current = new Set(allAgents.map((a) => a.key));
  const readyDeviceIds = useMemo(
    () => new Set(devices.filter((d) => d.checked && d.state === 'ready').map((d) => d.id)),
    [devices],
  );
  const liveSig = allAgents.filter((a) => readyDeviceIds.has(a.deviceId)).map((a) => a.key).join('\n');
  const liveUids = useMemo(() => new Set(liveSig.split('\n').filter(Boolean)), [liveSig]);

  const activeAgentSpace = activeKey && agentByKey.get(activeKey)?.spaceKey;
  const activeDirectory = activeAgentSpace ? directoryOf(activeAgentSpace) : null;

  // 行从列表消失 → 标记 closing → CLOSE_MS 后卸载侧栏行。消失不是关闭：
  // 列表抖动、筛选、重连都会让行消失，工作台布局只由确认的远端关闭修改。
  const prevAgents = useRef([]);
  const ghostTimers = useRef(new Map());
  useEffect(() => {
    const live = new Set(allAgents.map((a) => a.key));
    const vanished = prevAgents.current.filter((a) => !live.has(a.key) && !ghostTimers.current.has(a.key));
    prevAgents.current = allAgents;
    if (vanished.length === 0) return;
    setGhosts((g) => [...g, ...vanished]);
    setClosing((c) => {
      const next = { ...c };
      for (const a of vanished) next[a.key] = true;
      return next;
    });
    for (const a of vanished) {
      ghostTimers.current.set(a.key, setTimeout(() => {
        ghostTimers.current.delete(a.key);
        setGhosts((g) => g.filter((x) => x.key !== a.key));
        setClosing((c) => { const next = { ...c }; delete next[a.key]; return next });
      }, CLOSE_MS));
    }
  }, [allAgents]);

  const matchSelected = useCallback(
    (a) => (selected === 'all' ? true : selected === 'fav' ? a.fav : directoryOf(a.spaceKey) === selected),
    [selected],
  );

  const visibleAgents = useMemo(() => [
    ...allAgents.filter(matchSelected),
    ...ghosts.filter((g) => !agentByKey.has(g.key) && matchSelected(g)),
  ], [allAgents, ghosts, agentByKey, matchSelected]);

  useLayoutEffect(() => {
    if (!picks.length && !pendingOpen) return;
    // 退场动画仍占行，但会话已不在可选列表里。
    const keys = visibleAgents.filter((ag) => agentByKey.has(ag.key)).map((ag) => ag.key);
    const current = prunePicks(picks, keys);
    if (current !== picks) setPicks(current);

    if (!pendingOpen) return;
    setPendingOpen(null);
    // 点击后到提交前，选取与舞台尺寸都可能变化。
    if (pendingOpen.picks !== current) return;
    const next = openSideBySide(workspace, pendingOpen.uids, stageRef.current?.getBoundingClientRect());
    if (next !== workspace) {
      setWorkspace(next);
      setPicks([]);
    }
  }, [visibleAgents, agentByKey, picks, pendingOpen, workspace]);

  /* ——— H3：侧栏选择。Space 真正离开投影才回落 All；Agent 行仅在可见时保留，不自动重选 ——— */
  const [sidebarAgentUid, setSidebarAgentUid] = useState(null);
  const holdersRef = useRef(null); // { key, ids }: devices that last listed the selected directory
  // Navigation (focus change) selects its row; refreshes and reappearance never do.
  useEffect(() => { setSidebarAgentUid(activeKey || null); }, [activeKey]);
  useEffect(() => {
    // A checked host whose fresh catalog has not arrived yet has not removed anything.
    // Asked of the manager: at a cold start the `devices` state is still empty.
    const checked = dm.devices.filter((d) => d.checked);
    const pending = (id) => !modelledRef.current.has(id);
    const pendingAgent = (uid) => checked.some((d) => d.id === deviceOfUid(uid) && pending(d.id));
    const spaceKeys = new Set(spaces.map((sp) => sp.key));
    // Only the hosts that last listed the directory can report it gone; before it was ever seen
    // (a cold start), any checked host may still bring it.
    const row = spaces.find((sp) => sp.key === selected);
    if (row) holdersRef.current = { key: selected, ids: row.members.map((m) => m.deviceId) };
    const holders = holdersRef.current?.key === selected ? holdersRef.current.ids : null;
    if (checked.some((d) => pending(d.id) && (!holders || holders.includes(d.id)))) spaceKeys.add(selected);
    const { spaceKey } = resolveSidebarSelection({ spaceKey: selected, agentUid: null }, spaceKeys, new Set());
    const visible = new Set(allAgents
      .filter((a) => (spaceKey === 'all' ? true : spaceKey === 'fav' ? a.fav : directoryOf(a.spaceKey) === spaceKey))
      .map((a) => a.key));
    if (sidebarAgentUid && pendingAgent(sidebarAgentUid)) visible.add(sidebarAgentUid);
    const next = resolveSidebarSelection({ spaceKey: selected, agentUid: sidebarAgentUid }, spaceKeys, visible);
    if (next.spaceKey !== selected) setSelected(next.spaceKey);
    if (next.agentUid !== sidebarAgentUid) setSidebarAgentUid(next.agentUid);
  }, [dm, spaces, allAgents, selected, sidebarAgentUid, checkedDevices, readyDeviceIds, relisted]);

  // The sidebar always follows the visible session: once per Tab switch, session change or move of
  // that session to another directory (a cold start waits for its Space). Refreshes, renames and the
  // same session reappearing where it was never pull a manual choice back. Runs after the H3 fallback
  // above so that, when the old Space vanished with the move, the new one wins.
  const [reveal, setReveal] = useState(null);
  const followedRef = useRef(null);
  useEffect(() => {
    if (!activeKey || !activeDirectory) return;
    const target = [workspace.activeTabId, activeKey, activeDirectory].join('\n');
    if (followedRef.current === target) return;
    followedRef.current = target;
    setSelected(activeDirectory);
    setSidebarAgentUid(activeKey);
    setReveal({ uid: activeKey, spaceKey: activeDirectory });
  }, [workspace.activeTabId, activeKey, activeDirectory]);

  // "目录跟踪" decides only whether terminal-reported directories are taken up.
  const trackingRef = useRef(false);
  trackingRef.current = settings.directoryTracking;
  const handleDirectory = useCallback((uid, payload) => {
    const cwd = trackingRef.current ? parseReportedDirectory(payload) : null;
    const known = reportedRef.current.get(uid);
    if (!cwd || (known && !known.stale && known.cwd === cwd)) return;
    reportedRef.current.set(uid, { cwd, stale: false });
    publishReported();
  }, []);

  const openKeys = useMemo(() => getAllWorkspaceSessions(workspace), [workspace]);
  const startsInGuiRef = useRef(new Set()); // sessions this window just created in their conversation
  const { conversations, onFrame } = useConversations({
    dm, devices, agentByKey, relisted, openKeys, visibleKeys: visibleLeaves, startsInGui: startsInGuiRef,
  });
  onConversationRef.current = onFrame;
  // B1/B3: an ownership change learns exact bindings from the last trusted catalogs.
  // Every owner is passed as pending, so this never rebinds and never auto-opens.
  const openKeysSig = openKeys.join('\n');
  useEffect(() => {
    const selectedDeviceIds = new Set(dm.devices.filter((d) => d.checked).map((d) => d.id));
    setWorkspace((prev) => {
      let next = prev;
      for (const [deviceId, sessions] of catalogsRef.current) {
        if (!selectedDeviceIds.has(deviceId) || !dm.isReady(deviceId)) continue;
        next = reconcileWorkspaceListing(next, deviceId, sessions, {
          selectedDeviceIds,
          liveUids: new Set(),
          pendingCloseUids: new Set(getAllWorkspaceSessions(next)),
        }).state;
      }
      return next;
    });
  }, [dm, openKeysSig]);
  const knownLayoutAgentsRef = useRef(new Map());
  const layoutAgentByKey = useMemo(() => {
    const { byKey, known } = projectLayoutAgents(agentByKey, openKeys, knownLayoutAgentsRef.current);
    knownLayoutAgentsRef.current = known;
    return byKey;
  }, [agentByKey, openKeys]);

  const panes = useMemo(
    () => visibleLeaves.map((k) => layoutAgentByKey.get(k)).filter(Boolean),
    [visibleLeaves, layoutAgentByKey],
  );

  const activeAgent = focusedAgent(activeKey, layoutAgentByKey, panes);

  /* ——— 设备派生 ——— */
  const popoverDevices = useMemo(() => devices.map((d) => ({
    id: d.id,
    name: d.name,
    url: d.url,
    checked: d.checked,
    sub: deviceSub(d.url),
    online: d.state === 'ready',
    lastError: d.lastError || null,
  })), [devices]);

  const deviceLabel = useMemo(() => {
    if (devices.length === 0) return '未添加设备';
    const on = devices.filter((d) => d.checked);
    if (on.length === devices.length) return 'All Devices';
    if (on.length === 0) return '未勾选设备';
    return on.map((d) => d.name).join(' · ');
  }, [devices]);

  const anyDeviceOnline = devices.some((d) => d.state === 'ready');
  const localWslOnline = findLocalDevice(devices)?.state === 'ready';
  // H1: no local heal/bootstrap/connect (and no WSL outage card) for an unchecked local device.
  const localWslChecked = findLocalDevice(devices)?.checked === true;

  /* ——— Windows WSL 2 自动环境自检与连接自愈状态机 ——— */
  const [wslState, setWslState] = useState('idle'); // 'idle' | 'checking' | 'installing' | 'starting' | 'unready' | 'error'
  const [wslEnvStatus, setWslEnvStatus] = useState(null);
  const [wslError, setWslError] = useState('');
  const previousWslOnline = useRef(null);
  const wslStartPromiseRef = useRef(null);

  const localChecked = useCallback(() => findLocalDevice(dm.devices)?.checked === true, [dm]);

  const syncLocalTokenAndConnect = useCallback(async () => {
    if (!localChecked()) return false;
    const token = await nativeCapabilities.wsl.readServiceToken();
    if (!token || !localChecked()) return false;
    // Only the record at this computer's own service address may hold this token: another
    // loopback port can be a tunnel to another host.
    const id = dm.devices.find(isLocalDevice)?.id || dm.addDevice({ ...DEFAULT_LOCAL_DEVICE, token });
    if (dm.getDeviceToken(id) !== token) {
      dm.updateDevice(id, { token });
    }
    dm.connect(id);
    return true;
  }, [dm, localChecked]);

  const checkAndHealWsl = useCallback(() => {
    if (nativeCapabilities.platform !== 'windows') return Promise.resolve(false);
    // H1: unchecking Local stops the heal at the next step (no install/start/token read).
    const aborted = () => {
      if (localChecked()) return false;
      setWslState('idle');
      return true;
    };
    if (aborted()) return Promise.resolve(false);
    if (wslStartPromiseRef.current) return wslStartPromiseRef.current;

    const operation = (async () => {
      setWslState('checking');
      setWslError('');
      try {
        const status = await nativeCapabilities.wsl.checkEnvironment();
        if (aborted()) return false;
        setWslEnvStatus(status);
        // WSL/Ubuntu are hard prerequisites; tmux is not a reason to stop
        // before the daemon/token path runs. The bundled daemon owns the
        // session dependency and the native start path reports its real error.
        if (!status.wsl_installed || !status.ubuntu_installed) {
          setWslState('unready');
          return false;
        }
        // installService is only for first install or a bundled-version miss.
        // The native installer writes a version marker and is otherwise skipped.
        if (!status.service_installed) {
          setWslState('installing');
          await nativeCapabilities.wsl.installService();
          if (aborted()) return false;
          status.service_installed = true;
          setWslEnvStatus((prev) => ({
            ...(prev || status),
            service_installed: true,
          }));
        }

        // startService is idempotent: an already-ready 9900 endpoint returns
        // immediately; a starting daemon is polled natively at 25ms cadence.
        setWslState('starting');
        await nativeCapabilities.wsl.startService('agentmirrord');
        if (aborted()) return false;
        const synced = await syncLocalTokenAndConnect();
        if (aborted()) return false;
        if (!synced) {
          throw new Error('无法获取 WSL 会话服务配对令牌');
        }
        return true;
      } catch (err) {
        setWslState('error');
        setWslError(err?.message || 'WSL 检测异常');
        return false;
      }
    })();

    wslStartPromiseRef.current = operation.finally(() => {
      wslStartPromiseRef.current = null;
    });
    return wslStartPromiseRef.current;
  }, [localChecked, syncLocalTokenAndConnect]);

  useEffect(() => {
    const isWin = nativeCapabilities.platform === 'windows';
    if (!isWin) return;

    const previous = previousWslOnline.current;
    previousWslOnline.current = localWslOnline;
    // Even a healthy connection can point to the previous bundled daemon.
    // First launch checks the installed resources; only a local disconnect retriggers it.
    if (previous === null || (previous && !localWslOnline)) {
      checkAndHealWsl();
    } else if (localWslOnline) {
      setWslState('idle');
    }
  }, [checkAndHealWsl, localWslOnline]);

  // Issue #234: 客户端显式捕获端口冲突、502、或连接错误，严禁无限挂起在“正在唤醒”中
  useEffect(() => {
    if (wslState !== 'starting') return;
    const localDev = findLocalDevice(devices);
    if (localDev?.lastError) {
      const err = String(localDev.lastError);
      setWslState('error');
      if (err.includes('502') || err.includes('conflict') || err.includes('冲突')) {
        setWslError('端口 9900 被占用或健康检查失败 (502)，请检查后台服务');
      } else {
        setWslError(err);
      }
    }
  }, [wslState, devices]);

  // Re-checking local starts its bootstrap check afresh (unchecking already stopped its link).
  const previousLocalChecked = useRef(localChecked());
  useEffect(() => {
    const was = previousLocalChecked.current;
    previousLocalChecked.current = localWslChecked;
    if (nativeCapabilities.platform !== 'windows' || was === localWslChecked) return;
    previousWslOnline.current = localWslChecked ? false : null;
    if (localWslChecked) checkAndHealWsl();
    else setWslState('idle');
  }, [localWslChecked, checkAndHealWsl]);

  /* ——— level2：选中某个目录才订二级状态流，有这个目录的每台设备各订一个 ——— */
  const level2Ref = useRef(new Map()); // deviceId → spaceKey
  const level2Members = (spaces.find((sp) => sp.key === selected)?.members || []).map((m) => m.spaceKey).join('\n');
  useEffect(() => {
    const tracked = level2Ref.current;
    if (selected === 'all' || selected === 'fav') {
      tracked.clear();
      dm.unsubscribeLevel2();
      return;
    }
    const wanted = new Map(level2Members.split('\n').filter(Boolean).map((key) => [deviceOfUid(key), key]));
    for (const [id, key] of tracked) {
      if (wanted.get(id) === key) continue;
      tracked.delete(id);
      dm.unsubscribeLevel2(id);
    }
    for (const [id, key] of wanted) {
      if (tracked.has(id)) continue;
      tracked.set(id, key);
      dm.subscribeLevel2(key);
    }
  }, [dm, selected, level2Members]);

  /* ——— 会话动作 ——— */
  const pickClickRef = useRef(false);
  const openAgent = useCallback((key, gesture = 'single') => {
    if (dragCtrl.current?.suppressClickUntil && Date.now() < dragCtrl.current.suppressClickUntil) {
      return;
    }
    // 有扫选时单击只增减选取；同一次双击的第二击既不撤销第一击，也不打开会话。
    if (gesture === 'double') {
      if (pickClickRef.current) return;
    } else {
      pickClickRef.current = picks.length > 0;
      if (picks.length) {
        setPicks((prev) => togglePick(prev, key));
        return;
      }
    }
    if (dm.liveEpoch(key) === null) return;
    geomTrace('activate', { ref: key });
    setSidebarAgentUid(key);
    const tabId = gesture === 'double' ? newTabId() : undefined;
    setWorkspace((prev) => smartOpenSession(prev, key, { gesture, tabId }));
  }, [picks.length]);

  const toggleFav = useCallback((agent) => {
    setFavs((prev) => toggleAgentFav(prev, agent.favSpaceKey, agent));
  }, []);

  // K1 anchor: live sessions of ready hosts only; never another host's matching ref.
  const newAgentAnchorRef = useRef(null);
  const openNewAgentDialog = useCallback((spaceKey) => {
    const sessions = hostWorkspaces.flatMap((w) => (readyDeviceIds.has(w.deviceId)
      ? (w.sessions || []).map((s) => ({ uid: s.uid, deviceId: w.deviceId, ref: s.ref, cwd: s.cwd, name: s.name, spaceKey: w.spaceKey }))
      : []));
    const anchor = resolveNewAgentAnchor(spaceKey, activeKey, sessions);
    if (!anchor?.ref) {
      setToastMsg('该目录没有可用的 Agent 锚点');
      return;
    }
    newAgentAnchorRef.current = anchor.uid;
    setNewAgentSpace(anchor.spaceKey);
  }, [hostWorkspaces, activeKey, readyDeviceIds]);

  const handleCreateAgent = useCallback(({ name, provider, bypass, extraArgs, openMode }) => {
    const target = newAgentTarget;
    // Revalidate the anchor chosen when the dialog opened; never silently retarget.
    const anchor = target?.sessions?.find((session) => session.uid === newAgentAnchorRef.current);
    const anchorRef = anchor && isSameSpaceKey(dm.liveSpaceKey(anchor.uid), target.spaceKey) ? anchor.ref : null;
    if (!target || !anchorRef) {
      setToastMsg('该目录没有可用的 Agent 锚点');
      return;
    }
    const result = dm.createAgent({
      deviceId: target.deviceId,
      workspace: target.cwd,
      anchorRef,
      provider,
      name,
      bypass,
      extraArgs,
      openMode,
    });
    if (!result) {
      setToastMsg('创建请求未发送：设备未连接');
      return;
    }
    const timerKey = `create:${result.deviceId}:${result.reqId}`;
    clearTimeout(lifecycleTimerRef.current.get(timerKey));
    lifecycleTimerRef.current.set(timerKey, setTimeout(() => {
      lifecycleTimerRef.current.delete(timerKey);
      setCreatePending((pending) => (
        pending?.deviceId === result.deviceId && pending.reqId === result.reqId ? null : pending
      ));
      setToastMsg('创建请求超时，等待会话列表确认');
    }, openMode === 'gui' ? CONVERSATION_CREATE_TIMEOUT_MS : LIFECYCLE_TIMEOUT_MS));
    setCreatePending({ ...result, epoch: dm.liveEpoch(anchor.uid), withArgs: !!extraArgs, gui: openMode === 'gui' });
  }, [dm, newAgentTarget]);

  onErrorRef.current = ({ deviceId, code, message }) => {
    // Switching replaces the pane's process: the end of its old terminal stream is expected, not a failure.
    if (code === 'session_not_found' && message.startsWith('mirror closed')
      && [...conversations].some(([uid, { controller }]) => deviceOfUid(uid) === deviceId && controller.getState().pendingMode)) return;
    setToastMsg(code === 'auth' ? message
      : code === CLOSE_MAYBE_UNSUPPORTED ? '远端可能不支持关闭 Agent；本地工作区保持不变，关闭状态待核'
        : `${code}：${message}`);
  };

  // DeviceManager reports each close once. Only 'closed' (this request's ok
  // result + its own host's catalog dropping the ref) edits the workspace.
  onCloseOutcomeRef.current = ({ deviceId, reqId, uid, outcome, reason }) => {
    if (closePendingRef.current?.deviceId === deviceId && closePendingRef.current.reqId === reqId) {
      closePendingRef.current = null;
      setClosePending(null);
    }
    if (outcome === 'closed') {
      setWorkspace((prev) => removeSessionFromWorkspace(prev, uid));
      shims.current.delete(uid);
      pendingPasteRef.current.delete(uid);
    }
    setToastMsg({
      closed: 'Agent 已关闭',
      failed: `Agent 关闭失败：${reason || '未知原因'}`,
      unsupported: '远端不支持关闭 Agent；本地工作区保持不变',
      timeout: '关闭请求超时，状态待核',
      disconnected: '连接已断开，关闭状态待核',
    }[outcome]);
  };

  // One trusted catalog of a checked host: B1–B3 reconcile, then W2 at most once per link.
  onWorkspaceCatalogRef.current = ({ deviceId, sessions, pendingCloseUids }) => {
    catalogsRef.current.set(deviceId, sessions);
    listedRef.current.add(deviceId);
    for (const [uid, r] of reportedRef.current) if (deviceOfUid(uid) === deviceId) r.stale = true;
    const armed = sessions.length > 0 && autoOpenArmedRef.current.delete(deviceId);
    const selectedDeviceIds = new Set(dm.devices.filter((d) => d.checked).map((d) => d.id));
    const live = dm.liveUids;
    setWorkspace((prev) => {
      const { state, autoOpenUid } = reconcileWorkspaceListing(prev, deviceId, sessions, {
        selectedDeviceIds,
        liveUids: live,
        pendingCloseUids,
      });
      const tab = state.tabs?.find((t) => (t.id || t.uid) === state.activeTabId);
      const implicitBlank = !state.previewUid && !!tab && isBlankTab(tab) && tab.isImplicitBlank === true;
      return autoOpenUid && (armed || implicitBlank) ? smartOpenSession(state, autoOpenUid, { gesture: 'single' }) : state;
    });
    if (createPending?.deviceId === deviceId && createPending.ref) {
      dm.flushCreated(`${deviceId}::${createPending.ref}`, createPending.epoch);
    }
  };

  const submitCloseAgent = useCallback((agent) => {
    setCloseConfirmAgent(null);
    if (!agent?.key) return;
    if (closePendingRef.current) {
      setToastMsg('已有关闭请求处理中');
      return;
    }
    const result = dm.closeSession(agent.key);
    if (!result) {
      setToastMsg('关闭请求未发送：设备未连接');
      return;
    }
    closePendingRef.current = { ...result, uid: agent.key };
    setClosePending(closePendingRef.current);
  }, [dm]);

  const closeAgent = useCallback((agent) => {
    if (!agent?.key) return;
    if (closePending) {
      setToastMsg('已有关闭请求处理中');
      return;
    }
    setCloseConfirmAgent(agent);
  }, [closePending]);

  useEffect(() => {
    if (!lifecycleEvent || handledLifecycleNonceRef.current === lifecycleEvent.nonce) return;
    handledLifecycleNonceRef.current = lifecycleEvent.nonce;
    const { kind, deviceId, reqId, payload } = lifecycleEvent;
    if (kind === (createPending?.gui ? 'conversation_created' : 'create_agent_result') && createPending?.deviceId === deviceId && createPending.reqId === reqId && !createPending.ref) {
      const timerKey = `create:${deviceId}:${reqId}`;
      if (payload.ok === true && payload.ref) {
        // The result confirms tmux creation, not catalog publication. Keep the
        // dialog pending until listing/list_delta contains this exact ref.
        setCreatePending({ ...createPending, ref: payload.ref });
      } else if (payload.ok === true) {
        clearTimeout(lifecycleTimerRef.current.get(timerKey));
        lifecycleTimerRef.current.delete(timerKey);
        setCreatePending(null);
        setToastMsg('Agent 创建结果缺少会话引用，状态待核');
      } else {
        const labels = {
          invalid_field: '名称或目标参数无效',
          target_not_found: '创建位置已失效，请刷新目录',
          provider_unavailable: '当前设备不支持该 Agent',
          unsupported_bypass: '该 Agent 不支持 Bypass',
          invalid_args: '补充参数有误，请检查引号是否成对',
          launch_failed: createPending.withArgs ? '没能启动，请检查补充参数' : 'Agent 创建未确认，请刷新会话列表',
          ...(createPending.gui ? {
            provider_unavailable: '这台设备现在不能用图形界面打开它，可以改选终端',
            launch_failed: '没能以图形界面启动，可以改选终端再试',
          } : {}),
        };
        clearTimeout(lifecycleTimerRef.current.get(timerKey));
        lifecycleTimerRef.current.delete(timerKey);
        setToastMsg(labels[payload.reason] || (createPending.gui && payload.reason) || `Agent 创建失败：${payload.reason || '未知原因'}`);
        setCreatePending(null);
      }
    }
  }, [lifecycleEvent, createPending]);

  useEffect(() => {
    if (!createPending?.ref) return;
    const uid = `${createPending.deviceId}::${createPending.ref}`;
    if (dm.liveEpoch(uid) !== createPending.epoch) return;
    if (!agentByKey.has(uid)) {
      // The catalog may already be accepted but still waiting for its model timer.
      dm.flushCreated(uid, createPending.epoch);
      return;
    }
    const timerKey = `create:${createPending.deviceId}:${createPending.reqId}`;
    clearTimeout(lifecycleTimerRef.current.get(timerKey));
    lifecycleTimerRef.current.delete(timerKey);
    if (createPending.gui) {
      const shown = conversations.get(uid);
      if (shown) shown.controller.requestMode('gui');
      else startsInGuiRef.current.add(uid);
    }
    setWorkspace((prev) => smartOpenSession(prev, uid, { gesture: 'double', tabId: newTabId() }));
    setNewAgentSpace(null);
    setCreatePending(null);
    setToastMsg('Agent 已创建');
  }, [createPending, agentByKey, conversations, dm]);

  // H1: a create whose host is no longer checked and ready cannot be confirmed; it is never replayed.
  useEffect(() => {
    if (!createPending || readyDeviceIds.has(createPending.deviceId)) return;
    const timerKey = `create:${createPending.deviceId}:${createPending.reqId}`;
    clearTimeout(lifecycleTimerRef.current.get(timerKey));
    lifecycleTimerRef.current.delete(timerKey);
    setCreatePending(null);
    setToastMsg('连接已断开，创建状态待核');
  }, [createPending, readyDeviceIds]);

  useEffect(() => () => {
    for (const timer of lifecycleTimerRef.current.values()) clearTimeout(timer);
    lifecycleTimerRef.current.clear();
  }, []);

  const handleSelectTab = useCallback((uid) => {
    if (dragCtrl.current?.suppressClickUntil && Date.now() < dragCtrl.current.suppressClickUntil) {
      return;
    }
    setWorkspace((prev) => switchWorkspaceTab(prev, uid));
  }, []);

  const handleCloseTab = useCallback((uid) => {
    setWorkspace((prev) => closeWorkspaceTab(prev, uid));
    shims.current.delete(uid);
    pendingPasteRef.current.delete(uid);
  }, []);

  const handleCreateTab = useCallback(() => {
    setWorkspace((prev) => createWorkspaceTab(prev));
  }, []);

  const handlePinTab = useCallback((uid, pinned) => {
    setWorkspace((prev) => pinWorkspaceTab(prev, uid, pinned));
  }, []);

  const handleCloseOtherTabs = useCallback((uid) => {
    setWorkspace((prev) => closeOtherWorkspaceTabs(prev, uid));
  }, []);

  const handleCloseRightTabs = useCallback((uid) => {
    setWorkspace((prev) => closeRightWorkspaceTabs(prev, uid));
  }, []);

  // Issue #194: 重命名 Tab 并锁定防覆盖 (isCustomTitle: true)
  // 来自 tmux 的 list_delta 与 changed_sessions 窗口重命名 (window rename) 事件绝对不覆盖锁定标题
  const handleRenameTab = useCallback((tabId, newName, isCustomTitle = true) => {
    setWorkspace((prev) => renameWorkspaceTab(prev, tabId, newName, isCustomTitle));
  }, []);

  const handleResetTabTitle = useCallback((tabId) => {
    setWorkspace((prev) => resetWorkspaceTabTitle(prev, tabId));
  }, []);

  // Cmd/Ctrl+T 全局新建工作台快捷键。捕获阶段处理：终端聚焦时 xterm 会吞掉 Ctrl+T；
  // AltGr（Ctrl+Alt）输入的字符仍归终端。
  useEffect(() => {
    const handleGlobalKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        e.stopPropagation();
        handleCreateTab();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown, true);
  }, [handleCreateTab]);

  // K1: Windows Ctrl+N opens the existing New Agent dialog for the selected Space
  // (All/Favorites: the focused session's). Capture phase, so the terminal never sees it.
  const openNewAgentDialogRef = useRef(openNewAgentDialog);
  openNewAgentDialogRef.current = openNewAgentDialog;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    if (nativeCapabilities.platform !== 'windows') return undefined;
    const handleNewAgentKey = (e) => {
      const el = e.target || document.activeElement;
      const editing = !!el && !el.classList?.contains('xterm-helper-textarea')
        && Boolean(el.matches?.('input, textarea, select') || el.isContentEditable);
      const modal = Boolean(el?.closest?.('[role="dialog"]') || document.querySelector('[aria-modal="true"]'));
      if (!isNewAgentShortcut({
        key: e.key,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        repeat: e.repeat,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        editing,
        modal,
      })) return;
      e.preventDefault();
      e.stopPropagation();
      openNewAgentDialogRef.current(selectedRef.current);
    };
    window.addEventListener('keydown', handleNewAgentKey, true);
    return () => window.removeEventListener('keydown', handleNewAgentKey, true);
  }, []);

  // W3: commit on the Tab the menu was opened for; a stale menu or lost source does nothing.
  const handleAddToActiveTab = useCallback((uid, tabId) => {
    if (dm.liveEpoch(uid) === null) return;
    setWorkspace((prev) => (prev.activeTabId !== tabId ? prev : addSessionToActiveTab(prev, uid, acceptsStage)));
  }, [dm, acceptsStage]);

  const handleClosePane = useCallback((uid) => {
    setWorkspace((prev) => closeWorkspacePane(prev, uid));
  }, []);

  const handleSplitResize = useCallback(({ tabId, path, ratio, startRoot }) => {
    setWorkspace((prev) => {
      // 跨 Tab 误写阻断：若传入了 tabId，必须与当前活动的 activeTabId 一致，否则丢弃
      if (tabId && prev.activeTabId && tabId !== prev.activeTabId) {
        return prev;
      }
      return updateSplitRatio(prev, { tabId, path, ratio, startRoot });
    });
  }, []);

  const handleFocusPane = useCallback((uid) => {
    setWorkspace((prev) => {
      if (prev?.previewUid && prev.previewUid === uid) {
        return prev;
      }
      return focusWorkspacePane(prev, uid);
    });
  }, []);

  /* ——— 每个分裂列拿一个 Client 形状的薄 shim（按 uid 路由到 DeviceManager） ——— */
  const shims = useRef(new Map());
  const clientFor = useCallback((agent) => {
    let shim = shims.current.get(agent.key);
    if (!shim) {
      const uid = agent.key;
      shim = {
        // From the uid: a pane can mount before the model lists its session, when the agent has no deviceId.
        get isReady() { return dm.isReady(deviceOfUid(uid)) },
        subscribe: (_ref, rows, cols, reason, opts) => dm.subscribe(uid, rows, cols, reason, opts),
        unsubscribe: () => dm.unsubscribe(uid),
        resize: (_ref, rows, cols, reason) => dm.resize(uid, rows, cols, reason),
        scrollWheel: (_ref, delta) => dm.scrollWheel(uid, delta),
        scrollback: (_ref, fromLine, count) => dm.scrollback(uid, fromLine, count)?.reqId ?? null,
        getPresence: () => dm.getPresence(uid),
        /** Current link generation if the host lists this uid right now, else null. */
        liveEpoch: () => dm.liveEpoch(uid),
        sessionGrid: () => dm.sessionGrid(uid),
        /** 监听本会话的 presence 变化（是否有手机在线等） */
        onPresence: (fn) => presenceListeners.add(uid, fn),
        /** 只投递本列的二进制帧；返回退订函数 */
        onBinary: (fn) => binaryListeners.add(uid, fn),
      };
      shims.current.set(agent.key, shim);
    }
    return shim;
  }, [dm, binaryListeners, presenceListeners]);

  /* ——— 原生输入：xterm onData → 该列 uid ——— */
  // H1/H2: input goes only to a session its own checked, ready host lists in its current
  // accepted catalog (checked synchronously, not via the debounced model), and a
  // delayed action only on the link generation it started on. Never retargeted.
  const uidReady = useCallback((uid, epoch) => {
    const now = dm.liveEpoch(uid);
    return now !== null && (epoch === undefined || epoch === now);
  }, [dm]);

  const handlePaneText = useCallback((uid, text, epoch) => {
    if (!uidReady(uid, epoch)) { setToastMsg('未连接，未发送'); return }
    const sent = dm.input(uid, text);
    if (!sent) { setToastMsg('未发送'); return }
    ackGate.current.noteText(uid, sent);
  }, [dm, uidReady]);

  const handlePaneKey = useCallback((uid, key, epoch) => {
    if (!uidReady(uid, epoch)) { setToastMsg('未连接，未发送'); return }
    ackGate.current.takePending(uid);
    if (!dm.keys(uid, key)) setToastMsg('未发送');
  }, [dm, uidReady]);

  const handlePaneBytes = useCallback((uid, bytes, epoch) => {
    if (!uidReady(uid, epoch)) { setToastMsg('未连接，未发送'); return }
    if (!dm.inputBytes(uid, bytes)) setToastMsg('未发送');
  }, [dm, uidReady]);

  const paneCanSend = useCallback((uid, epoch) => (
    visibleLeavesRef.current.includes(uid) && uidReady(uid, epoch)
  ), [uidReady]);

  const handlePaneEnter = useCallback(async (uid, typedEpoch) => {
    const epoch = dm.liveEpoch(uid);
    if (epoch === null || (typedEpoch !== undefined && typedEpoch !== epoch)) { setToastMsg('未连接，未发送'); return; }
    const pendingPaste = pendingPasteRef.current.get(uid);
    if (pendingPaste) await pendingPaste.catch(() => {});
    if (!paneCanSend(uid, epoch)) return;
    await submitPaneEnter({
      ready: true,
      pending: ackGate.current.takePending(uid),
      waitAck: (sent) => ackGate.current.waitAck(sent),
      // A held text ACK releases Enter only while the same link still lists the session.
      sendBareEnter: () => uidReady(uid, epoch) && dm.input(uid, ''),
      onToast: setToastMsg,
    });
  }, [dm, paneCanSend, uidReady]);

  const handleAttachment = useCallback(async (uid, attachment, epoch) => {
    if (!uidReady(uid, epoch)) { setToastMsg('未连接，图片未发送'); return; }
    try {
      await dm.uploadAndPreview(uid, attachment, epoch ?? dm.liveEpoch(uid));
    } catch (e) {
      setToastMsg(e?.message || '图片上传失败');
    }
  }, [dm, uidReady]);

  const handlePaneCtrlV = useCallback(async (uid) => {
    const epoch = dm.liveEpoch(uid);
    if (!paneCanSend(uid, epoch)) return;
    try {
      const result = await readCtrlV();
      if (!paneCanSend(uid, epoch)) return;
      if (result?.kind === 'image' && result.attachment) {
        await handleAttachment(uid, result.attachment, epoch);
        return;
      }
      setToastMsg('剪贴板中没有图片');
    } catch (e) {
      setToastMsg(e?.message || '读取剪贴板图片失败');
    }
  }, [dm, handleAttachment, paneCanSend]);

  const handlePaneForceText = useCallback(async (uid) => {
    const epoch = dm.liveEpoch(uid);
    if (!paneCanSend(uid, epoch)) return;
    const isWindows = nativeCapabilities.platform === 'windows';
    if (isWindows) {
      try {
        let files = null;
        try { files = await readClipboardFiles(); } catch {}
        if (files?.length) {
          const paths = formatClipboardFiles(files);
          if (paths && paneCanSend(uid, epoch)) {
            handlePaneText(uid, paths, epoch);
            return;
          }
        }
        const text = await nativeCapabilities.clipboard.readText();
        if (text && paneCanSend(uid, epoch)) {
          handlePaneText(uid, text, epoch);
          return;
        }
        if (!text) {
          setToastMsg('剪贴板中没有文本');
        }
      } catch {
        setToastMsg('读取剪贴板文本失败');
      }
    }
  }, [dm, handlePaneText, paneCanSend]);

  /** Run one pane's pastes one after another; its Enter waits for them. */
  const queuePaste = useCallback((uid, paste) => {
    const previous = pendingPasteRef.current.get(uid) || Promise.resolve();
    const pendingPaste = previous.catch(() => {}).then(paste);
    pendingPasteRef.current.set(uid, pendingPaste);
    const done = () => { if (pendingPasteRef.current.get(uid) === pendingPaste) pendingPasteRef.current.delete(uid); };
    pendingPaste.then(done, done);
    return pendingPaste;
  }, []);

  const handlePanePaste = useCallback((uid, event) => {
    // 1. 同步从 event 提取数据快照（不等待异步，防止 clipboardData 过期，裁决 §5.3）
    const snapshot = extractPasteEventSnapshot(event);
    // The paste belongs to the link generation it happened on (H1/H2).
    const epoch = dm.liveEpoch(uid);
    // The clipboard may change before the queue gets here: ask for its file list now.
    const reading = snapshot.hasFiles ? readClipboardFiles().catch(() => null) : null;
    return queuePaste(uid, async () => {
      const files = await reading;
      if (!paneCanSend(uid, epoch)) return;

      const device = dm.devices.find((d) => d.id === deviceOfUid(uid));
      let content;
      try {
        content = choosePaste({ ...snapshot, files, remote: !isLocalDevice(device) });
      } catch (e) {
        setToastMsg(e.message);
        return;
      }

      // 复用 handlePaneText，绝不自动敲回车
      if (content.kind === 'text') {
        handlePaneText(uid, content.text, epoch);
        return;
      }

      // 图片 (image/*)，解析 bytes 触发上传与预贴
      if (content.kind === 'image') {
        let attachment = null;
        try {
          attachment = await fileToImageAttachment(content.imageFile);
        } catch {}
        if (!paneCanSend(uid, epoch)) return;
        if (attachment) {
          await handleAttachment(uid, attachment, epoch);
          return;
        }
        setToastMsg('图片数据读取失败');
        return;
      }

      // 空或不支持的内容
      setToastMsg('剪贴板为空或内容无法粘贴');
    });
  }, [dm, handleAttachment, handlePaneText, paneCanSend, queuePaste]);

  // Files from the system file manager go to the terminal under the pointer, not to the current pane.
  useEffect(() => nativeCapabilities.window.onFileDrop(({ paths, x, y }) => {
    const body = document.elementFromPoint(x, y)?.closest('.terminalpane-body');
    const uid = body?.closest('[data-pane-uid]')?.dataset.paneUid;
    if (!uid || !paths?.length) return;
    const epoch = dm.liveEpoch(uid);
    if (!paneCanSend(uid, epoch)) return;
    handleFocusPane(uid);
    body.querySelector('.xterm-helper-textarea')?.focus();
    nativeCapabilities.window.setFocus().catch(() => {});
    queuePaste(uid, () => {
      if (!paneCanSend(uid, epoch)) return;
      let text;
      try {
        text = formatClipboardFiles(paths);
      } catch (e) {
        setToastMsg(e.message);
        return;
      }
      handlePaneText(uid, text, epoch);
    });
  }), [dm, handleFocusPane, handlePaneText, paneCanSend, queuePaste]);

  const paneIo = useMemo(() => ({
    onNotice: setToastMsg,
    onText: handlePaneText,
    onKey: handlePaneKey,
    onBytes: handlePaneBytes,
    onEnter: handlePaneEnter,
    onCtrlV: handlePaneCtrlV,
    onPaste: handlePanePaste,
    onForceTextPaste: handlePaneForceText,
    onShowHistory: showHistory,
    onHideHistory: hideHistory,
  }), [setToastMsg, handlePaneText, handlePaneKey, handlePaneBytes, handlePaneEnter, handlePaneCtrlV, handlePanePaste, handlePaneForceText, showHistory, hideHistory]);
  const focusedUid = activeAgent && liveUids.has(activeAgent.key) ? activeAgent.key : null;
  const terminalFont = settings['terminal.fontFamily'];
  const terminalFontSize = settings['terminal.fontSize'];
  const renderPane = useCallback((agent, dimensions) => (
    <PaneView
      agent={agent}
      conversation={conversations.get(agent.key)}
      client={clientFor(agent)}
      live={liveUids.has(agent.key)}
      focused={agent.key === focusedUid}
      containerWidth={dimensions?.containerWidth}
      containerHeight={dimensions?.containerHeight}
      isVisible={dimensions?.isVisible ?? true}
      fontFamily={terminalFont}
      fontSize={terminalFontSize}
      historyDock={agent.key === historyUid ? historyDock : null}
      onDirectory={dimensions?.onDirectory}
      io={paneIo}
    />
  ), [conversations, clientFor, liveUids, focusedUid, terminalFont, terminalFontSize, historyUid, historyDock, paneIo]);

  /* ——— 设备 ——— */
  const handleAddDevice = useCallback(({ name, url, token, hostId, routes }) => {
    const label = name || deviceSub(url).split(' · ')[0];
    // 同一端口的回环地址再登记一次就更新原记录；另一个端口可能是通往别的主机的隧道，另起一条（RC-1341）。
    const known = isLocalUrl(url)
      && dm.devices.find((d) => isLocalUrl(d.url) && new URL(d.url).port === new URL(url).port);
    if (known) {
      dm.updateDevice(known.id, { name: label, url, token });
    } else {
      dm.addDevice({ name: label, url, token, hostId, routes });
    }
    dm.connectAll();
    setAddDeviceOpen(false);
    setNearbyOpen(false);
    setDevices(dm.devices);
  }, [dm]);

  const connectPairedHost = useCallback((id) => {
    dm.setChecked(id, true);
    dm.connect(id);
    setNearbyOpen(false);
    setDevices(dm.devices);
  }, [dm]);

  const handleToggleDevice = useCallback((id, next) => {
    dm.setChecked(id, next);
    setDevices(dm.devices);
  }, [dm]);

  const handleToggleAllDevices = useCallback((next) => {
    for (const d of dm.devices) dm.setChecked(d.id, next);
    setDevices(dm.devices);
  }, [dm]);

  const handleRenameDevice = useCallback((id, newName) => {
    if (typeof dm.renameDevice === 'function') {
      dm.renameDevice(id, newName);
    } else {
      dm.updateDevice(id, { name: newName });
    }
    setDevices(dm.devices);
  }, [dm]);

  const handleRemoveDevice = useCallback((id) => {
    dm.removeDevice(id);
    setDevices(dm.devices);
  }, [dm]);

  const handlePairMobile = useCallback(async () => {
    setDevicesOpen(false);
    if (typeof dm.fetchLocalHostIdentity === 'function') {
      try { await dm.fetchLocalHostIdentity(); } catch {}
    }
    setPairingPayload(dm.createPairingPayload() || dm.createPairingDraft());
    setPairingOpen(true);
  }, [dm]);

  const savePairingToken = useCallback((token) => {
    dm.savePairingToken(token);
  }, [dm]);

  const closePairing = useCallback(() => {
    setPairingOpen(false);
    setPairingPayload(null);
  }, []);

  /* ——— 右键菜单 ——— */
  const closeMenu = useCallback(() => setMenu(null), []);

  const triggerReflow = useCallback((uid) => {
    if (!uid) return;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('terminal:reflow', { detail: { uid } }));
    }
  }, []);

  const handleReflowTab = useCallback((tabKey) => {
    const tab = workspace.tabs.find((t) => (t.id || t.uid) === tabKey);
    const uids = tab
      ? ((tab.root && typeof tab.root === 'object') ? getLeaves(tab.root) : (tab.activeUid ? [tab.activeUid] : (tab.uid ? [tab.uid] : [])))
      : [tabKey];
    for (const uid of uids) {
      triggerReflow(uid);
    }
  }, [workspace.tabs, triggerReflow]);

  const handleReflowPane = useCallback((uid) => {
    triggerReflow(uid);
  }, [triggerReflow]);

  const openMenu = useCallback((e, kind, id, selection, pin) => {
    e.preventDefault();
    e.stopPropagation();
    dragCtrl.current?.cancel('contextmenu');
    setMenu({
      kind,
      id,
      selection,
      pin,
      tabId: workspaceRef.current.activeTabId,
      x: Math.min(e.clientX, window.innerWidth - MENU_W - 8),
      y: Math.min(e.clientY, window.innerHeight - MENU_H - 8),
    });
  }, []);

  const handleSpaceMenu = useCallback((e, key) => {
    if (key === 'all' || key === 'fav') { e.preventDefault(); return; }
    // The wanted state is fixed now; a menu that outlives a change never toggles it back.
    const path = spaces.find((sp) => sp.key === key)?.cwd;
    openMenu(e, 'space', key, undefined, path && { path, pinned: !pins.includes(path) });
  }, [openMenu, spaces, pins]);
  const pinDirectory = useCallback(({ path, pinned }) => {
    const next = setPinned(pins, path, pinned);
    if (next === pins) return;
    LS.write(PINS_KEY, next);
    setPins(next);
  }, [pins]);
  const handleAgentMenu = useCallback((e, key, selection) => {
    openMenu(e, selection ? 'picks' : 'agent', key, selection);
  }, [openMenu]);

  const [picksFit, setPicksFit] = useState(false);
  useLayoutEffect(() => {
    if (!menu?.selection) return;
    const stage = stageRef.current;
    const measure = () => setPicksFit(fitsSideBySide(stage?.getBoundingClientRect(), menu.selection.uids.length));
    measure();
    if (!stage) return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [menu]);

  const menuItems = useMemo(() => {
    if (!menu) return [];
    const icon = (El, extra) => <El size={14} strokeWidth={1.9} {...extra} />;

    if (menu.kind === 'space') {
      const space = spaces.find((s) => s.key === menu.id);
      return [{
        key: 'new-agent',
        label: '新建 Agent',
        icon: icon(PlusIcon),
        color: 'var(--text)',
        onClick: () => { closeMenu(); openNewAgentDialog(space?.key); },
      }, menu.pin && {
        key: 'pin',
        label: menu.pin.pinned ? '固定' : '取消固定',
        icon: icon(PinIcon),
        color: 'var(--text)',
        onClick: () => { closeMenu(); pinDirectory(menu.pin); },
      }].filter(Boolean);
    }

    if (menu.kind === 'agent') {
      const agent = agentByKey.get(menu.id);
      if (!agent) return [];
      // W3: only a live UID absent from the active Tab whose candidate tree fits.
      const canAdd = dm.liveEpoch(agent.key) !== null && menu.tabId === workspace.activeTabId
        && addSessionToActiveTab(workspace, agent.key, acceptsStage) !== workspace;
      return [
        canAdd ? {
          key: 'add-to-tab',
          label: '添加到当前标签页',
          icon: icon(PlusIcon),
          color: 'var(--text)',
          onClick: () => { closeMenu(); handleAddToActiveTab(agent.key, menu.tabId); },
        } : null,
        {
          key: 'fav',
          label: agent.fav ? '取消收藏' : '收藏',
          icon: agent.fav
            ? <StarIcon size={14} fill="currentColor" />
            : icon(StarOutline),
          color: agent.fav ? 'var(--amber-deep)' : 'var(--text)',
          onClick: () => { closeMenu(); toggleFav(agent); },
        },
        {
          key: 'close',
          label: '关闭 agent-cli',
          icon: icon(XIcon, { strokeWidth: 2 }),
          color: 'var(--danger)',
          separator: true,
          disabled: closePending?.uid === agent.key,
          onClick: () => { closeMenu(); closeAgent(agent); },
        },
      ].filter(Boolean);
    }

    if (menu.kind === 'picks') {
      const { selection } = menu;
      const count = selection.uids.length;
      return [{
        key: 'side-by-side',
        label: picksFit ? `在右侧新标签页并排打开（${count}）` : `窗口太窄，放不下 ${count} 列并排`,
        disabled: !picksFit || selection.picks !== picks,
        onClick: () => {
          if (selection.picks === picks && fitsSideBySide(stageRef.current?.getBoundingClientRect(), count)) {
            setPendingOpen(selection);
          }
        },
      }];
    }

    if (menu.kind === 'sidebarView') {
      const check = (active) => active ? icon(CheckIcon) : <span aria-hidden="true" style={{ width: 14 }} />;
      return [
        {
          key: 'topDown', label: '自上而下',
          icon: check(sidebarOrder === 'topDown'), onClick: () => chooseSidebarOrder('topDown'),
        },
        {
          key: 'bottomUp', label: '自下往上',
          icon: check(sidebarOrder === 'bottomUp'), onClick: () => chooseSidebarOrder('bottomUp'),
        },
        {
          key: 'singleColumn', label: '单列', separator: true,
          icon: check(sidebarLayout === 'singleColumn'), onClick: () => chooseSidebarLayout('singleColumn'),
        },
        {
          key: 'twoColumn', label: '双列',
          icon: check(sidebarLayout === 'twoColumn'), onClick: () => chooseSidebarLayout('twoColumn'),
        },
      ];
    }

    if (menu.kind === 'tab') {
      const tab = workspace.tabs.find((t) => (t.id || t.uid) === menu.id);
      const isPinned = !!tab?.pinned;
      const tabIdx = workspace.tabs.findIndex((t) => (t.id || t.uid) === menu.id);
      const unpinnedCount = workspace.tabs.filter((t) => !t.pinned).length;

      return [
        {
          key: 'reflow',
          label: '适应当前窗口',
          icon: icon(ReflowIcon),
          color: 'var(--text)',
          onClick: () => { closeMenu(); handleReflowTab(menu.id); },
        },
        tab?.isCustomTitle ? {
          key: 'reset-title',
          label: '恢复自动标题',
          icon: icon(ReflowIcon),
          color: 'var(--text)',
          onClick: () => { closeMenu(); handleResetTabTitle(menu.id); },
        } : null,
        {
          key: 'pin',
          label: isPinned ? '取消固定' : '固定到最左',
          icon: icon(PinIcon),
          color: 'var(--text)',
          onClick: () => { closeMenu(); handlePinTab(menu.id, !isPinned); },
        },
        {
          key: 'close-tab',
          label: '关闭工作台',
          icon: icon(XIcon, { strokeWidth: 2 }),
          color: 'var(--danger)',
          separator: true,
          onClick: () => { closeMenu(); handleCloseTab(menu.id); },
        },
        {
          key: 'close-others',
          label: '关闭其他工作台',
          icon: icon(XIcon, { strokeWidth: 2 }),
          color: 'var(--text)',
          disabled: unpinnedCount <= 1 || isPinned,
          onClick: () => { closeMenu(); handleCloseOtherTabs(menu.id); },
        },
        {
          key: 'close-right',
          label: '关闭右侧所有工作台',
          icon: icon(CloseRightIcon),
          color: 'var(--text)',
          disabled: tabIdx < 0 || tabIdx >= workspace.tabs.length - 1,
          onClick: () => { closeMenu(); handleCloseRightTabs(menu.id); },
        },
      ].filter(Boolean);
    }

    // pane
    const agent = agentByKey.get(menu.id);
    const conversation = conversations.get(menu.id);
    const { mode, phase } = conversation?.getState() ?? {};
    return [
      {
        key: 'reflow',
        label: '适应当前窗口',
        icon: icon(ReflowIcon),
        color: 'var(--text)',
        onClick: () => { closeMenu(); handleReflowPane(menu.id); },
      },
      mode === 'terminal' && phase !== 'unavailable' && {
        key: 'conversation',
        label: '切换为 GUI 模式',
        icon: icon(LayersIcon),
        color: 'var(--text)',
        onClick: () => { closeMenu(); conversation.controller.requestMode('gui'); },
      },
      mode === 'gui' && {
        key: 'conversation',
        label: '切换为终端模式',
        icon: icon(TerminalIcon),
        color: 'var(--text)',
        onClick: () => { closeMenu(); conversation.controller.requestMode('terminal'); },
      },
      {
        key: 'fav',
        label: agent?.fav ? '取消收藏' : '收藏',
        icon: agent?.fav
          ? <StarIcon size={14} fill="currentColor" />
          : icon(StarOutline),
        color: agent?.fav ? 'var(--amber-deep)' : 'var(--text)',
        onClick: () => { if (agent) { closeMenu(); toggleFav(agent); } },
      },
      {
        key: 'close-pane',
        label: '关闭此分屏',
        icon: icon(XIcon, { strokeWidth: 2 }),
        color: 'var(--danger)',
        separator: true,
        disabled: visibleLeaves.length <= 1 && menu.id !== workspace.previewUid,
        onClick: () => { closeMenu(); handleClosePane(menu.id); },
      },
    ].filter(Boolean);
  }, [
    menu,
    conversations,
    picks,
    picksFit,
    sidebarLayout,
    chooseSidebarLayout,
    sidebarOrder,
    chooseSidebarOrder,
    spaces,
    agentByKey,
    liveUids,
    relisted,
    acceptsStage,
    handleAddToActiveTab,
    workspace,
    visibleLeaves,
    closeMenu,
    openNewAgentDialog,
    pinDirectory,
    toggleFav,
    closeAgent,
    closePending,
    handlePinTab,
    handleReflowTab,
    handleReflowPane,
    handleCloseTab,
    handleCloseOtherTabs,
    handleCloseRightTabs,
    handleClosePane,
  ]);

  /* ——— 收起后悬停浮出侧栏 ——— */
  // 'none' until the first peek of this collapse; 'closed' keeps the width change unanimated.
  const [peek, setPeek] = useState('none');
  const floating = folded && peek === 'open';
  const peekRef = useRef(null);
  const leftRef = useRef(null);
  const expandBtnRef = useRef(null);
  const overExpandRef = useRef(false);
  const pointerRef = useRef(null); // last { x, y } inside the window, else null
  const pressedRef = useRef(false);
  const overlayOpenRef = useRef(false);
  overlayOpenRef.current = menu !== null || devicesOpen || settingsOpen || addDeviceOpen || nearbyOpen || pairingOpen
    || newAgentSpace !== null || closeConfirmAgent !== null;

  useEffect(() => {
    if (!folded) return undefined;
    let holder = null;
    const isBusy = () => overlayOpenRef.current || pressedRef.current
      || Boolean(leftRef.current?.contains(document.activeElement)
        && document.activeElement.matches('input, textarea, select, [contenteditable="true"]'));
    const isInside = () => {
      if (!document.hasFocus()) return false;
      if (overExpandRef.current) return true;
      const p = pointerRef.current;
      const button = expandBtnRef.current?.getBoundingClientRect();
      const left = leftRef.current?.getBoundingClientRect();
      if (!p || !button || !left) return false;
      const within = (l, t, r, b) => p.x >= l && p.x < r && p.y >= t && p.y < b;
      return within(left.left, left.top, left.right, left.bottom)
        || within(button.left, button.top, button.right, left.top);
    };
    const onChange = (open) => {
      const focus = document.activeElement;
      const usable = (el) => el && el !== document.body && el.isConnected && !el.closest('[inert]');
      if (open) {
        holder = usable(focus) ? focus : null;
      } else if (leftRef.current?.contains(focus) || (holder && (!focus || focus === document.body))) {
        // A click in the sidebar took the keyboard: give it back, unless the holder is no longer the active pane.
        const active = document.querySelector('.pane-host.is-active .xterm-helper-textarea');
        const pane = holder?.closest('.pane-host');
        const back = usable(holder) && (!pane || pane.classList.contains('is-active')) ? holder : active;
        back?.focus({ preventScroll: true });
      }
      setPeek(open ? 'open' : 'closed');
    };
    const ctrl = createSidebarPeek({ canOpen: () => document.hasFocus() && !isBusy(), isBusy, isInside, onChange });
    peekRef.current = ctrl;

    const track = (e) => {
      pointerRef.current = { x: e.clientX, y: e.clientY };
      pressedRef.current = e.type !== 'pointercancel' && e.buttons !== 0;
      ctrl.moved();
    };
    const leave = () => {
      pointerRef.current = null;
      overExpandRef.current = false;
      ctrl.moved();
    };
    const recheck = () => ctrl.moved();
    const events = ['pointermove', 'pointerdown', 'pointerup', 'pointercancel'];
    for (const type of events) window.addEventListener(type, track, true);
    document.documentElement.addEventListener('pointerleave', leave);
    window.addEventListener('blur', recheck);
    return () => {
      for (const type of events) window.removeEventListener(type, track, true);
      document.documentElement.removeEventListener('pointerleave', leave);
      window.removeEventListener('blur', recheck);
      ctrl.dispose();
      peekRef.current = null;
      overExpandRef.current = false;
      pressedRef.current = false;
      setPeek('none');
    };
  }, [folded]);

  const handleExpandHover = (e) => {
    const on = e.type === 'pointerenter';
    overExpandRef.current = on;
    pointerRef.current = { x: e.clientX, y: e.clientY };
    pressedRef.current = e.buttons > 0;
    peekRef.current?.hover(on);
  };

  const noDevices = devices.length === 0;
  // An offline conversation keeps its rows, draft and usage panel in view: no placeholder replaces it.
  const conversing = [workspace.previewUid, ...visibleLeaves].some((uid) => conversations.get(uid)?.getState().mode === 'gui');
  const isWindows = nativeCapabilities.platform === 'windows';

  return (
    <div className={`app-root${folded ? ' is-collapsed' : ''}${nativeFullscreen ? ' is-fullscreen' : ''}${isWindows ? ' is-windows' : ''}`}>
      <div className="app-body">
        <div
          ref={leftRef}
          className={`app-left${floating ? ' is-floating' : folded ? ' is-collapsed' : ''}${folded && peek !== 'none' ? ' is-peeked' : ''}${columns === 2 ? ' is-two-column' : ''}`}
          style={{
            width: folded && !floating ? 0 : `calc(${columns} * (${cardWidth}px + var(--card-gutter, 6px)))`,
            '--sidebar-columns': columns,
          }}
        >
          {!floating && <TitleBar
            fullscreen={nativeFullscreen}
            sidebarCollapsed={folded}
            onToggleSidebar={() => chooseCollapsed(!folded)}
          >
            {!folded && (
              <button
                type="button"
                className="tb-btn tb-view-options"
                data-tauri-drag-region="false"
                title="视图选项"
                aria-label="视图选项"
                aria-haspopup="menu"
                aria-expanded={menu?.kind === 'sidebarView'}
                onClick={(e) => {
                  const { left, bottom } = e.currentTarget.getBoundingClientRect();
                  setMenu({ kind: 'sidebarView', x: left, y: bottom + 4 });
                }}
              >
                <GridIcon size={16} />
              </button>
            )}
          </TitleBar>}
          <Sidebar
            collapsed={folded && !floating}
            borrowed={borrowed}
            spacesOpen={spacesOpen}
            onToggleSpaces={() => setSpacesOpen((v) => !v)}
            agentsOpen={agentsOpen}
            onToggleAgents={() => setAgentsOpen((v) => !v)}
            selected={selected}
            onSelect={setSelected}
            spaces={spaces}
            agents={visibleAgents}
            allCount={allAgents.length}
            allWorkingCount={allWorkingCount}
            favCount={favCount}
            favWorkingCount={favWorkingCount}
            closing={closing}
            onSpaceMenu={handleSpaceMenu}
            onNewAgent={openNewAgentDialog}
            onAgentMenu={handleAgentMenu}
            onOpenAgent={openAgent}
            onAgentPointerDown={handleAgentPointerDown}
            activeUid={sidebarAgentUid}
            deviceLabel={deviceLabel}
            anyDeviceOnline={anyDeviceOnline}
            onToggleDevices={() => setDevicesOpen((v) => !v)}
            onOpenSettings={() => setSettingsOpen(true)}
            multiDevice={multiDevice}
            twoColumn={columns === 2}
            cardWidth={cardWidth}
            sidebarOrder={sidebarOrder}
            pins={pins}
            reveal={reveal}
            picks={picks}
            onPicksChange={setPicks}
          />
          {borrowed && <div ref={setHistoryDock} className="history-dock" />}
        </div>

        <main className="app-main">
          <header className={`tb-session-header${folded ? ' is-sidebar-collapsed' : ''}${isWindows ? ' is-windows' : ''}`} data-tauri-drag-region="deep">
            {folded && (
              <>
                {!isWindows && <div className="tb-traffic-lights" aria-hidden="true" />}
                <button
                  ref={expandBtnRef}
                  type="button"
                  className={`tb-btn tb-sidebar-toggle${floating ? ' is-peeking' : ''}`}
                  data-tauri-drag-region="false"
                  title="展开侧栏"
                  aria-label="展开侧栏"
                  onPointerEnter={handleExpandHover}
                  onPointerLeave={handleExpandHover}
                  onClick={() => chooseCollapsed(false)}
                >
                  <SidebarIcon size={16} strokeWidth={1.8} />
                </button>
              </>
            )}
            <TabBar
              tabs={workspace.tabs}
              activeTabId={workspace.activeTabId}
              activeUid={workspace.activeUid}
              visibleUids={visibleLeaves}
              draggingUid={draggingUid}
              agentsByUid={layoutAgentByKey}
              sessionBindings={workspace.sessionBindings}
              onSelectTab={handleSelectTab}
              onCloseTab={handleCloseTab}
              onCreateTab={handleCreateTab}
              onRenameTab={handleRenameTab}
              onContextMenu={(e, tab) => openMenu(e, 'tab', tab.id || tab.uid)}
              onPointerDown={handleTabPointerDown}
            />
            {/* 顶部长按拖窗收敛至原生 data-tauri-drag-region="deep"，由 Tauri 官方 drag.js 原生触发 startDragging */}
            <div className="tb-drag" />
            {isWindows && <WindowsWindowControls />}
          </header>

          <div className="main-stage-container">
            {isWindows && !anyDeviceOnline && !conversing && wslState !== 'idle' && localWslChecked ? (
              <WslBootstrapCard
                state={wslState}
                envStatus={wslEnvStatus}
                errorMsg={wslError}
                onRetry={checkAndHealWsl}
              />
            ) : noDevices ? (
              <div className="app-empty">
                <div className="app-empty-icon"><TerminalIcon size={20} /></div>
                <div className="app-empty-title">还没有添加设备</div>
                <div className="app-empty-sub">连接一台运行 Corral 会话服务的机器，开始镜像它的 Agent</div>
                <button type="button" className="app-empty-btn" onClick={() => setAddDeviceOpen(true)}>
                  添加设备
                </button>
              </div>
            ) : (
              <SplitPanes
                stageRef={stageRef}
                root={workspace.root}
                tabs={workspace.tabs}
                activeUid={workspace.activeUid}
                activeTabId={workspace.activeTabId}
                previewUid={workspace.previewUid}
                agentByKey={layoutAgentByKey}
                onDirectory={handleDirectory}
                onFocusPane={handleFocusPane}
                onClosePane={handleClosePane}
                onSplitResize={handleSplitResize}
                onPaneMenu={(e, key) => openMenu(e, 'pane', key)}
                renderPane={renderPane}
              />
            )}
          </div>
        </main>
      </div>

      {devicesOpen && (
        <DevicesPopover
          devices={popoverDevices}
          onToggle={handleToggleDevice}
          onToggleAll={handleToggleAllDevices}
          onRenameDevice={handleRenameDevice}
          onRemoveDevice={handleRemoveDevice}
          onAddDevice={() => { setDevicesOpen(false); setAddDeviceOpen(true) }}
          onPairMobile={handlePairMobile}
          onClose={() => setDevicesOpen(false)}
        />
      )}

      <ContextMenu
        open={menu !== null}
        x={menu ? menu.x : 0}
        y={menu ? menu.y : 0}
        items={menuItems}
        onClose={closeMenu}
      />

      <AddDeviceDialog
        open={addDeviceOpen}
        onSubmit={handleAddDevice}
        onNearby={() => { setAddDeviceOpen(false); setNearbyOpen(true); }}
        onCancel={() => setAddDeviceOpen(false)}
      />

      {nearbyOpen && (
        <NearbyHostsDialog
          devices={devices}
          onConnectPaired={connectPairedHost}
          onRegister={handleAddDevice}
          onManual={() => { setNearbyOpen(false); setAddDeviceOpen(true); }}
          onCancel={() => setNearbyOpen(false)}
        />
      )}

      <PairingDialog
        open={pairingOpen}
        payload={pairingPayload}
        onCancel={closePairing}
        onCopied={setToastMsg}
        onSaveToken={savePairingToken}
      />

      <NewAgentDialog
        open={newAgentSpace !== null}
        spaceName={spaces.find((sp) => sp.key === newAgentTarget?.cwd)?.name || newAgentTarget?.cwd || ''}
        launchers={newAgentLaunchers}
        loading={!!createPending}
        defaultOpenMode={settings.agentOpenMode}
        guiSupported={(provider) => nativeCapabilities.environment === 'tauri' && dm.supportsGui(newAgentTarget?.deviceId, provider)}
        onCreate={handleCreateAgent}
        onCancel={() => { if (!createPending) setNewAgentSpace(null); }}
      />

      <CloseAgentDialog
        open={closeConfirmAgent !== null}
        agent={closeConfirmAgent}
        loading={!!closePending}
        onConfirm={() => submitCloseAgent(closeConfirmAgent)}
        onCancel={() => { if (!closePending) setCloseConfirmAgent(null); }}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        onUpdateSettings={(k, v) => setSettings((prev) => ({ ...prev, [k]: v }))}
        onSaveFailed={reportSaveFailure}
        onClose={() => setSettingsOpen(false)}
      />

      {/* 拖拽 GPU 预览浮层与吸附高亮（全屏视口级） */}
      <div ref={overlayRef} className="dropzone-overlay" aria-hidden="true" />
      <div ref={ghostRef} className="tab-drag-ghost" aria-hidden="true" />

      <Toast message={toast?.text} stamp={toast} onDone={() => setToastMsg(null)} />
    </div>
  );
}

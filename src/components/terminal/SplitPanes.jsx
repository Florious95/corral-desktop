import React, { memo, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import './terminal.css';
import { XIcon } from '../../lib/icons.jsx';
import {
  projectLayout,
  updateNodeRatio,
  migrateLegacyPanes,
  getLeaves,
  computeSplitRatioFromCoord,
  computeSplitRatioFromDelta,
  projectResidentRects,
  SPLIT_GAP_PX,
  MIN_PANE_W,
  MIN_PANE_H,
} from '../../lib/workspaceLayout.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';

export { SPLIT_GAP_PX, MIN_PANE_W, MIN_PANE_H };

/** `mounted` without the uids nobody references any more, new ones last; the same array if nothing changed. */
function mergeResidents(mounted, candidates) {
  const kept = mounted.filter((uid) => candidates.has(uid));
  const added = [...candidates].filter((uid) => !mounted.includes(uid));
  return added.length === 0 && kept.length === mounted.length ? mounted : [...kept, ...added];
}

/**
 * One resident pane's box. Renders again only when its own agent, rectangle, visibility, focus or
 * `renderPane` changes; `actions` is a ref, so its handlers always act on the current stage.
 */
const PaneHost = memo(function PaneHost({
  uid, agent, x, y, w, h, isVisible, isActive, anchorBottom, closable, renderPane, onDirectory, actions,
}) {
  const shown = useMemo(() => agent || {
    key: uid,
    ref: uid.includes('::') ? uid.split('::')[1] : uid,
    title: uid,
  }, [agent, uid]);

  return (
    <div
      data-pane-uid={uid}
      className={`pane-host${isVisible ? '' : ' is-hidden'}${isActive ? ' is-active' : ''}`}
      style={{
        position: 'absolute',
        left: `${x}px`,
        top: `${y}px`,
        width: `${w}px`,
        height: anchorBottom ? undefined : `${h}px`,
        bottom: anchorBottom ? 0 : undefined,
        visibility: isVisible ? 'visible' : 'hidden',
        pointerEvents: isVisible ? 'auto' : 'none',
      }}
      inert={!isVisible}
      aria-hidden={!isVisible ? 'true' : undefined}
      onMouseDown={(e) => {
        if (e.target?.closest?.('.pane-close-btn, [data-no-focus="true"]')) {
          return;
        }
        const { previewUid, onFocusPane } = actions.current;
        if (uid !== previewUid && onFocusPane) {
          onFocusPane(uid);
        }
      }}
      onContextMenu={(e) => actions.current.onPaneMenu?.(e, uid)}
    >
      {renderPane ? renderPane(shown, { containerWidth: w, containerHeight: h, isVisible, onDirectory }) : null}
      {closable && (
        <button
          type="button"
          className="pane-close-btn"
          title="关闭此分屏"
          aria-label="关闭此分屏"
          onClick={(e) => {
            e.stopPropagation();
            actions.current.onClosePane?.(uid);
          }}
        >
          <XIcon size={12} strokeWidth={2.2} />
        </button>
      )}
    </div>
  );
});

/**
 * 同父平铺常驻分屏舞台（TerminalStage / SplitPanes，UI-SPEC §6.1，2026-09-15 裁定）
 *
 * 核心杀手锏：
 * 所有的 TerminalPane 作为同一 DOM 父容器下的直接子组件，通过 absolute 定位投影；
 * 无论怎么分屏切分、前后台切换，React Key 与组件层级永远不变，彻底杜绝 Unmount、零 xterm 重建、零闪屏！
 *
 * @param {Object} props
 * @param {Object|null} [props.root]                  二叉分屏树 root
 * @param {Array<{uid: string, pinned: boolean}>} [props.tabs] 全局 Tab 列表
 * @param {string|null} [props.activeUid]             当前焦点会话 uid
 * @param {string|null} [props.activeTabId]           当前选中的工作台 Tab id
 * @param {string|null} [props.previewUid]            虚空预览槽会话 uid
 * @param {Map<string, Object>} [props.agentByKey]    会话数据映射表
 * @param {(agent: Object, dims?: { containerWidth: number, containerHeight: number, isVisible: boolean }) => JSX.Element} props.renderPane 渲染终端内容
 * @param {(uid: string, payload: string) => void} [props.onDirectory] 终端报告的当前目录（OSC 7 原文），随 dims 转交
 * @param {(uid: string) => void} [props.onFocusPane] 聚焦窗格
 * @param {(e: React.MouseEvent, uid: string) => void} [props.onPaneMenu] 右键菜单
 * @param {(uid: string) => void} [props.onClosePane] 关闭此分屏
 * @param {({ tabId: string, path: string, ratio: number }) => void} [props.onSplitResize] 比例调整回调
 * @param {Array} [props.panes]                       旧接口兼容备用
 */
export default function SplitPanes({
  root = null,
  tabs = [],
  activeUid = null,
  activeTabId = null,
  previewUid = null,
  agentByKey = new Map(),
  renderPane,
  onDirectory,
  onFocusPane,
  onPaneMenu,
  onClosePane,
  onSplitResize,
  panes = [],
  stageRef: externalStageRef,
}) {
  const localStageRef = useRef(null);
  const stageRef = externalStageRef || localStageRef;
  const [rect, setRect] = useState(() => ({ x: 0, y: 0, w: 0, h: 0, measured: false }));

  // 局部 60fps 拖拽暂态树与手柄交互状态 (Issue #272)
  const [localPreviewRoot, setLocalPreviewRoot] = useState(null);
  const [activeResizerPath, setActiveResizerPath] = useState(null);
  const resizerDragRef = useRef(null);
  // Divider lifecycle for the panes' geometry send path (D1): 'preview' while held
  // (no wire traffic), then one 'settled' or 'cancel' signal after the committed layout renders.
  const [divider, setDivider] = useState({ phase: null, seq: 0 });
  const signalDivider = useCallback((phase) => setDivider((d) => ({ phase, seq: d.seq + 1 })), []);

  // 终止并清理当前拖拽手柄状态（供取消、失焦、Resize、Escape 或跨 Tab 切出时安全复位）
  const cancelDrag = useCallback(() => {
    const drag = resizerDragRef.current;
    if (!drag) return;
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    try {
      drag.targetElement?.releasePointerCapture(drag.pointerId);
    } catch {}
    resizerDragRef.current = null;
    setActiveResizerPath(null);
    setLocalPreviewRoot(null);
    signalDivider('cancel');
  }, [signalDivider]);

  useLayoutEffect(() => {
    if (divider.phase) {
      stageRef.current?.dispatchEvent(new CustomEvent('terminal:divider', { detail: { phase: divider.phase } }));
    }
  }, [divider]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const updateRect = () => {
      const w = el.clientWidth || el.offsetWidth || 0;
      const h = el.clientHeight || el.offsetHeight || 0;
      setRect((prev) => {
        if (prev.measured && prev.w === w && prev.h === h) return prev;
        if (resizerDragRef.current) {
          cancelDrag();
        }
        return { x: 0, y: 0, w, h, measured: true };
      });
    };

    updateRect();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateRect);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateRect);
    return () => window.removeEventListener('resize', updateRect);
  }, [cancelDrag]);

  // 兼容旧接口：若未传 root，则通过 legacy panes 数组迁移构建
  const effectiveRoot = useMemo(() => {
    if (root) return root;
    if (panes && panes.length > 0) {
      return migrateLegacyPanes(panes.map((p) => p.key), activeUid).root;
    }
    return null;
  }, [root, panes, activeUid]);

  // 在实际 DOM 尚未测量（如 Node/无头测试环境中 clientWidth 为 0）时，提供合理的投影基准尺寸
  const effectiveRect = useMemo(() => {
    return (rect.w > 0 && rect.h > 0) ? rect : { x: 0, y: 0, w: 1000, h: 600 };
  }, [rect]);

  // 纯几何投影计算可见叶子的坐标与分割手柄（统一 6px 间隙，Issue #271 / #272）
  const isDraggingStale = Boolean(
    resizerDragRef.current && (
      (resizerDragRef.current.startTabId && activeTabId && resizerDragRef.current.startTabId !== activeTabId) ||
      (resizerDragRef.current.startRoot && effectiveRoot && resizerDragRef.current.startRoot !== effectiveRoot) ||
      (resizerDragRef.current.startPreviewUid !== previewUid)
    )
  );
  const currentTree = (localPreviewRoot && !isDraggingStale) ? localPreviewRoot : effectiveRoot;
  const { panes: layout, resizers } = useMemo(
    () => projectLayout(currentTree, effectiveRect, SPLIT_GAP_PX),
    [currentTree, effectiveRect]
  );
  const visibleUids = useMemo(() => Object.keys(layout), [layout]);

  // Project inactive tabs against the same stage size so their hidden hosts
  // retain their eventual split geometry before they are revealed. Otherwise
  // a resident pane temporarily inherits the active tab's full-size fallback
  // and emits a needless resize when its split tab becomes active.
  // Visible rect wins; otherwise the first owning Tab in presentation order (W4).
  // From the committed tree: a divider preview moves only visible panes, which `layout` places.
  const residentRects = useMemo(
    () => projectResidentRects(tabs, effectiveRoot, effectiveRect),
    [tabs, effectiveRoot, effectiveRect]
  );

  // A committed split tree is final. Viewport changes retain their observer
  // debounce, but a completed drop need not wait for another quiet period.
  const previousRoot = useRef(effectiveRoot);
  useLayoutEffect(() => {
    const committed = previousRoot.current !== effectiveRoot;
    previousRoot.current = effectiveRoot;
    if (committed && ['macos', 'windows'].includes(nativeCapabilities.platform)) {
      stageRef.current?.dispatchEvent(new Event('terminal:layout-settled'));
    }
  }, [effectiveRoot, rect]);

  // 常驻宿主集合：工作区声明过的窗格保持挂载，关闭时才真正清理卸载。
  // This makes an inactive split tab ready before its first reveal.
  const residentCandidates = useMemo(() => {
    const candidates = new Set(
      tabs && tabs.length > 0
        ? tabs.flatMap((tab) => {
            if (tab?.root) return getLeaves(tab.root);
            if (tab?.activeUid) return [tab.activeUid];
            return [];
          })
        : (panes && panes.length > 0 ? panes.map((pane) => pane.key) : visibleUids)
    );
    if (previewUid) candidates.add(previewUid);
    return candidates;
  }, [tabs, panes, previewUid, visibleUids]);
  const [mountedUids, setMountedUids] = useState([]);
  const lastRects = useRef(new Map());
  // Decided while rendering, so a new pane is in the first commit that shows its layout. The stage
  // is measured first: a pane mounted on the fallback size would subscribe with a wrong grid.
  const residentUids = rect.measured ? mergeResidents(mountedUids, residentCandidates) : mountedUids;
  if (residentUids !== mountedUids) setMountedUids(residentUids);

  // 记录每个可见窗格的最新非零矩形（供移入后台时保持尺寸，避免坍缩为 0 或 display:none）
  for (const uid of visibleUids) {
    if (layout[uid]) {
      lastRects.current.set(uid, layout[uid]);
    }
  }

  // 外部 root / Tab / preview 发生突变时，即刻清理活动拖拽手势与本地预览（消除过期残留）
  useEffect(() => {
    const drag = resizerDragRef.current;
    if (!drag) return;
    const currentActiveId = activeTabId || tabs.find((t) => t.root === effectiveRoot)?.id;
    if (
      (drag.startTabId && currentActiveId && drag.startTabId !== currentActiveId) ||
      (drag.startRoot && effectiveRoot && drag.startRoot !== effectiveRoot) ||
      (drag.startPreviewUid !== previewUid)
    ) {
      cancelDrag();
    }
  }, [effectiveRoot, activeTabId, previewUid, tabs, cancelDrag]);

  // 全局按键 / 窗口失焦 / 窗口 Resize 即时取消手势与复原
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && resizerDragRef.current) {
        e.preventDefault();
        e.stopPropagation();
        cancelDrag();
      }
    };
    const handleBlur = () => {
      if (resizerDragRef.current) {
        cancelDrag();
      }
    };
    const handleWindowResize = () => {
      if (resizerDragRef.current) {
        cancelDrag();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('resize', handleWindowResize);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('resize', handleWindowResize);
    };
  }, [cancelDrag]);

  // 手柄拖拽交互处理（轴向真实对齐、消除吸中、零强制重排、递归叶窗格保护，Issue #271 / #272 R4 终审）
  const handleResizerPointerDown = useCallback((e, resizer) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}

    const isX = resizer.axis === 'x';
    const startX = e.clientX;
    const startY = e.clientY;
    const startCoord = isX ? startX : startY;
    const startFirstPx = isX
      ? (resizer.rect.x - resizer.parentRect.x)
      : (resizer.rect.y - resizer.parentRect.y);

    const stageEl = stageRef.current;
    const stageRect = stageEl
      ? stageEl.getBoundingClientRect()
      : { left: 0, top: 0, width: effectiveRect.w, height: effectiveRect.h };

    const startTabId = activeTabId || tabs.find((t) => t.root === effectiveRoot)?.id || 'tab-1';

    resizerDragRef.current = {
      pointerId: e.pointerId,
      isX,
      startX,
      startY,
      startCoord,
      startFirstPx,
      stageLeft: stageRect.left,
      stageTop: stageRect.top,
      startTabId,
      startRoot: effectiveRoot,
      startPreviewUid: previewUid,
      resizer,
      startRatio: resizer.ratio,
      currentRatio: resizer.ratio,
      currentFirstPx: startFirstPx,
      baseRoot: effectiveRoot,
      targetElement: e.currentTarget,
      rafId: null,
    };
    setActiveResizerPath(resizer.path);
    signalDivider('preview');
  }, [effectiveRoot, activeTabId, previewUid, tabs, signalDivider]);

  const handleResizerPointerMove = useCallback((e) => {
    const drag = resizerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();

    // 跨 Tab 身份栅栏与外部 root 漂移校验
    const currentActiveId = activeTabId || tabs.find((t) => t.root === effectiveRoot)?.id;
    if (drag.startTabId && currentActiveId && drag.startTabId !== currentActiveId) {
      cancelDrag();
      return;
    }
    if (drag.startRoot && effectiveRoot && drag.startRoot !== effectiveRoot) {
      cancelDrag();
      return;
    }

    const currentCoord = drag.isX ? e.clientX : e.clientY;
    const { ratio, firstPx, changed } = computeSplitRatioFromDelta(
      drag.resizer,
      currentCoord,
      drag.startCoord,
      drag.startFirstPx,
      drag.startRatio,
      SPLIT_GAP_PX
    );

    // 轴向整数像素尺寸相对于当前预览未变化时，无视觉变更，绝不调度 rAF；
    // 若移回按下时的初始坐标（firstPx === startFirstPx），即时将预览恢复更新回起点状态（Issue #272 R5 闭环）
    if (firstPx === drag.currentFirstPx) return;
    drag.currentRatio = ratio;
    drag.currentFirstPx = firstPx;

    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    drag.rafId = requestAnimationFrame(() => {
      if (!resizerDragRef.current) return;
      const parts = drag.resizer.path.startsWith('root.')
        ? drag.resizer.path.slice(5).split('.')
        : drag.resizer.path === 'root'
        ? []
        : drag.resizer.path.split('.');
      const updated = (firstPx === drag.startFirstPx)
        ? drag.baseRoot
        : updateNodeRatio(drag.baseRoot, parts, ratio);
      setLocalPreviewRoot(updated);
    });
  }, [activeTabId, tabs, effectiveRoot, cancelDrag]);

  const handleResizerPointerUp = useCallback((e) => {
    const drag = resizerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}

    if (drag.rafId) cancelAnimationFrame(drag.rafId);

    const { resizer, startRatio, startTabId, startRoot } = drag;

    // 1. 跨 Tab 身份栅栏与根树漂移校验
    const currentActiveId = activeTabId || tabs.find((t) => t.root === effectiveRoot)?.id;
    if (startTabId && currentActiveId && startTabId !== currentActiveId) {
      cancelDrag();
      return;
    }
    if (startRoot && effectiveRoot && startRoot !== effectiveRoot) {
      cancelDrag();
      return;
    }

    // 2. pointerup 松手终态坐标参与最后一次整数尺寸计算
    const isX = drag.isX;
    const clientCoord = isX ? e.clientX : e.clientY;
    const { ratio: finalRatio, changed } = (typeof clientCoord === 'number' && !Number.isNaN(clientCoord))
      ? computeSplitRatioFromDelta(
          drag.resizer,
          clientCoord,
          drag.startCoord,
          drag.startFirstPx,
          drag.startRatio,
          SPLIT_GAP_PX
        )
      : { ratio: drag.currentRatio, changed: drag.currentRatio !== startRatio };

    resizerDragRef.current = null;
    setActiveResizerPath(null);
    setLocalPreviewRoot(null);

    // 3. 只有整数像素尺寸产生真实变化（changed === true 且 finalRatio !== startRatio）才提交持久化
    let committed = false;
    if (changed && finalRatio !== startRatio && onSplitResize) {
      onSplitResize({
        tabId: startTabId,
        path: resizer.path,
        ratio: finalRatio,
        startRoot,
      });
      committed = true;
    }
    signalDivider(committed ? 'settled' : 'cancel');
  }, [effectiveRoot, onSplitResize, activeTabId, tabs, cancelDrag, signalDivider]);

  // Keyboard separator: 1 logical px per arrow along its own axis, clamped; one commit per press.
  const handleResizerKeyDown = useCallback((e, resizer) => {
    const step = resizer.axis === 'x'
      ? { ArrowLeft: -1, ArrowRight: 1 }[e.key]
      : { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step || resizerDragRef.current || !onSplitResize) return;
    e.preventDefault();
    e.stopPropagation();
    const firstPx = resizer.axis === 'x'
      ? resizer.rect.x - resizer.parentRect.x
      : resizer.rect.y - resizer.parentRect.y;
    const { ratio, changed } = computeSplitRatioFromDelta(resizer, step, 0, firstPx, resizer.ratio, SPLIT_GAP_PX);
    if (!changed) return;
    onSplitResize({
      tabId: activeTabId || tabs.find((t) => t.root === effectiveRoot)?.id || 'tab-1',
      path: resizer.path,
      ratio,
      startRoot: effectiveRoot,
    });
    signalDivider('settled');
  }, [onSplitResize, activeTabId, tabs, effectiveRoot, signalDivider]);

  const handleResizerPointerCancel = useCallback((e) => {
    cancelDrag();
  }, [cancelDrag]);

  const isEmpty = visibleUids.length === 0;
  const actions = useRef(null);
  actions.current = { previewUid, onFocusPane, onPaneMenu, onClosePane };

  return (
    <div
      className="splitpanes terminal-stage"
      ref={stageRef}
      data-stage="terminal-stage"
      data-platform={nativeCapabilities.platform}
      data-multi-pane={visibleUids.length > 1 ? 'true' : undefined}
    >
      {isEmpty && (
        <div className="splitpanes-empty">
          <div>
            <div>从左侧选择一个 Agent</div>
            <span className="splitpanes-empty-sub">点击打开、或右键在右侧分屏展示</span>
          </div>
        </div>
      )}

      {residentUids.map((uid) => {
        const isVisible = layout[uid] !== undefined;
        const currentRect = isVisible
          ? layout[uid]
          : (residentRects.get(uid) || lastRects.current.get(uid) || {
            x: 0, y: 0, w: effectiveRect.w, h: effectiveRect.h,
          });
        // CSS follows the viewport before ResizeObserver/React commits its new
        // projection. Keep the outer bottom edge anchored during that interval.
        const anchorBottom = isVisible && nativeCapabilities.platform === 'macos'
          && currentRect.y + currentRect.h === effectiveRect.h;
        return (
          <PaneHost
            key={uid}
            uid={uid}
            agent={agentByKey?.get?.(uid) || panes?.find((p) => p.key === uid) || null}
            x={currentRect.x}
            y={currentRect.y}
            w={currentRect.w}
            h={currentRect.h}
            isVisible={isVisible}
            isActive={uid === activeUid}
            anchorBottom={anchorBottom}
            closable={isVisible && visibleUids.length > 1 && Boolean(onClosePane)}
            renderPane={renderPane}
            onDirectory={onDirectory}
            actions={actions}
          />
        );
      })}

      {visibleUids.length > 1 && resizers.map((r) => (
        <div
          key={r.path}
          className={`split-resizer${(activeResizerPath === r.path && !isDraggingStale) ? ' is-dragging' : ''}`}
          data-axis={r.axis}
          data-resizer-path={r.path}
          role="separator"
          aria-orientation={r.axis === 'x' ? 'vertical' : 'horizontal'}
          aria-valuenow={r.axis === 'x' ? r.rect.x - r.parentRect.x : r.rect.y - r.parentRect.y}
          aria-valuemin={r.minFirst}
          aria-valuemax={(r.axis === 'x' ? r.parentRect.w : r.parentRect.h) - SPLIT_GAP_PX - r.minSecond}
          aria-label={`调节分屏比例 (${r.axis === 'x' ? '左右' : '上下'})`}
          tabIndex={0}
          onKeyDown={(e) => handleResizerKeyDown(e, r)}
          style={{
            position: 'absolute',
            left: `${r.rect.x}px`,
            top: `${r.rect.y}px`,
            width: `${r.rect.w}px`,
            height: `${r.rect.h}px`,
          }}
          onPointerDown={(e) => handleResizerPointerDown(e, r)}
          onPointerMove={handleResizerPointerMove}
          onPointerUp={handleResizerPointerUp}
          onPointerCancel={handleResizerPointerCancel}
          onLostPointerCapture={handleResizerPointerCancel}
        >
          <span className="split-resizer-handle" aria-hidden="true" />
        </div>
      ))}
    </div>
  );
}

export { SplitPanes as TerminalStage };

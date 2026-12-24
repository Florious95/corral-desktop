/**
 * 工作区与分屏布局核心引擎（UI-SPEC §4.1.1 & §6.1，2026-09-15 裁定）
 *
 * 采用全局单 Tab 会话池 + 一棵二叉分屏树 + 同父平铺常驻舞台。
 * 纯函数计算几何坐标，增删节点时兄弟节点自动吸收提升。
 */

import { windowsToWsl } from './wslPath.js';

export const STORAGE_KEY = 'corral.workspace.v1';
export const MULTI_WORKSPACE_STORAGE_KEY = 'corral.workspace.v2';
export const SPLIT_GAP_PX = 6;
export const MIN_PANE_W = 120;
export const MIN_PANE_H = 60;
const MAX_READ_BYTES = 256 * 1024; // 256 KiB
const MAX_NODES = 512;
const MAX_DEPTH = 128;

/**
 * 创建初始空白工作区状态
 * @returns {WorkspaceState}
 */
export function createInitialWorkspace({ tabs = [], activeUid = null, root = null } = {}) {
  return {
    version: 1,
    tabs: Array.isArray(tabs) ? tabs.map((t) => ({ uid: t.uid, pinned: !!t.pinned })) : [],
    activeUid: typeof activeUid === 'string' ? activeUid : null,
    root: root || null,
  };
}

/**
 * 判断标签页是否为空白标签页
 * 空白标签页：尚未绑定会话、没有 root 终端树的占位工作台
 * @param {Object|null} tab
 * @returns {boolean}
 */
export function isBlankTab(tab) {
  if (!tab) return false;
  if (tab.isBlank === true) return true;
  if (tab.isBlank === false) return false;
  return !tab.root && (!tab.activeUid || String(tab.activeUid).startsWith('tab-'));
}

/**
 * 遍历获取树中的所有叶子 uid（按先序/中序遍历）
 * @param {Object|null} node
 * @returns {string[]}
 */
export function getLeaves(node) {
  if (!node) return [];
  if (node.kind === 'leaf') return node.uid ? [node.uid] : [];
  if (node.kind === 'split') {
    return [...getLeaves(node.first), ...getLeaves(node.second)];
  }
  return [];
}

/**
 * 检查某 uid 是否是树中的可见叶子
 * @param {Object|null} node
 * @param {string} uid
 * @returns {boolean}
 */
export function findLeaf(node, uid) {
  if (!node || !uid) return false;
  if (node.kind === 'leaf') return node.uid === uid;
  if (node.kind === 'split') {
    return findLeaf(node.first, uid) || findLeaf(node.second, uid);
  }
  return false;
}

/**
 * 从二叉树中删除指定叶子节点。
 * 兄弟节点自动吸收提升占满原矩形，保留兄弟内部 ratio，递归自然消除空祖先。
 *
 * @param {Object|null} node
 * @param {string} uid
 * @returns {Object|null}
 */
export function removeNode(node, uid) {
  if (!node) return null;
  if (node.kind === 'leaf') return node.uid === uid ? null : node;
  if (node.kind === 'split') {
    const first = removeNode(node.first, uid);
    const second = removeNode(node.second, uid);
    if (!first) return second;
    if (!second) return first;
    return first === node.first && second === node.second
      ? node
      : { ...node, first, second };
  }
  return node;
}

/**
 * 替换指定叶子节点
 * @param {Object|null} node
 * @param {string} targetUid
 * @param {string} newUid
 * @returns {Object|null}
 */
export function replaceLeaf(node, targetUid, newUid) {
  if (!node) return null;
  if (node.kind === 'leaf') {
    return node.uid === targetUid ? { kind: 'leaf', uid: newUid } : node;
  }
  if (node.kind === 'split') {
    const first = replaceLeaf(node.first, targetUid, newUid);
    const second = replaceLeaf(node.second, targetUid, newUid);
    return first === node.first && second === node.second
      ? node
      : { ...node, first, second };
  }
  return node;
}

/**
 * 切分指定叶子节点为分裂节点
 *
 * @param {Object|null} node
 * @param {string} targetUid
 * @param {string} newUid
 * @param {Object} [options]
 * @param {'x'|'y'} [options.axis='x'] 'x'=左右切分, 'y'=上下切分
 * @param {number} [options.ratio=0.5]
 * @param {boolean} [options.insertAfter=true] true: newUid 在后（右/下）；false: newUid 在前（左/上）
 * @returns {Object}
 */
export function splitLeaf(node, targetUid, newUid, { axis = 'x', ratio = 0.5, insertAfter = true } = {}) {
  if (!node) return { kind: 'leaf', uid: newUid };
  if (node.kind === 'leaf') {
    if (node.uid === targetUid) {
      const first = insertAfter ? { kind: 'leaf', uid: targetUid } : { kind: 'leaf', uid: newUid };
      const second = insertAfter ? { kind: 'leaf', uid: newUid } : { kind: 'leaf', uid: targetUid };
      return { kind: 'split', axis, ratio, first, second };
    }
    return node;
  }
  if (node.kind === 'split') {
    const first = splitLeaf(node.first, targetUid, newUid, { axis, ratio, insertAfter });
    const second = splitLeaf(node.second, targetUid, newUid, { axis, ratio, insertAfter });
    return first === node.first && second === node.second
      ? node
      : { ...node, first, second };
  }
  return node;
}

/**
 * 获取顶层竖列（水平排列的所有列）
 * 若节点为 split 且 axis === 'x'，展开为列列表；非 x 轴切分的子树作为复合列
 */
export function getTopLevelColumns(node) {
  if (!node) return [];
  if (node.kind === 'leaf') return [node];
  if (node.kind === 'split' && node.axis === 'x') {
    return [...getTopLevelColumns(node.first), ...getTopLevelColumns(node.second)];
  }
  return [node];
}

/**
 * 递归构建 1:1:1... 均等比例的竖列分屏二叉树
 * @param {Array<Object>} columns
 * @returns {Object|null}
 */
export function buildEqualRatioColumnsTree(columns) {
  if (!columns || columns.length === 0) return null;
  if (columns.length === 1) return columns[0];
  const ratio = 1 / columns.length;
  return {
    kind: 'split',
    axis: 'x',
    ratio,
    first: columns[0],
    second: buildEqualRatioColumnsTree(columns.slice(1)),
  };
}

/**
 * 拖放原子重排候选树（Drop 算子）
 * 校验 source != target → 移除 source → 按 target 再定位目标 → 插入新 split
 *
 * 竖列均分引擎升级（2026-09-16 用户最新指示）：
 * 当在顶层横向分列（edge 为 'left' 或 'right'）追加新竖列时，
 * 自动对所有并排竖列执行均分平衡（1:1:1 绝对等宽），彻底消灭 211 或 112 畸形比例！
 *
 * @param {Object|null} root
 * @param {string} sourceUid
 * @param {string} targetUid
 * @param {'left'|'right'|'top'|'bottom'} [edge='right']
 * @returns {Object|null}
 */
export function dropNode(root, sourceUid, targetUid, edge = 'right') {
  if (!root || !sourceUid || !targetUid || sourceUid === targetUid) return root;
  const clean = removeNode(root, sourceUid);
  if (!clean || !findLeaf(clean, targetUid)) return root;

  // 1. 横向分列（left / right）：执行均等分列平衡
  if (edge === 'left' || edge === 'right') {
    const columns = getTopLevelColumns(clean);
    const targetColIdx = columns.findIndex((col) => findLeaf(col, targetUid));

    if (targetColIdx !== -1) {
      const targetCol = columns[targetColIdx];
      // 目标列若为单叶子，直接作为独立竖列并排均分插入
      if (targetCol.kind === 'leaf') {
        const newLeaf = { kind: 'leaf', uid: sourceUid };
        const insertIdx = edge === 'right' ? targetColIdx + 1 : targetColIdx;
        const nextCols = [...columns];
        nextCols.splice(insertIdx, 0, newLeaf);
        return buildEqualRatioColumnsTree(nextCols);
      }
    }
  }

  // 2. 纵向分屏（top / bottom）或局部复合窗格内部切分：按原 splitLeaf 切分
  const axis = (edge === 'left' || edge === 'right') ? 'x' : 'y';
  const insertAfter = (edge === 'right' || edge === 'bottom');
  return splitLeaf(clean, targetUid, sourceUid, { axis, ratio: 0.5, insertAfter });
}

function validRatio(ratio) {
  return (Number.isFinite(ratio) && ratio > 0 && ratio < 1) ? ratio : 0.5;
}

/** ⌊room × ratio⌋; the epsilon keeps a ratio such as 1/3 that lands a hair under a whole pixel on that pixel. */
function share(room, ratio) {
  return Math.floor(room * validRatio(ratio) + 1e-6);
}

/**
 * 子树在某轴上的结构最小外框（与原生 SplitLayout.minimumExtent 一致）：
 * 叶 120×60；同轴 split = 两子下限 + gap；异轴取较大者。与子 ratio 无关——
 * 偏好比例在可行空间内由 projectLayout 夹限，不反推放大下限。
 *
 * @param {Object|null} node
 * @param {'x'|'y'} axis
 * @param {number} [gap=SPLIT_GAP_PX]
 * @returns {number}
 */
export function getSubtreeMinSize(node, axis, gap = SPLIT_GAP_PX) {
  if (!node) return 0;
  if (node.kind !== 'split') return axis === 'x' ? MIN_PANE_W : MIN_PANE_H;
  const minFirst = getSubtreeMinSize(node.first, axis, gap);
  const minSecond = getSubtreeMinSize(node.second, axis, gap);
  return node.axis === axis ? minFirst + gap + minSecond : Math.max(minFirst, minSecond);
}

/** 子树在某轴上自身占用的 gap 总宽：该轴每个 split 一条，取切分最多的那一行/列（原生 SplitLayout.gutters）。 */
function getSubtreeGutters(node, axis, gap) {
  if (!node || node.kind !== 'split') return 0;
  const inFirst = getSubtreeGutters(node.first, axis, gap);
  const inSecond = getSubtreeGutters(node.second, axis, gap);
  return node.axis === axis ? inFirst + gap + inSecond : Math.max(inFirst, inSecond);
}

/**
 * 纯数学几何投影：将二叉分屏树投影为屏幕绝对像素矩形 Map 及分屏拖动手柄列表
 *
 * 切分规则（与原生 SplitLayout.project 一致）：
 * usable = size - gap;
 * room = usable - 两子树在该轴上自身的 gap（ratio 只分配窗格本身的空间，1:1:…:1 链在任意宽度下等宽 ±1px）；
 * first = ⌊room × ratio⌋ + 第一子树的 gap，second = usable - first；
 * 两子树结构下限都放得下时，把 first 夹在 [minFirst, usable - minSecond]，舍入永不让叶低于 120×60；
 * 第二块起点 = x + first + gap；间隙手柄 = { x: x + first, w: gap } 或 { y: y + first, h: gap }；
 * 余数全部归第二块，零裂缝、零重叠。
 *
 * @param {Object|null} node
 * @param {{ x: number, y: number, w: number, h: number }} rect
 * @param {number} [gap=SPLIT_GAP_PX]
 * @returns {{
 *   panes: Record<string, { x: number, y: number, w: number, h: number }>,
 *   resizers: Array<{
 *     path: string,
 *     axis: 'x' | 'y',
 *     ratio: number,
 *     rect: { x: number, y: number, w: number, h: number },
 *     parentRect: { x: number, y: number, w: number, h: number },
 *     minFirst: number,
 *     minSecond: number,
 *     firstGutters: number,
 *     secondGutters: number,
 *   }>
 * }}
 */
export function projectLayout(node, rect, gap = SPLIT_GAP_PX) {
  const panes = {};
  const resizers = [];
  if (!node || !rect || rect.w <= 0 || rect.h <= 0) return { panes, resizers };

  function recurse(n, r, path = 'root') {
    if (!n || r.w <= 0 || r.h <= 0) return;
    if (n.kind === 'leaf') {
      panes[n.uid] = { x: r.x, y: r.y, w: r.w, h: r.h };
      return;
    }
    if (n.kind === 'split') {
      const isX = n.axis === 'x';
      const size = isX ? r.w : r.h;
      const usable = Math.max(0, size - gap);
      const ratio = validRatio(n.ratio);

      const minFirst = getSubtreeMinSize(n.first, n.axis, gap);
      const minSecond = getSubtreeMinSize(n.second, n.axis, gap);
      const firstGutters = getSubtreeGutters(n.first, n.axis, gap);
      const secondGutters = getSubtreeGutters(n.second, n.axis, gap);

      let firstSize = Math.min(share(Math.max(0, usable - firstGutters - secondGutters), ratio) + firstGutters, usable);
      if (usable >= minFirst + minSecond) {
        firstSize = Math.min(Math.max(firstSize, minFirst), usable - minSecond);
      }
      const secondSize = usable - firstSize;

      let firstRect;
      let resizerRect;
      let secondRect;

      if (isX) {
        firstRect = { x: r.x, y: r.y, w: firstSize, h: r.h };
        resizerRect = { x: r.x + firstSize, y: r.y, w: gap, h: r.h };
        secondRect = { x: r.x + firstSize + gap, y: r.y, w: secondSize, h: r.h };
      } else {
        firstRect = { x: r.x, y: r.y, w: r.w, h: firstSize };
        resizerRect = { x: r.x, y: r.y + firstSize, w: r.w, h: gap };
        secondRect = { x: r.x, y: r.y + firstSize + gap, w: r.w, h: secondSize };
      }

      resizers.push({
        path,
        axis: n.axis,
        ratio,
        rect: resizerRect,
        parentRect: { x: r.x, y: r.y, w: r.w, h: r.h },
        minFirst,
        minSecond,
        firstGutters,
        secondGutters,
      });

      recurse(n.first, firstRect, `${path}.first`);
      recurse(n.second, secondRect, `${path}.second`);
    }
  }

  recurse(node, rect);
  return { panes, resizers };
}

export function project(node, rect, gap = 1) {
  return projectLayout(node, rect, gap).panes;
}

/**
 * 基于轴向起始像素与相对位移计算新的 split 比例（Issue #272 & R4 终审）
 *
 * 核心保障（严格遵循 architecture.md:31）：
 * 1. 消除鼠标抓取点吸中问题：使用 firstPx = startFirstPx + (currentCoord - startCoord)；
 * 2. 轴向垂直移动时（如 X 轴分割仅在 Y 轴移动），delta = 0，严格保持 startFirstPx 与 startRatio，零浮点漂移；
 * 3. 基于最终整数像素尺寸变化决定是否变更/提交，消除硬编码阈值；
 * 4. 比例由 ratioForFirstExtent 按 projectLayout 的同一 room（扣除两子树自身 gap）反算，
 *    极限边界定向取整，避免 4 位小数舍入导致 119px，且再次投影正好落在释放点。
 *
 * @param {Object} resizer - projectLayout 输出的 resizer 对象
 * @param {number} currentCoord - 当前指针轴向坐标（e.clientX 或 e.clientY）
 * @param {number} startCoord - 按下时指针轴向坐标（startX 或 startY）
 * @param {number} startFirstPx - 按下时第一块的整数像素尺寸
 * @param {number} startRatio - 按下时的初始比例
 * @param {number} [gap=SPLIT_GAP_PX]
 * @returns {{ ratio: number, firstPx: number, changed: boolean }}
 */
export function computeSplitRatioFromDelta(resizer, currentCoord, startCoord, startFirstPx, startRatio, gap = SPLIT_GAP_PX) {
  if (!resizer || !resizer.parentRect) {
    return { ratio: startRatio ?? 0.5, firstPx: startFirstPx ?? 0, changed: false };
  }

  const isX = resizer.axis === 'x';
  const parentSize = isX ? resizer.parentRect.w : resizer.parentRect.h;
  const usable = Math.max(0, parentSize - gap);
  if (usable <= 0) {
    return { ratio: startRatio ?? 0.5, firstPx: 0, changed: false };
  }

  const minFirst = resizer.minFirst || (isX ? MIN_PANE_W : MIN_PANE_H);
  const minSecond = resizer.minSecond || (isX ? MIN_PANE_W : MIN_PANE_H);

  // 舞台极窄、不足以满足全部叶子最小尺寸约束时（无可行调节空间），严格保留原始 ratio，绝不能强制按下限截断提交（Issue #272 R5 闭环）
  if (usable < minFirst + minSecond) {
    return {
      ratio: startRatio ?? 0.5,
      firstPx: startFirstPx ?? (usable > 0 ? Math.floor(usable * (startRatio ?? 0.5)) : 0),
      changed: false,
    };
  }

  const pointerDelta = currentCoord - startCoord;
  const targetFirst = Math.round(startFirstPx + pointerDelta);
  const maxFirst = usable - minSecond;
  const clampedFirst = Math.max(minFirst, Math.min(maxFirst, targetFirst));

  // 关键：若最终整数像素尺寸与起始尺寸完全一致，严格保持初始比例，零变更！
  if (clampedFirst === startFirstPx) {
    return { ratio: startRatio, firstPx: startFirstPx, changed: false };
  }

  const finalRatio = ratioForFirstExtent(resizer, clampedFirst, usable, minFirst, maxFirst);
  if (finalRatio === null) {
    return { ratio: startRatio, firstPx: startFirstPx, changed: false };
  }
  return {
    ratio: finalRatio,
    firstPx: clampedFirst,
    changed: finalRatio !== startRatio,
  };
}

/**
 * projectLayout 的逆变换（原生 SplitLayout.ratio(dragging:)）：ratio 只分配去掉两子树自身 gap 后的空间，
 * 四位小数、0.01…0.99；极限处定向取整保证叶不低于下限，区间内部取整到使 projectLayout 正好落在 first。
 * 两子树 gap 已占满可用空间时返回 null（无可调空间）。
 */
function ratioForFirstExtent(resizer, first, usable, minFirst, maxFirst) {
  const firstGutters = resizer.firstGutters || 0;
  const room = usable - firstGutters - (resizer.secondGutters || 0);
  if (room <= 0) return null;
  const target = first - firstGutters;
  let ratio;
  if (first <= minFirst) {
    ratio = Math.ceil((target / room) * 10000) / 10000;
  } else if (first >= maxFirst) {
    ratio = Math.floor((target / room) * 10000) / 10000;
  } else {
    ratio = Math.round(((target + 0.5) / room) * 10000) / 10000;
    const projected = share(room, ratio);
    if (projected < target) ratio = Math.ceil((target / room) * 10000) / 10000;
    else if (projected > target) ratio = Math.floor((target / room) * 10000) / 10000;
  }
  return Math.max(0.01, Math.min(0.99, ratio));
}

/**
 * 根据拖拽指针坐标与手柄几何纯数值计算新的 split 比例（Issue #272 精修）
 *
 * 核心保障：
 * 1. 全程纯数值相对偏移计算，绝对不触发 DOM 强制重排（Zero Layout Thrashing）；
 * 2. 避免 4 位小数四舍五入下切导致像素比最小门限小 1px（如 119.99px -> 119px，严格保证 >= 120px / 60px）；
 * 3. 供 pointermove 与 pointerup（松手终态坐标参与最后计算）公用。
 *
 * @param {Object} resizer - projectLayout 输出的 resizer 对象
 * @param {number} clientCoord - e.clientX (x轴) 或 e.clientY (y轴)
 * @param {number} stageCoord - 舞台容器的 stageLeft 或 stageTop
 * @param {number} [gap=SPLIT_GAP_PX]
 * @returns {number}
 */
export function computeSplitRatioFromCoord(resizer, clientCoord, stageCoord, gap = SPLIT_GAP_PX) {
  if (!resizer || !resizer.parentRect) return 0.5;
  const isX = resizer.axis === 'x';
  const parentSize = isX ? resizer.parentRect.w : resizer.parentRect.h;
  const usable = Math.max(0, parentSize - gap);
  if (usable <= 0) return 0.5;

  const parentOffset = isX ? resizer.parentRect.x : resizer.parentRect.y;
  const pos = clientCoord - stageCoord - parentOffset;
  const targetFirst = pos - Math.floor(gap / 2);

  const minFirst = resizer.minFirst || (isX ? MIN_PANE_W : MIN_PANE_H);
  const minSecond = resizer.minSecond || (isX ? MIN_PANE_W : MIN_PANE_H);

  if (usable < minFirst + minSecond) {
    const sumMin = minFirst + minSecond;
    return sumMin > 0 ? Math.round((minFirst / sumMin) * 10000) / 10000 : 0.5;
  }

  const maxFirst = usable - minSecond;
  const clampedFirst = Math.max(minFirst, Math.min(maxFirst, targetFirst));
  return ratioForFirstExtent(resizer, clampedFirst, usable, minFirst, maxFirst) ?? validRatio(resizer.ratio);
}

/* ——— 状态转换 Actions ——— */

/**
 * 打开会话（侧栏点击或激活）
 * 1. 若未在 tabs 中，追加到非固定区末尾（或 pinned 区末尾）
 * 2. 若已是可见叶子，仅聚焦
 * 3. 若树为空，创建根叶子并聚焦
 * 4. 若未在树中显示，替换当前 activeUid 所在叶子（若 activeUid 不在树中，替换第一个叶子）
 */
export function openSession(state, uid, { pin = false } = {}) {
  if (!uid || !state) return state;

  // v2 多工作台模式下：绝对不许直接往 tabs 追加扁平对象，统一走 smartOpenSession 安全流转
  if (state.version === 2 || state.activeTabId) {
    return smartOpenSession(state, uid);
  }

  let newTabs = state.tabs || [];
  const existingTab = newTabs.find((t) => (t.id || t.uid) === uid || t.activeUid === uid);
  if (!existingTab) {
    if (pin) {
      const pinnedIdx = newTabs.filter((t) => t.pinned).length;
      newTabs = [
        ...newTabs.slice(0, pinnedIdx),
        { uid, pinned: true },
        ...newTabs.slice(pinnedIdx),
      ];
    } else {
      newTabs = [...newTabs, { uid, pinned: false }];
    }
  }

  // 检查是否已经在树中
  if (findLeaf(state.root, uid)) {
    return {
      ...state,
      tabs: newTabs,
      activeUid: uid,
    };
  }

  // 树为空
  if (!state.root) {
    return {
      ...state,
      tabs: newTabs,
      activeUid: uid,
      root: { kind: 'leaf', uid },
    };
  }

  // 替换当前焦点叶子
  const targetUid = state.activeUid && findLeaf(state.root, state.activeUid)
    ? state.activeUid
    : getLeaves(state.root)[0];

  const newRoot = targetUid
    ? replaceLeaf(state.root, targetUid, uid)
    : { kind: 'leaf', uid };

  return {
    ...state,
    tabs: newTabs,
    activeUid: uid,
    root: newRoot,
  };
}

/**
 * 聚焦当前激活工作台内部的某个分屏窗格（绝不增删或修改任何 Tab 结构，彻底杜绝幽灵 Tab 与重复 Tab）
 */
export function focusWorkspacePane(state, uid) {
  if (!uid || !state) return state;

  // 多工作台模式 (v2 / activeTabId)
  if (state.tabs && (state.version === 2 || state.activeTabId)) {
    const tabs = state.tabs || [];
    const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];
    if (!currentTab) return state;

    // 真实成员守卫：被点击的 uid 必须真正属于当前激活工作台
    // 1. 若当前处于预览模式且被点击的是预览窗格 (uid === state.previewUid)，绝对不污染持久 Tab
    if (state.previewUid && state.previewUid === uid) {
      return state;
    }

    // 2. 检查 uid 是否为当前工作台的合法成员
    const isMember = currentTab.root
      ? !!findLeaf(currentTab.root, uid)
      : (currentTab.activeUid === uid || (!currentTab.isBlank && (currentTab.id || currentTab.uid) === uid));

    if (!isMember) {
      return state;
    }

    // 若已经就是当前聚焦的会话，严格 0 操作直接返回原引用
    if (currentTab.activeUid === uid && state.activeUid === uid) {
      return state;
    }

    // 更新当前工作台的 activeUid，保持其 root 和 pinned 属性绝对不变，严禁对 tabs 产生增删！
    const updatedTab = { ...currentTab, activeUid: uid };
    const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
    return syncActiveTabFields({
      ...state,
      tabs: updatedTabs,
    });
  }

  // 单工作台模式 (v1)
  if (state.root && findLeaf(state.root, uid)) {
    return { ...state, activeUid: uid };
  }
  return openSession(state, uid);
}

/**
 * 聚焦已存在的会话 / 标签页
 */
export function focusTab(state, uid) {
  if (!uid || !state) return state;
  if (state.version === 2 || state.activeTabId) {
    return focusWorkspacePane(state, uid);
  }
  return openSession(state, uid);
}

/**
 * 分裂展示会话（二分分屏）
 */
export function splitSession(state, targetUid, newUid, { axis = 'x', ratio = 0.5, insertAfter = true } = {}) {
  if (!newUid) return state;

  let newTabs = state.tabs || [];
  if (!newTabs.some((t) => t.uid === newUid)) {
    newTabs = [...newTabs, { uid: newUid, pinned: false }];
  }

  // 保证同一会话在树中唯一：如果 newUid 已在树中，先移除
  let cleanRoot = removeNode(state.root, newUid);

  let newRoot;
  if (!cleanRoot) {
    newRoot = { kind: 'leaf', uid: newUid };
  } else {
    const splitTarget = targetUid && findLeaf(cleanRoot, targetUid)
      ? targetUid
      : (state.activeUid && findLeaf(cleanRoot, state.activeUid) ? state.activeUid : getLeaves(cleanRoot)[0]);

    newRoot = splitLeaf(cleanRoot, splitTarget, newUid, { axis, ratio, insertAfter });
  }

  return {
    ...state,
    tabs: newTabs,
    activeUid: newUid,
    root: newRoot,
  };
}

/**
 * 关闭标签页（关闭并移除 Tab 及树中的该叶子）
 */
export function closeTab(state, uid) {
  if (!uid) return state;

  const oldTabs = state.tabs || [];
  const tabIdx = oldTabs.findIndex((t) => t.uid === uid);
  const newTabs = oldTabs.filter((t) => t.uid !== uid);

  const newRoot = removeNode(state.root, uid);
  const remainingLeaves = getLeaves(newRoot);

  let newActiveUid = state.activeUid;
  if (state.activeUid === uid || !remainingLeaves.includes(state.activeUid)) {
    if (remainingLeaves.length > 0) {
      newActiveUid = remainingLeaves[0];
    } else if (newTabs.length > 0) {
      // 树空了但还有其他 Tab：激活临近 Tab 并作为单叶子重建舞台
      const fallbackIdx = Math.min(tabIdx >= 0 ? tabIdx : 0, newTabs.length - 1);
      newActiveUid = newTabs[fallbackIdx].uid;
      return {
        ...state,
        tabs: newTabs,
        activeUid: newActiveUid,
        root: { kind: 'leaf', uid: newActiveUid },
      };
    } else {
      newActiveUid = null;
    }
  }

  return {
    ...state,
    tabs: newTabs,
    activeUid: newActiveUid,
    root: newRoot,
  };
}

/**
 * 仅关闭当前分屏（保留在 Tab 列表中）
 */
export function closePane(state, uid) {
  if (state && state.version === 2) {
    return closeWorkspacePane(state, uid);
  }
  if (!uid || !findLeaf(state.root, uid)) return state;

  const newRoot = removeNode(state.root, uid);
  const remainingLeaves = getLeaves(newRoot);

  let newActiveUid = state.activeUid;
  if (state.activeUid === uid) {
    newActiveUid = remainingLeaves[0] || null;
  }

  return {
    ...state,
    activeUid: newActiveUid,
    root: newRoot,
  };
}

/**
 * 检查节点是否为纯横向列排布二叉树
 */
export function isPureColumnsTree(node) {
  if (!node) return false;
  if (node.kind === 'leaf') return true;
  if (node.kind === 'split') {
    if (node.axis !== 'x') return false;
    return isPureColumnsTree(node.first) && isPureColumnsTree(node.second);
  }
  return false;
}

/**
 * 在当前激活工作台内部关闭指定分屏窗格（同步持久化到 tabs[activeTab].root）
 */
export function closeWorkspacePane(state, uid) {
  if (!uid || !state) return state;
  // A shown preview is the only visible pane: closing it returns to the durable tree.
  if (state.previewUid) {
    return uid === state.previewUid ? syncActiveTabFields({ ...state, previewUid: null }) : state;
  }

  const tabs = state.tabs || [];
  const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];
  if (!currentTab || !findLeaf(currentTab.root, uid)) return state;
  // The pane-close gesture never empties a Tab; closing the Tab does that.
  if (getLeaves(currentTab.root).length <= 1) return state;

  // 1. 从当前 Tab 的 root 树中移除该 leaf
  const newRoot = removeNode(currentTab.root, uid);
  const remainingLeaves = getLeaves(newRoot);

  // 2. 更新当前 Tab 的焦点
  let newActiveUid = currentTab.activeUid;
  if (currentTab.activeUid === uid || !remainingLeaves.includes(currentTab.activeUid)) {
    newActiveUid = remainingLeaves[0] || null;
  }

  // 3. 若剩余窗格依然为全横向并排竖列，自动执行 1:1:1 均等平衡
  let finalRoot = newRoot;
  if (newRoot && isPureColumnsTree(newRoot) && remainingLeaves.length >= 2) {
    finalRoot = buildEqualRatioColumnsTree(remainingLeaves.map((k) => ({ kind: 'leaf', uid: k })));
  }

  const isNowBlank = !finalRoot && !newActiveUid;
  const updatedTab = {
    ...currentTab,
    root: finalRoot,
    activeUid: newActiveUid,
    isBlank: isNowBlank,
  };

  const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));

  return syncActiveTabFields({
    ...state,
    tabs: updatedTabs,
  });
}

/**
 * 从所有工作台移除已由服务端关闭的会话；不发送任何协议帧。
 * 与本地关闭分屏不同：兄弟子树原样提升，保留其内部 ratio，不做均分。
 */
export function removeSessionFromWorkspace(state, uid) {
  if (!uid || !state) return state;
  let changed = state.previewUid === uid;
  const tabs = (state.tabs || []).map((tab) => {
    const hasRoot = !!(tab.root && findLeaf(tab.root, uid));
    const hasFlat = !tab.root && tab.activeUid === uid;
    if (!hasRoot && !hasFlat) return tab;
    changed = true;
    const root = hasRoot ? removeNode(tab.root, uid) : null;
    const leaves = getLeaves(root);
    const activeUid = tab.activeUid === uid || !leaves.includes(tab.activeUid)
      ? (leaves[0] || null) : tab.activeUid;
    return {
      ...tab,
      root,
      activeUid,
      isBlank: !root && !activeUid,
      // A Tab emptied by a confirmed close is a deliberate, explicit blank.
      isImplicitBlank: false,
    };
  });
  if (!changed) return state;
  const next = {
    ...state,
    previewUid: state.previewUid === uid ? null : state.previewUid,
    tabs,
  };
  if (Array.isArray(state.sessionBindings)) {
    next.sessionBindings = state.sessionBindings.filter((b) => b?.uid !== uid);
  }
  return syncActiveTabFields(next);
}

/**
 * 钉选/取消钉选 Tab
 * 保持 pinned 是 tabs 数组的连续前缀
 */
export function pinTab(state, uid, pinned = true) {
  const tabs = state.tabs || [];
  const tab = tabs.find((t) => t.uid === uid);
  if (!tab || tab.pinned === pinned) return state;

  const pinnedTabs = tabs.filter((t) => t.pinned && t.uid !== uid);
  const unpinnedTabs = tabs.filter((t) => !t.pinned && t.uid !== uid);

  let newTabs;
  if (pinned) {
    newTabs = [...pinnedTabs, { uid, pinned: true }, ...unpinnedTabs];
  } else {
    newTabs = [...pinnedTabs, { uid, pinned: false }, ...unpinnedTabs];
  }

  return {
    ...state,
    tabs: newTabs,
  };
}

/**
 * 关闭其他未钉选的 Tab
 */
export function closeOtherTabs(state, keepUid) {
  const tabs = state.tabs || [];
  const keepTab = tabs.find((t) => t.uid === keepUid);
  if (!keepTab) return state;

  // 保留所有 pinned tab 以及当前 keepUid
  const newTabs = tabs.filter((t) => t.pinned || t.uid === keepUid);
  const removedUids = tabs.filter((t) => !t.pinned && t.uid !== keepUid).map((t) => t.uid);

  let newRoot = state.root;
  for (const uid of removedUids) {
    newRoot = removeNode(newRoot, uid);
  }

  if (!newRoot) {
    newRoot = { kind: 'leaf', uid: keepUid };
  }

  return {
    ...state,
    tabs: newTabs,
    activeUid: keepUid,
    root: newRoot,
  };
}

/**
 * 关闭右侧未钉选的 Tab
 */
export function closeRightTabs(state, uid) {
  const tabs = state.tabs || [];
  const idx = tabs.findIndex((t) => t.uid === uid);
  if (idx === -1 || idx >= tabs.length - 1) return state;

  // 仅关闭该 Tab 右侧的未钉选 Tab
  const toRemove = [];
  const newTabs = [];

  for (let i = 0; i < tabs.length; i++) {
    const t = tabs[i];
    if (i > idx && !t.pinned) {
      toRemove.push(t.uid);
    } else {
      newTabs.push(t);
    }
  }

  let newRoot = state.root;
  for (const rUid of toRemove) {
    newRoot = removeNode(newRoot, rUid);
  }

  const leaves = getLeaves(newRoot);
  let newActive = state.activeUid;
  if (!leaves.includes(newActive)) {
    newActive = leaves[0] || uid;
  }

  if (!newRoot) {
    newRoot = { kind: 'leaf', uid: newActive };
  }

  return {
    ...state,
    tabs: newTabs,
    activeUid: newActive,
    root: newRoot,
  };
}

/**
 * 拖拽重排 Tab 顺序
 */
export function reorderTabs(state, fromIndex, toIndex) {
  if (state.version === 2) {
    return reorderWorkspaceTabs(state, fromIndex, toIndex);
  }
  const tabs = [...(state.tabs || [])];
  if (fromIndex < 0 || fromIndex >= tabs.length || toIndex < 0 || toIndex >= tabs.length || fromIndex === toIndex) {
    return state;
  }

  const [moved] = tabs.splice(fromIndex, 1);
  tabs.splice(toIndex, 0, moved);

  // 保证 pinned 连续前缀性质
  const pinnedTabs = tabs.filter((t) => t.pinned);
  const unpinnedTabs = tabs.filter((t) => !t.pinned);

  return {
    ...state,
    tabs: [...pinnedTabs, ...unpinnedTabs],
  };
}

/* ——— 校验、持久化与向后迁移 ——— */

/**
 * 验证树结构合法性（防递归爆栈、未知版本或非法节点）
 */
function validateNode(node, depth = 0, nodeCount = { count: 0 }) {
  if (!node || typeof node !== 'object') return false;
  nodeCount.count += 1;
  if (nodeCount.count > MAX_NODES || depth > MAX_DEPTH) return false;

  if (node.kind === 'leaf') {
    return typeof node.uid === 'string' && node.uid.length > 0;
  }
  if (node.kind === 'split') {
    if (node.axis !== 'x' && node.axis !== 'y') return false;
    if (!Number.isFinite(node.ratio) || node.ratio <= 0 || node.ratio >= 1) return false;
    return validateNode(node.first, depth + 1, nodeCount) && validateNode(node.second, depth + 1, nodeCount);
  }
  return false;
}

/**
 * 验证 WorkspaceState 对象
 * @returns {boolean}
 */
export function validateWorkspaceState(raw) {
  if (!raw || typeof raw !== 'object') return false;

  // v2 多工作台模式校验
  if (raw.version === 2) {
    if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) return false;
    const tabIds = new Set();
    for (const t of raw.tabs) {
      const id = t.id || t.uid;
      if (typeof id !== 'string' || !id || tabIds.has(id)) return false;
      tabIds.add(id);
      if (t.root !== null && t.root !== undefined) {
        const nodeCount = { count: 0 };
        if (!validateNode(t.root, 0, nodeCount)) return false;
      }
    }
    if (raw.activeTabId && !tabIds.has(raw.activeTabId)) return false;
    return true;
  }

  // v1 单工作区模式校验
  if (raw.version !== 1) return false;
  if (!Array.isArray(raw.tabs)) return false;

  const uids = new Set();
  for (const t of raw.tabs) {
    if (!t || typeof t.uid !== 'string' || !t.uid) return false;
    if (uids.has(t.uid)) return false; // uid 必须唯一
    uids.add(t.uid);
  }

  if (raw.root !== null) {
    const nodeCount = { count: 0 };
    if (!validateNode(raw.root, 0, nodeCount)) return false;
    const leaves = getLeaves(raw.root);
    // 检查叶子 uid 唯一且均在 tabs 中
    const leafSet = new Set();
    for (const l of leaves) {
      if (leafSet.has(l) || !uids.has(l)) return false;
      leafSet.add(l);
    }
  }

  if (raw.activeUid !== null) {
    if (typeof raw.activeUid !== 'string') return false;
    if (raw.root && !findLeaf(raw.root, raw.activeUid)) return false;
  }

  return true;
}

/**
 * 递归白名单节点清洗（S1 继承加固：彻底剔除节点上的非法非白名单属性）
 */
export function sanitizeNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind === 'leaf') {
    return {
      kind: 'leaf',
      uid: String(node.uid),
    };
  }
  if (node.kind === 'split') {
    const first = sanitizeNode(node.first);
    const second = sanitizeNode(node.second);
    if (!first || !second) return null;
    return {
      kind: 'split',
      axis: node.axis === 'y' ? 'y' : 'x',
      ratio: Number(node.ratio) || 0.5,
      first,
      second,
    };
  }
  return null;
}

/**
 * 白名单序列化（不保存大对象、终端快照或 token，递归白名单清洗）
 */
export function serializeWorkspace(state) {
  if (!state || typeof state !== 'object') return null;

  if (state.version === 2) {
    const whitelist = {
      version: 2,
      activeTabId: String(state.activeTabId || (state.tabs && state.tabs[0]?.id) || 'tab-1'),
      tabs: (state.tabs || []).map((t, idx) => ({
        id: String(t.id || t.uid || `tab-${idx + 1}`),
        uid: String(t.uid || t.id || `tab-${idx + 1}`),
        name: String(t.name || ''),
        isCustomTitle: !!t.isCustomTitle,
        pinned: !!t.pinned,
        isBlank: isBlankTab(t),
        isImplicitBlank: isBlankTab(t) && t.isImplicitBlank === true,
        activeUid: t.activeUid ? String(t.activeUid) : null,
        root: sanitizeNode(t.root),
      })),
    };
    // One binding per durably owned UID; a preview-only binding is not saved.
    const bindings = [...bindingMap(state.sessionBindings, durableUids(state)).values()];
    if (bindings.length > 0) whitelist.sessionBindings = bindings;
    if (state.previewUid) whitelist.previewUid = String(state.previewUid);
    return JSON.stringify(whitelist);
  }

  const whitelist = {
    version: 1,
    tabs: (state.tabs || []).map((t) => ({ uid: String(t.uid), pinned: !!t.pinned })),
    activeUid: state.activeUid ? String(state.activeUid) : null,
    root: sanitizeNode(state.root),
  };
  return JSON.stringify(whitelist);
}

/**
 * 反序列化并校验
 */
export function deserializeWorkspace(jsonStr) {
  if (!jsonStr || typeof jsonStr !== 'string') return null;
  if (jsonStr.length > MAX_READ_BYTES) return null;
  try {
    const parsed = JSON.parse(jsonStr);
    if (!validateWorkspaceState(parsed)) return null;
    if (parsed.version === 2) {
      let state = createMultiWorkspace({
        tabs: parsed.tabs,
        activeTabId: parsed.activeTabId,
      });
      // Optional preview: dropped, never the layout, unless a non-empty key no Tab owns over a non-blank Tab.
      const { previewUid } = parsed;
      if (typeof previewUid === 'string' && previewUid && !durableUids(state).has(previewUid)
        && !isBlankTab(state.tabs.find((t) => t.id === state.activeTabId))) {
        state = syncActiveTabFields({ ...state, previewUid });
      }
      // Optional bindings: malformed, orphan or conflicting entries are dropped, never the layout.
      const bindings = [...bindingMap(parsed.sessionBindings, durableUids(state)).values()];
      return bindings.length > 0 ? { ...state, sessionBindings: bindings } : state;
    }
    return {
      ...parsed,
      root: sanitizeNode(parsed.root),
    };
  } catch {
    return null;
  }
}

/**
 * 把 pane key 列表构建为左到右等宽 x 树
 * 首叶 ratio = 1/n，余 n-1 递归，使得所有列绝对等宽
 */
export function migrateLegacyPanes(paneKeys, activeKey) {
  const keys = Array.isArray(paneKeys) ? paneKeys.filter((k) => typeof k === 'string' && k) : [];
  if (keys.length === 0) {
    return createInitialWorkspace();
  }

  const tabs = keys.map((uid) => ({ uid, pinned: false }));

  function buildEqualXTree(list) {
    if (list.length === 0) return null;
    if (list.length === 1) return { kind: 'leaf', uid: list[0] };
    const ratio = 1 / list.length;
    return {
      kind: 'split',
      axis: 'x',
      ratio,
      first: { kind: 'leaf', uid: list[0] },
      second: buildEqualXTree(list.slice(1)),
    };
  }

  const root = buildEqualXTree(keys);
  const activeUid = keys.includes(activeKey) ? activeKey : keys[0];

  return {
    version: 1,
    tabs,
    activeUid,
    root,
  };
}

/**
 * 从 Storage 恢复工作区（优先读 am.workspace.v2，无新键时平滑迁移旧键）
 */
export function loadWorkspaceFromStorage(storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  if (!storage) return createMultiWorkspace();

  try {
    const rawV2 = storage.getItem(MULTI_WORKSPACE_STORAGE_KEY);
    if (rawV2) {
      const state = deserializeWorkspace(rawV2);
      if (state) return state;
    }
  } catch {
    // 降级
  }

  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (raw) {
      const state = deserializeWorkspace(raw);
      if (state) {
        if (state.version === 1) {
          return createMultiWorkspace({
            tabs: [{ id: 'tab-1', uid: 'tab-1', name: '', root: state.root, activeUid: state.activeUid, pinned: false }],
            activeTabId: 'tab-1',
          });
        }
        return state;
      }
    }
  } catch {
    // 忽略异常，降级到默认
  }

  return createMultiWorkspace();
}


/** 与现存内容相同就不写；读不出现存值时照常写。上次没写成的键因此会在下次保存时再试。 */
function writeIfChanged(storage, key, value) {
  try {
    if (storage.getItem(key) === value) return;
  } catch {
    // 照常写
  }
  storage.setItem(key, value);
}

/**
 * 持久化到 Storage
 */
export function saveWorkspaceToStorage(state, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  if (!storage || !state) return;
  try {
    const serialized = serializeWorkspace(state);
    if (serialized) {
      if (state.version === 2) {
        writeIfChanged(storage, MULTI_WORKSPACE_STORAGE_KEY, serialized);
      }
      writeIfChanged(storage, STORAGE_KEY, serialized);
    }
  } catch {
    // 隐私模式或配额满时静默忽略
  }
}

/* ——— 多工作台标签页核心引擎（UI-SPEC §4.1.3，2026-09-16 用户最新最高指示） ——— */

/**
 * 辅助同步当前选中的 Tab 专属的 root 与 activeUid
 */
function syncActiveTabFields(input) {
  const state = pruneBindings(input);
  const tabs = state.tabs || [];
  const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];

  // 若处于虚空接纳槽（previewUid 存在），右侧即时映射该预览会话，上方的 tabs 稳如泰山
  if (state.previewUid) {
    return {
      ...state,
      activeTabId: currentTab ? (currentTab.id || currentTab.uid) : null,
      activeUid: state.previewUid,
      root: { kind: 'leaf', uid: state.previewUid },
    };
  }

  return {
    ...state,
    previewUid: null,
    activeTabId: currentTab ? (currentTab.id || currentTab.uid) : null,
    activeUid: currentTab ? currentTab.activeUid : null,
    root: currentTab ? currentTab.root : null,
  };
}

/**
 * 创建多工作台初始状态
 */
export function createMultiWorkspace({ tabs = null, activeTabId = null } = {}) {
  const initialTab = {
    id: 'tab-1',
    uid: 'tab-1',
    name: '',
    root: null,
    activeUid: null,
    pinned: false,
    isBlank: true,
    isImplicitBlank: true,
  };

  const tabList = Array.isArray(tabs) && tabs.length > 0
    ? tabs
        .filter((t) => t && (t.id || t.uid))
        .map((t, idx) => {
          const tabId = String(t.id || t.uid || `tab-${idx + 1}`);
          const effectiveUid = t.activeUid || (t.uid && !t.uid.startsWith('tab-') ? t.uid : null);
          const sanitizedRoot = t.root ? sanitizeNode(t.root) : (effectiveUid ? { kind: 'leaf', uid: effectiveUid } : null);
          const activeUid = effectiveUid || (sanitizedRoot ? getLeaves(sanitizedRoot)[0] : null);
          const hasSession = !!(sanitizedRoot || activeUid);
          const isBlank = t.isBlank !== undefined ? !!t.isBlank : !hasSession;
          return {
            id: tabId,
            uid: tabId,
            name: String(t.name || ''),
            isCustomTitle: !!t.isCustomTitle,
            root: sanitizedRoot,
            activeUid: activeUid ? String(activeUid) : null,
            pinned: !!t.pinned,
            isBlank,
            // Only a recorded implicit provenance survives; a legacy blank is explicit.
            isImplicitBlank: isBlank && t.isImplicitBlank === true,
          };
        })
    : [initialTab];

  const currentTabId = activeTabId && tabList.some((t) => (t.id || t.uid) === activeTabId)
    ? activeTabId
    : (tabList[0].id || tabList[0].uid);

  return syncActiveTabFields({
    version: 2,
    previewUid: null,
    activeTabId: currentTabId,
    tabs: tabList,
  });
}

/**
 * 点击【+】新建空白工作台标签页
 */
export function createWorkspaceTab(state, { id = null, name = '', root = null, activeUid = null, pinned = false, isBlank = undefined } = {}) {
  const tabId = id || `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const hasSession = !!(root || (activeUid && !String(activeUid).startsWith('tab-')));
  const computedIsBlank = isBlank !== undefined ? !!isBlank : !hasSession;
  const newTab = {
    id: tabId,
    uid: tabId,
    name: name || '',
    isCustomTitle: false,
    root: root ? sanitizeNode(root) : null,
    activeUid: activeUid ? String(activeUid) : null,
    pinned: !!pinned,
    isBlank: computedIsBlank,
    isImplicitBlank: false,
  };

  const newTabs = [...(state.tabs || []), newTab];
  return syncActiveTabFields({
    ...state,
    previewUid: null,
    activeTabId: newTab.id,
    tabs: newTabs,
  });
}

/**
 * 切换选中的工作台标签页
 */
export function switchWorkspaceTab(state, tabId) {
  if (!tabId) return state;
  const target = (state.tabs || []).find((t) => (t.id || t.uid) === tabId);
  if (!target) return state;
  // Already shown, with no preview over it: the same object, so nothing re-renders or is saved.
  if (!state.previewUid && state.activeTabId === (target.id || target.uid)
    && state.root === target.root && state.activeUid === target.activeUid) return state;
  return syncActiveTabFields({
    ...state,
    previewUid: null,
    activeTabId: target.id || target.uid,
  });
}

/**
 * 关闭指定工作台标签页
 */
export function closeWorkspaceTab(state, tabId) {
  if (!tabId) return state;
  const oldTabs = state.tabs || [];
  const tabIdx = oldTabs.findIndex((t) => (t.id || t.uid) === tabId);
  if (tabIdx === -1) return state;

  const newTabs = oldTabs.filter((t) => (t.id || t.uid) !== tabId);
  // 若全部关闭，自动重置为一个初始空白工作台
  if (newTabs.length === 0) {
    return createMultiWorkspace();
  }

  let nextActiveId = state.activeTabId;
  if (state.activeTabId === tabId) {
    const fallbackIdx = Math.min(tabIdx, newTabs.length - 1);
    nextActiveId = newTabs[fallbackIdx].id || newTabs[fallbackIdx].uid;
  }

  return syncActiveTabFields({
    ...state,
    previewUid: null,
    activeTabId: nextActiveId,
    tabs: newTabs,
  });
}

/**
 * 在当前激活的工作台内部打开会话（替换当前聚焦窗格，绝对不新增 Tab）
 */
export function openSessionInActiveTab(state, sessionUid) {
  if (!sessionUid) return state;

  const tabs = state.tabs || [];
  const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];
  if (!currentTab) return state;

  // 1. 若已经在当前工作台的树中：仅聚焦
  if (findLeaf(currentTab.root, sessionUid)) {
    const updatedTab = { ...currentTab, activeUid: sessionUid, isBlank: false };
    const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
    return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
  }

  // 2. 若当前工作台为空：创建根叶子
  if (!currentTab.root) {
    const updatedTab = { ...currentTab, root: { kind: 'leaf', uid: sessionUid }, activeUid: sessionUid, isBlank: false, isImplicitBlank: false };
    const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
    return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
  }

  // 3. 替换当前焦点窗格（或第一个窗格）
  const targetLeaf = currentTab.activeUid && findLeaf(currentTab.root, currentTab.activeUid)
    ? currentTab.activeUid
    : getLeaves(currentTab.root)[0];

  const newRoot = targetLeaf
    ? replaceLeaf(currentTab.root, targetLeaf, sessionUid)
    : { kind: 'leaf', uid: sessionUid };

  const updatedTab = { ...currentTab, root: newRoot, activeUid: sessionUid, isBlank: false };
  const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
  return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
}

/**
 * Open a clicked live Agent (W1).
 *
 * 1. Already in the active Tab → focus it there; else owned → the first owning
 *    Tab in visual order, focus its exact leaf.
 * 2. A blank active Tab is filled durably by either gesture.
 * 3. Single click previews over the active Tab without touching its tree, title, order or pin.
 * 4. Double click creates one regular, unpinned Tab right after the pinned prefix.
 * Every durable outcome clears the superseded preview.
 *
 * @param {Object} state 多工作台状态
 * @param {string} sessionUid
 * @param {{gesture?:'single'|'double', tabId?:string}} [opts] tabId: id of the Tab a double click creates
 * @returns {Object}
 */
export function smartOpenSession(state, sessionUid, { gesture = 'single', tabId = null } = {}) {
  if (!sessionUid || !state) return state;

  const tabs = state.tabs || [];
  const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];
  const owner = currentTab && ownsSession(currentTab, sessionUid)
    ? currentTab
    : tabs.find((t) => ownsSession(t, sessionUid));
  if (owner) {
    const switched = switchWorkspaceTab({ ...state, previewUid: null }, owner.id || owner.uid);
    return focusWorkspacePane(switched, sessionUid);
  }

  if (currentTab && isBlankTab(currentTab)) {
    const updatedTab = {
      ...currentTab,
      root: { kind: 'leaf', uid: sessionUid },
      activeUid: sessionUid,
      isBlank: false,
      isImplicitBlank: false,
    };
    const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
    return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
  }

  if (gesture !== 'double') {
    return syncActiveTabFields({ ...state, previewUid: sessionUid });
  }

  const ids = new Set(tabs.map((t) => t.id || t.uid));
  let id = tabId;
  for (let n = tabs.length + 1; !id || ids.has(id); n += 1) id = `tab-${n}`;
  const newTab = {
    id,
    uid: id,
    name: '',
    isCustomTitle: false,
    root: { kind: 'leaf', uid: sessionUid },
    activeUid: sessionUid,
    pinned: false,
    isBlank: false,
    isImplicitBlank: false,
  };
  const at = tabs.filter((t) => t.pinned).length;
  return syncActiveTabFields({
    ...state,
    previewUid: null,
    activeTabId: id,
    tabs: [...tabs.slice(0, at), newTab, ...tabs.slice(at)],
  });
}

/**
 * 「添加到当前标签页」(W3): fill a blank active Tab, else split right of its
 * durable focused leaf (first leaf when that is invalid). The source Tab and
 * any other owner stay unchanged. Already present or non-fitting → unchanged.
 *
 * @param {Object} state
 * @param {string} uid
 * @param {(root:Object)=>boolean} accepting judges the candidate against the current stage
 * @returns {Object}
 */
export function addSessionToActiveTab(state, uid, accepting) {
  if (!uid || !state) return state;
  const tabs = state.tabs || [];
  const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];
  if (!currentTab || ownsSession(currentTab, uid)) return state;
  const base = treeOf(currentTab);
  let root = { kind: 'leaf', uid };
  if (base) {
    const anchor = currentTab.activeUid && findLeaf(base, currentTab.activeUid) ? currentTab.activeUid : getLeaves(base)[0];
    root = dropNode(base, uid, anchor, 'right');
  }
  if (!root || root === base || !findLeaf(root, uid)) return state;
  if (typeof accepting === 'function' && !accepting(root)) return state;
  const updatedTab = { ...currentTab, root, activeUid: uid, isBlank: false, isImplicitBlank: false };
  const updatedTabs = tabs.map((t) => (t === currentTab ? updatedTab : t));
  return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
}

/**
 * Resident pane rectangles (W4): a visible UID uses its visible rect; any other
 * owned UID prewarms at its rect in the first owning Tab in presentation order.
 *
 * @param {Object[]} tabs
 * @param {Object|null} visibleRoot
 * @param {{x:number,y:number,w:number,h:number}} rect
 * @returns {Map<string,{x:number,y:number,w:number,h:number}>}
 */
export function projectResidentRects(tabs, visibleRoot, rect) {
  const rects = new Map();
  for (const tab of tabs || []) {
    const panes = projectLayout(treeOf(tab), rect, SPLIT_GAP_PX).panes;
    for (const [uid, r] of Object.entries(panes)) if (!rects.has(uid)) rects.set(uid, r);
  }
  for (const [uid, r] of Object.entries(projectLayout(visibleRoot, rect, SPLIT_GAP_PX).panes)) rects.set(uid, r);
  return rects;
}

/** Every leaf of `root` keeps the shipped 120×60 minimum inside `rect`. */
export function layoutFits(root, rect, gap = SPLIT_GAP_PX) {
  if (!root || !rect) return false;
  const panes = projectLayout(root, rect, gap).panes;
  return getLeaves(root).every((uid) => panes[uid] && panes[uid].w >= MIN_PANE_W && panes[uid].h >= MIN_PANE_H);
}

/**
 * Reconcile one host's complete trusted catalog with the layout (B1–B3), then
 * name the session W2 may auto-open. Pure: the caller dispatches
 * `smartOpenSession(state, autoOpenUid, { gesture: 'single' })` at most once.
 *
 * @param {Object} state
 * @param {string} deviceId
 * @param {{uid:string,deviceId:string,ref:string,cwd:string,name:string}[]} sessions catalog in wire order
 * @param {{selectedDeviceIds:Set<string>, liveUids:Set<string>, pendingCloseUids:Set<string>}} sets
 * @returns {{state:Object, autoOpenUid:string|null}}
 */
export function reconcileWorkspaceListing(state, deviceId, sessions, { selectedDeviceIds, liveUids, pendingCloseUids } = {}) {
  const unchanged = { state, autoOpenUid: null };
  if (!state || !deviceId || !selectedDeviceIds?.has(deviceId) || !Array.isArray(sessions)) return unchanged;
  const prefix = `${deviceId}::`;
  const listed = new Map(); // uid → { cwd, name }, wire order
  for (const s of sessions) {
    const uid = typeof s?.uid === 'string' ? s.uid : (typeof s?.ref === 'string' ? prefix + s.ref : '');
    if (!uid.startsWith(prefix) || uid.length === prefix.length || listed.has(uid)) continue;
    if (s.deviceId !== undefined && s.deviceId !== deviceId) continue;
    listed.set(uid, { cwd: windowsToWsl(s.cwd), name: typeof s.name === 'string' ? s.name : '' });
  }
  if (listed.size === 0) return unchanged;
  const pending = pendingCloseUids || new Set();
  const tuple = (b) => (b.cwd && b.name ? JSON.stringify([b.cwd, b.name]) : null);
  const group = (map, key, uid) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(uid); };

  // B1: exact matches learn or invalidate their binding.
  const owned = ownedSessions(state);
  const bindings = bindingMap(state.sessionBindings, null);
  for (const uid of owned) {
    const seen = listed.get(uid);
    if (!seen) continue;
    if (tuple(seen)) bindings.set(uid, { uid, deviceId, cwd: seen.cwd, name: seen.name });
    else bindings.delete(uid);
  }

  // B2: one transaction against the owners and catalog entering it; no chains.
  const ownersByTuple = new Map();
  for (const uid of owned) {
    const b = bindings.get(uid);
    const key = uid.startsWith(prefix) && b?.deviceId === deviceId ? tuple(b) : null;
    if (key) group(ownersByTuple, key, uid);
  }
  const listedByTuple = new Map();
  for (const [uid, seen] of listed) {
    const key = tuple(seen);
    if (key) group(listedByTuple, key, uid);
  }
  const swaps = new Map();
  for (const [key, olds] of ownersByTuple) {
    const news = listedByTuple.get(key);
    if (olds.size !== 1 || news?.size !== 1) continue;
    const [oldUid] = olds;
    const [newUid] = news;
    if (listed.has(oldUid) || owned.has(newUid) || pending.has(oldUid) || pending.has(newUid)) continue;
    swaps.set(oldUid, newUid);
  }

  let next = state;
  if (swaps.size > 0) {
    const swap = (uid) => swaps.get(uid) || uid;
    const tabs = (state.tabs || []).map((tab) => {
      let root = tab.root || null;
      for (const [from, to] of swaps) root = replaceLeaf(root, from, to);
      const activeUid = tab.activeUid ? swap(tab.activeUid) : tab.activeUid;
      return root === (tab.root || null) && activeUid === tab.activeUid ? tab : { ...tab, root, activeUid };
    });
    for (const [from, to] of swaps) {
      const b = bindings.get(from);
      bindings.delete(from);
      bindings.set(to, { ...b, uid: to });
    }
    next = syncActiveTabFields({ ...state, tabs, previewUid: state.previewUid ? swap(state.previewUid) : null });
  }

  // B3: a binding lives exactly as long as an owner (durable or the preview).
  const nextOwned = ownedSessions(next);
  const kept = [...bindings.values()].filter((b) => nextOwned.has(b.uid));
  if (!sameBindings(kept, state.sessionBindings)) next = { ...next, sessionBindings: kept };

  // W2: only H's first session in wire order, only through W1(single).
  const first = listed.keys().next().value;
  let autoOpenUid = null;
  if (liveUids?.has(first)) {
    const tab = (next.tabs || []).find((t) => (t.id || t.uid) === next.activeTabId);
    const visible = next.previewUid || next.activeUid || getLeaves(next.root)[0] || null;
    const host = visible ? visible.slice(0, visible.indexOf('::')) : null;
    if (tab && isBlankTab(tab) && !next.previewUid) {
      autoOpenUid = tab.isImplicitBlank === true ? first : null;
    } else if (visible && liveUids.has(visible)) {
      autoOpenUid = null;
    } else if (visible && host !== deviceId && selectedDeviceIds.has(host)) {
      autoOpenUid = null; // wait for the visible session's own host
    } else {
      autoOpenUid = first;
    }
  }
  return { state: next, autoOpenUid };
}

/**
 * 在当前激活的工作台内部进行分屏（绝对不新增 Tab）
 */
export function splitSessionInActiveTab(state, targetUid, sessionUid, edge = 'right') {
  if (!sessionUid) return state;

  const tabs = state.tabs || [];
  const currentTab = tabs.find((t) => (t.id || t.uid) === state.activeTabId) || tabs[0];
  if (!currentTab) return state;

  const baseRoot = currentTab.root || (state.previewUid ? { kind: 'leaf', uid: state.previewUid } : null);

  if (!baseRoot || edge === 'full') {
    const updatedTab = { ...currentTab, root: { kind: 'leaf', uid: sessionUid }, activeUid: sessionUid, isBlank: false, isImplicitBlank: false };
    const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
    return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
  }

  const effectiveTarget = targetUid && findLeaf(baseRoot, targetUid)
    ? targetUid
    : (currentTab.activeUid && findLeaf(baseRoot, currentTab.activeUid) ? currentTab.activeUid : getLeaves(baseRoot)[0]);

  if (!effectiveTarget) return state;

  const nextRoot = dropNode(baseRoot, sessionUid, effectiveTarget, edge);
  if (!nextRoot) return state;

  const updatedTab = { ...currentTab, root: nextRoot, activeUid: sessionUid, isBlank: false };
  const updatedTabs = tabs.map((t) => ((t.id || t.uid) === (currentTab.id || currentTab.uid) ? updatedTab : t));
  return syncActiveTabFields({ ...state, previewUid: null, tabs: updatedTabs });
}

/**
 * 递归根据路径更新 split 树节点的 ratio
 * @param {Object|null} node
 * @param {string[]} pathParts - e.g. ["first", "second"]
 * @param {number} ratio
 * @returns {Object|null}
 */
export function updateNodeRatio(node, pathParts, ratio) {
  if (!node || node.kind !== 'split') return node;
  if (!pathParts || pathParts.length === 0) {
    return {
      ...node,
      ratio: Math.round(ratio * 10000) / 10000,
    };
  }
  const [head, ...tail] = pathParts;
  if (head === 'first') {
    return {
      ...node,
      first: updateNodeRatio(node.first, tail, ratio),
    };
  }
  if (head === 'second') {
    return {
      ...node,
      second: updateNodeRatio(node.second, tail, ratio),
    };
  }
  return node;
}

/**
 * 更新活动工作台或指定工作台特定路径分屏比例（Issue #272）
 * @param {Object} state - 当前多工作台状态
 * @param {Object} params
 * @param {string} [params.tabId] - 目标 Tab id（可选，默认 activeTabId）
 * @param {string} params.path - split 节点路径（如 "root", "root.first"）
 * @param {number} params.ratio - 新比率 (0, 1)
 * @returns {Object}
 */
export function updateSplitRatio(state, { tabId, path, ratio, startRoot }) {
  if (!state || !path || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    return state;
  }

  const tabs = state.tabs || [];
  const targetId = tabId || state.activeTabId || (tabs[0]?.id || tabs[0]?.uid);
  const currentTab = tabs.find((t) => (t.id || t.uid) === targetId);
  if (!currentTab || !currentTab.root) return state;

  // 根树漂移保护：若传入了 startRoot 快照且当前树已被外部拓扑变更替换，坚决拒绝污染新树
  if (startRoot && currentTab.root !== startRoot) {
    return state;
  }

  const parts = path.startsWith('root.') ? path.slice(5).split('.') : path === 'root' ? [] : path.split('.');
  const newRoot = updateNodeRatio(currentTab.root, parts, ratio);
  if (newRoot === currentTab.root) return state;

  const updatedTabs = tabs.map((t) => {
    if ((t.id || t.uid) === targetId) {
      return {
        ...t,
        root: newRoot,
      };
    }
    return t;
  });

  return syncActiveTabFields({
    ...state,
    tabs: updatedTabs,
  });
}

/**
 * 固定 / 取消固定工作台标签页
 */
export function pinWorkspaceTab(state, tabId, pinned = true) {
  const tabs = state.tabs || [];
  const tab = tabs.find((t) => (t.id || t.uid) === tabId);
  if (!tab || !!tab.pinned === !!pinned) return state;

  const unpinned = tabs.filter((t) => (t.id || t.uid) !== tabId && !t.pinned);
  const pinnedList = tabs.filter((t) => (t.id || t.uid) !== tabId && t.pinned);

  let newTabs;
  if (pinned) {
    newTabs = [...pinnedList, { ...tab, pinned: true }, ...unpinned];
  } else {
    newTabs = [...pinnedList, ...unpinned, { ...tab, pinned: false }];
  }

  return syncActiveTabFields({ ...state, tabs: newTabs });
}

/**
 * 调序工作台标签页（遵守 pinned 前缀不变量）
 */
export function reorderWorkspaceTabs(state, fromIndex, toIndex) {
  const tabs = [...(state.tabs || [])];
  if (fromIndex < 0 || fromIndex >= tabs.length || toIndex < 0 || toIndex >= tabs.length) return state;

  const moving = tabs[fromIndex];
  const target = tabs[toIndex];
  if (moving.pinned !== target.pinned) return state;

  tabs.splice(fromIndex, 1);
  tabs.splice(toIndex, 0, moving);

  return syncActiveTabFields({ ...state, tabs });
}

/**
 * 关闭其他工作台标签页（保留固定标签页）
 */
export function closeOtherWorkspaceTabs(state, tabId) {
  const tabs = state.tabs || [];
  const keep = tabs.filter((t) => (t.id || t.uid) === tabId || t.pinned);
  return syncActiveTabFields({
    ...state,
    activeTabId: tabId,
    tabs: keep,
  });
}

/**
 * 关闭右侧工作台标签页（保留固定标签页）
 */
export function closeRightWorkspaceTabs(state, tabId) {
  const tabs = state.tabs || [];
  const idx = tabs.findIndex((t) => (t.id || t.uid) === tabId);
  if (idx === -1) return state;

  const keep = tabs.filter((t, i) => i <= idx || t.pinned);
  return syncActiveTabFields({
    ...state,
    tabs: keep,
  });
}

/**
 * 获取所有工作台中所有正在展示的会话集合（用于侧栏开态指示）
 */
export function getAllWorkspaceSessions(state) {
  const set = new Set();
  for (const tab of state.tabs || []) {
    if (tab.root) {
      for (const uid of getLeaves(tab.root)) {
        set.add(uid);
      }
    } else if (tab.activeUid) {
      set.add(tab.activeUid);
    }
  }
  if (state?.previewUid) {
    set.add(state.previewUid);
  }
  return Array.from(set);
}

/**
 * 重命名工作台 Tab 并锁定自定义标题防覆盖（Issue #194）。
 * 用户自定义改名后，标记 isCustomTitle: true。
 * 来自 tmux 的 list_delta 与 changed_sessions 窗口重命名 (window rename) 事件绝对不覆盖锁定的自定义标题。
 */
export function renameWorkspaceTab(state, tabIdOrUid, newName, isCustomTitle = true) {
  if (!state || !Array.isArray(state.tabs)) return state;
  const nameStr = String(newName || '').trim();
  const nextTabs = state.tabs.map((t) => {
    if ((t.id || t.uid) === tabIdOrUid || t.uid === tabIdOrUid) {
      return {
        ...t,
        name: nameStr,
        isCustomTitle: Boolean(isCustomTitle && nameStr),
      };
    }
    return t;
  });
  return syncActiveTabFields({
    ...state,
    tabs: nextTabs,
  });
}

/**
 * 恢复自动标题 (Reset Title)：清除 isCustomTitle 锁定标记并清空自定义名称，恢复跟踪 tmux 窗口名。
 */
export function resetWorkspaceTabTitle(state, tabIdOrUid) {
  if (!state || !Array.isArray(state.tabs)) return state;
  const nextTabs = state.tabs.map((t) => {
    if ((t.id || t.uid) === tabIdOrUid || t.uid === tabIdOrUid) {
      return {
        ...t,
        name: '',
        isCustomTitle: false,
      };
    }
    return t;
  });
  return syncActiveTabFields({
    ...state,
    tabs: nextTabs,
  });
}


/* ——— ownership and session bindings ——— */

function treeOf(tab) {
  if (!tab) return null;
  if (tab.root) return tab.root;
  return tab.activeUid && !isBlankTab(tab) ? { kind: 'leaf', uid: tab.activeUid } : null;
}

function ownsSession(tab, uid) {
  if (!tab || !uid) return false;
  return tab.root ? findLeaf(tab.root, uid) : tab.activeUid === uid;
}

/** UIDs owned by a Tab leaf (durable owners). */
function durableUids(state) {
  const set = new Set();
  for (const tab of state?.tabs || []) for (const uid of getLeaves(treeOf(tab))) set.add(uid);
  return set;
}

/** Durable owners plus the current preview. */
function ownedSessions(state) {
  const set = durableUids(state);
  if (state?.previewUid) set.add(state.previewUid);
  return set;
}

/** Valid `{uid,deviceId,cwd,name}` with a canonical absolute cwd and nonempty name, else null. */
function bindingOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const { uid, deviceId, cwd, name } = entry;
  if (typeof uid !== 'string' || typeof deviceId !== 'string' || typeof cwd !== 'string' || typeof name !== 'string') return null;
  if (!deviceId || !uid.startsWith(`${deviceId}::`) || uid.length === deviceId.length + 2) return null;
  if (!name || !cwd || windowsToWsl(cwd) !== cwd) return null;
  return { uid, deviceId, cwd, name };
}

/** uid → binding; malformed, unowned (when `owned` given) or conflicting entries are ignored. */
function bindingMap(list, owned) {
  const out = new Map();
  const conflicted = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const b = bindingOf(raw);
    if (!b || (owned && !owned.has(b.uid))) continue;
    const prev = out.get(b.uid);
    if (prev && (prev.deviceId !== b.deviceId || prev.cwd !== b.cwd || prev.name !== b.name)) conflicted.add(b.uid);
    out.set(b.uid, b);
  }
  for (const uid of conflicted) out.delete(uid);
  return out;
}

/** B3: forget a binding as soon as neither a Tab leaf nor the preview owns its UID. */
function pruneBindings(state) {
  if (!Array.isArray(state.sessionBindings) || state.sessionBindings.length === 0) return state;
  const owned = ownedSessions(state);
  const kept = state.sessionBindings.filter((b) => owned.has(b?.uid));
  return kept.length === state.sessionBindings.length ? state : { ...state, sessionBindings: kept };
}

function sameBindings(a, b) {
  const prev = Array.isArray(b) ? b : [];
  return a.length === prev.length && a.every((x, i) => (
    x.uid === prev[i]?.uid && x.deviceId === prev[i]?.deviceId && x.cwd === prev[i]?.cwd && x.name === prev[i]?.name
  ));
}

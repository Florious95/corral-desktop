import {
  MIN_PANE_H, MIN_PANE_W, SPLIT_GAP_PX,
  buildEqualRatioColumnsTree, createWorkspaceTab, reorderWorkspaceTabs,
} from './workspaceLayout.js';

export function fitsSideBySide(stage, count) {
  return count >= 1 && stage?.width >= count * MIN_PANE_W + (count - 1) * SPLIT_GAP_PX
    && stage.height >= MIN_PANE_H;
}

export function openSideBySide(state, uids, stage) {
  if (!fitsSideBySide(stage, uids.length) || uids.some((uid) => !uid) || new Set(uids).size !== uids.length) {
    return state;
  }

  const root = buildEqualRatioColumnsTree(uids.map((uid) => ({ kind: 'leaf', uid })));
  const next = createWorkspaceTab(state, { root, activeUid: uids[0] });
  const insertAt = state.tabs.findLastIndex((tab) => tab.pinned || (tab.id || tab.uid) === state.activeTabId) + 1;
  return reorderWorkspaceTabs(next, state.tabs.length, insertAt);
}

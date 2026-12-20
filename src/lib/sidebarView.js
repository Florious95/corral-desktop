export function normalizeLayout(value) {
  return value === 'twoColumn' ? 'twoColumn' : 'singleColumn';
}

export function sidebarColumns(windowWidth, layout) {
  if (layout === 'twoColumn' && windowWidth >= 684) {
    return { columns: 2, cardWidth: Math.min(274, Math.floor((windowWidth - 300) / 2) - 12) };
  }
  return { columns: 1, cardWidth: Math.max(174, Math.min(274, windowWidth - 306)) };
}

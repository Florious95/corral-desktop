/**
 * Global Font Metrics Cache & Pure Mathematical Grid Projector (Issue #211 / Benchmark).
 *
 * Measures monospace font dimensions once and keeps them in an in-memory dictionary.
 * Subsequent grid fit calculations perform pure mathematical divisions (O(1)),
 * completely eliminating forced synchronous layout reads (Layout Thrashing) caused by
 * `element.getBoundingClientRect()`.
 */

// Keep pre-open projection and the renderer on the same character spacing.
export function terminalLineHeight(platform) {
  return platform === 'macos' || platform === 'windows' ? 1 : 1.25;
}

/** 行高与基线只看字号和显示密度，不读字体自带的上伸、下伸。两个值沿用苹果端由真实渲染对比选定的结果。 */
const ROW_RATIO = 1.19;
const CAP_RATIO = 0.72;

const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? Number(value) : fallback);

/** 每个网页像素对应的物理像素数；没有窗口时为 1。 */
export const displayDensity = () => positive(globalThis.devicePixelRatio, 1);

/** 整格数，至少 2。行高是整数个物理像素除以密度，刚好放满时除法会略小于整数，补一点容差。 */
export const wholeCells = (length, cell) => Math.max(2, Math.floor(length / cell + 1e-6));

/** 一行占几个物理像素。 */
export function terminalRowPixels(fontSize, density) {
  return Math.round(positive(fontSize, 13) * ROW_RATIO * positive(density, 1));
}

const lineCache = new Map(); // same key as metricsCache → measured line-height

/**
 * 文字自己的 line-height（网页像素）：让基线到行底的距离在各款字体下相同。
 * 半行距 = (line-height − 上伸 − 下伸) / 2，所以取 2×基线 − 上伸 + 下伸 就把字体自带的度量抵消掉。
 * 量不到字体时返回 null，文字按行高居中。
 */
export function terminalTextLineHeight({ fontFamily, fontSize, density } = {}) {
  const key = cacheKey(fontFamily, positive(fontSize, 13), positive(density, 1));
  if (lineCache.has(key)) return lineCache.get(key);
  const scale = positive(density, 1);
  const size = positive(fontSize, 13) * scale;
  const row = terminalRowPixels(fontSize, density);
  const baseline = row - Math.round((row - CAP_RATIO * size) / 2);
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = `${size}px ${fontFamily}`;
    const { fontBoundingBoxAscent, fontBoundingBoxDescent } = ctx.measureText('x');
    const line = 2 * baseline - Math.round(fontBoundingBoxAscent) + Math.round(fontBoundingBoxDescent);
    // 半个物理像素的余量：除以密度再乘回来的误差不会让浏览器向下取整时少一个像素。
    const measured = line > 0 ? (line + 0.5) / scale : null;
    lineCache.set(key, measured);
    return measured;
  } catch {
    return null;
  }
}

const metricsCache = new Map();

/**
 * Build a canonical cache key for font typography.
 */
function cacheKey(fontFamily, fontSize, density) {
  return `${fontFamily}:${fontSize}:${density}`;
}

/**
 * Measure single character width for a monospace font; the height is the shared row height.
 * Uses OffscreenCanvas where available, falls back to DOM canvas, and finally to
 * standard deterministic monospace ratio (0.6 * fontSize).
 *
 * @param {Object} [opts]
 * @param {string} [opts.fontFamily]
 * @param {number} [opts.fontSize]
 * @param {number} [opts.density] physical pixels per CSS pixel
 * @returns {{ cellWidth: number, cellHeight: number, w: number, h: number }}
 */
export function getFontMetrics({
  fontFamily = 'ui-monospace, SF Mono, Menlo, monospace',
  fontSize = 13,
  density = displayDensity(),
} = {}) {
  const normFamily = typeof fontFamily === 'string' && fontFamily.trim() ? fontFamily.trim() : 'monospace';
  const normSize = positive(fontSize, 13);
  const normDensity = positive(density, 1);

  const key = cacheKey(normFamily, normSize, normDensity);
  const cached = metricsCache.get(key);
  if (cached) return cached;

  let measuredWidth = null;

  // 1. OffscreenCanvas (fastest, off-DOM, worker-safe)
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(200, 100);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.font = `${normSize}px ${normFamily}`;
        const m = ctx.measureText('0123456789');
        if (m && m.width > 0) {
          measuredWidth = m.width / 10;
        }
      }
    } catch {}
  }

  // 2. DOM Canvas fallback
  if (!measuredWidth && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.font = `${normSize}px ${normFamily}`;
        const m = ctx.measureText('0123456789');
        if (m && m.width > 0) {
          measuredWidth = m.width / 10;
        }
      }
    } catch {}
  }

  // 3. Deterministic standard monospace fallback
  const cellWidth = measuredWidth && Number.isFinite(measuredWidth) && measuredWidth > 0
    ? measuredWidth
    : normSize * 0.6;
  const cellHeight = terminalRowPixels(normSize, normDensity) / normDensity;

  const result = {
    cellWidth,
    cellHeight,
    w: cellWidth,
    h: cellHeight,
  };

  metricsCache.set(key, result);
  return result;
}

/**
 * Pure mathematical grid dimension calculation.
 * Computes exact target cols and rows without touching DOM geometry.
 *
 * @param {Object} params
 * @param {number} params.width - Container pixel width
 * @param {number} params.height - Container pixel height
 * @param {string} [params.fontFamily]
 * @param {number} [params.fontSize]
 * @param {number} [params.density]
 * @param {number} [params.paddingX] - Total horizontal padding in px
 * @param {number} [params.paddingY] - Total vertical padding in px
 * @returns {{ cols: number, rows: number, cellWidth: number, cellHeight: number }}
 */
export function computeGridDimensions({
  width,
  height,
  fontFamily,
  fontSize,
  density,
  paddingX = 0,
  paddingY = 0,
} = {}) {
  const metrics = getFontMetrics({ fontFamily, fontSize, density });
  const usableWidth = Math.max(0, (Number(width) || 0) - paddingX);
  const usableHeight = Math.max(0, (Number(height) || 0) - paddingY);

  const cols = wholeCells(usableWidth, metrics.cellWidth);
  const rows = wholeCells(usableHeight, metrics.cellHeight);

  return {
    cols,
    rows,
    cellWidth: metrics.cellWidth,
    cellHeight: metrics.cellHeight,
  };
}

/**
 * Test helper: inject or clear cached font metrics.
 */
export function setCachedFontMetrics(keyOrMetrics, metrics) {
  if (typeof keyOrMetrics === 'string') {
    metricsCache.set(keyOrMetrics, metrics);
  } else if (keyOrMetrics && typeof keyOrMetrics === 'object') {
    const key = cacheKey(
      keyOrMetrics.fontFamily || 'monospace',
      keyOrMetrics.fontSize || 13,
      keyOrMetrics.density || displayDensity(),
    );
    metricsCache.set(key, { ...keyOrMetrics, w: keyOrMetrics.cellWidth, h: keyOrMetrics.cellHeight });
  }
}

export function clearFontMetricsCache() {
  metricsCache.clear();
  lineCache.clear();
}

let lastFontLoad = null;

/**
 * Fonts finished loading: what was measured before may be a fallback font's. `load` identifies the
 * batch (its event), so the first of several terminals told of it drops the measurements.
 */
export function forgetMeasurementsBefore(load) {
  if (load === lastFontLoad) return;
  lastFontLoad = load;
  clearFontMetricsCache();
}

/*
 * Corral 桌面端 —— xterm 底座（CLIENT-CONTRACT §1.3 的重写版）。
 *
 * 保留 web 版 TerminalView 的全部语义，只换实现底座：
 *   - snapshot → reset() + write()（清屏重建；游标锚 ESC[row;colH 在字节尾，必须整段原样喂）
 *   - delta    → write()（追加）
 *   - 首次几何 → 立即回调；后续 resize → 120ms debounce 合并（服务端每次真 reflow 都补一帧 snapshot，不合并会闪）
 *   - 滚到顶   → onHistoryBoundary()，由调用方去拉协议 scrollback
 *
 * ⛔ 不引 @xterm/addon-fit：仓库装的是 @xterm/xterm@6.0.0，addon-fit@0.11 面向 xterm5 的私有
 * _renderService 结构，0.12-beta 又要求 xterm ^6.1.0-beta。fit() 改为直接量 .xterm-screen 的
 * 实际渲染几何（公开 DOM，自校正），比探针量单字符宽度更准。
 */

// 直指 ESM 产物（= 包里 module 字段指的那个文件；该包没有 exports 映射，深路径合法）。
// 走裸 '@xterm/xterm' 的话，打包器拿 .mjs（具名导出）、Node 拿 .js（CJS，具名导入直接
// SyntaxError），`node --test` 就加载不了本模块 —— 两边指同一个文件才不用写互操作补丁。
import { Terminal } from '@xterm/xterm/lib/xterm.mjs';

import { attachWebglRenderer, webglSurfaceOk } from './webglRenderer.js';
import { resolveTerminalTheme, detectDarkMode, terminalMinimumContrastRatio, DARK_TERMINAL_THEME, LIGHT_TERMINAL_THEME } from './theme.js';
import { isCtrlV, isCtrlShiftV, isCtrlC, isCtrlShiftC, isCmdV } from './clipboard.js';
import { nativeCapabilities } from '../core/nativeCapabilities.js';
import { displayDensity, forgetMeasurementsBefore, getFontMetrics, terminalLineHeight, terminalRowPixels, terminalTextLineHeight, wholeCells } from './fontMetrics.js';
import { terminalFontFamily } from './terminalFont.js';
import { geomTrace, isGeomTraceEnabled } from './geomTrace.js';

/** 滚轮触顶到再次触发拉历史之间的最小间隔（ms），避免一次手势打出几十个请求。 */
const WHEEL_THROTTLE_MS = 400;
/** A left press that moves no further than this (CSS px) is a click, not a drag. */
const DRAG_SLOP_PX = 4;
/** Ask for the clipboard this long into a press: 5 s after it the page may no longer write there. */
const CLIPBOARD_ASK_MS = 3000;
/** Mouse report actions of xterm's CoreMouseAction. */
const MOUSE_UP = 0;
const MOUSE_DOWN = 1;
/** 本地 grid 与上报共用：列宽抖动未落定前 ⛔ 不 term.resize 旧快照。 */
export const GRID_DEBOUNCE_MS = 120;
/** Delta backlog budget; overflow requests a fresh snapshot instead of dropping silently. */
export const MAX_PENDING_WRITE_BYTES = 4 * 1024 * 1024;
const HIDE_CURSOR = new Uint8Array([0x1b, 0x5b, 0x3f, 0x32, 0x35, 0x6c]); // ESC[?25l
const FOLLOW_UP_RE = /^(?:\s*)(?:→|->)\s*Add a follow-up\b/;
const FOLLOW_UP_PREFIX_RE = /^(?:\s*)(?:→|->)\s*/;

/**
 * Logical cells `[line, x, width, row]` of a wrapped line laid out `cols` wide (xterm 6
 * BufferLine). A non-last row spans `cols`, less the empty last cell xterm leaves when a wide
 * char wrapped; the last row is trimmed unless a kept tail follows (`tailWidth`: width of its
 * first cell), in which case it counts in full too.
 */
function wrappedCells(lines, cols, tailWidth = 0) {
  const cells = [];
  lines.forEach((line, i) => {
    const last = i === lines.length - 1;
    const nextWidth = last ? tailWidth : lines[i + 1].getWidth(0);
    const used = last && !tailWidth ? line.getTrimmedLength()
      : cols - (!line.hasContent(cols - 1) && line.getWidth(cols - 1) === 1 && nextWidth === 2 ? 1 : 0);
    for (let x = 0; x < used; x++) {
      const w = line.getWidth(x);
      if (w) cells.push([line, x, w, i]);
    }
  });
  return cells;
}

/**
 * Ask to write the clipboard now, for text known later: the returned function supplies it, and until
 * then nothing is written. Asked without a recent user gesture, the browser would prompt the user.
 */
function askClipboard() {
  let give;
  const content = new Promise((resolve) => { give = resolve; });
  const written = (async () => {
    if (!navigator.userActivation?.isActive) throw new Error('no user gesture');
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]);
  })();
  written.catch(() => {}); // reported once there is text to copy
  return (text) => {
    give(new Blob([text], { type: 'text/plain' }));
    return written;
  };
}

/** A cell as text: characters (combined ones included), width, colours, extended underline / hyperlink. */
function cellState(line, c) {
  const ext = line._extendedAttrs?.[c];
  return `${line.getString(c)}|${line.getWidth(c)}|${line.getFg(c)}|${line.getBg(c)}|${ext ? `${ext.ext}:${ext.urlId}` : ''}`;
}

/**
 * Row `i` of a kept entry still holds what was laid out there: each cell unchanged or now blank
 * (erased). Different content in any of them is a rewrite of that line.
 */
const rowHolds = (kept, i) => kept.lines[i].length >= kept.laidCols
  && kept.after[i].every((state, c) => state === cellState(kept.lines[i], c) || !kept.lines[i].hasContent(c));

/**
 * Check a kept entry found at buffer row `top`, dropping it when it no longer describes its line:
 * its rows moved, a row was rewritten, or (for a line kept after a relayout) the line grew past
 * its rows. A reserved row written since is a line of its own; the line keeps the rows before it.
 */
function settleKept(kept, top, at, stash) {
  const drop = () => {
    for (const own of kept.lines) if (stash.get(own) === kept) stash.delete(own);
    return false;
  };
  if (!kept.lines.every((own, n) => at(top + n) === own)) return drop();
  if (kept.reserved !== undefined) {
    const written = kept.lines.findIndex((_, i) => i >= kept.reserved && !rowHolds(kept, i));
    if (written >= 0) {
      for (const own of kept.lines.slice(written)) if (stash.get(own) === kept) stash.delete(own);
      kept.lines = kept.lines.slice(0, written);
      kept.after = kept.after.slice(0, written);
    }
    if (at(top + kept.lines.length)?.isWrapped) return drop();
  }
  return kept.lines.every((_, i) => rowHolds(kept, i)) || drop();
}

const keptAlive = (kept) => kept.tail.some((t) => !t.dead);

/**
 * Kept rows that still belong to the line: live cut-off cells, or a line laid out from a wrapped
 * one (with any rows a widen emptied reserved for it).
 */
const keptUsable = (kept) => keptAlive(kept) || kept.reserved !== undefined;

/**
 * Record, for a cut line laid out at `top`, the real cells below it where its kept cells would
 * have wrapped to, so a later write there is noticed (markOverwritten). A row already holding
 * something then is a line of its own (`own`); an empty one is still the line's continuation.
 */
function noteBelow(kept, top, at) {
  kept.below = new Map([...new Set(kept.tail.map((t) => t.r))].map((r) => {
    const line = at(top + r);
    return [r, line && {
      line, states: Array.from({ length: kept.laidCols }, (_, c) => cellState(line, c)), own: line.getTrimmedLength() > 0,
    }];
  }));
}

/**
 * Before a cut line is laid out again: on each row its kept cells wrapped to that is still its
 * continuation (empty when the line was cut, not made a line of its own since by an erase), what
 * was written there since is the line's, as in xterm where it was written into that wrapped row.
 * Those cells replace the kept ones they overwrote (with any written past them) and the row is
 * emptied, so the relayout puts them where the line goes.
 */
function absorbBelow(kept, top, at) {
  const lastRow = kept.tail.at(-1)?.r;
  for (const [r, below] of kept.below ?? []) {
    const row = at(top + r);
    const inRow = kept.tail.filter((t) => t.r === r);
    if (!below || below.own || row !== below.line || kept.unwrapped.has(r) || !inRow.length) continue;
    if (!inRow.some((t) => t.over) && !row.getTrimmedLength()) continue; // nothing written there
    const written = row.clone();
    const mine = new Map(inRow.filter((t) => !t.dead && !t.over).map((t) => [t.c, t]));
    const end = Math.min(row.length, r === lastRow ? kept.laidCols : Math.max(...inRow.map((t) => t.c + t.w)));
    const merged = [];
    for (let c = 0; c < end;) {
      const w = written.getWidth(c);
      const cell = mine.get(c) ?? (w ? { s: written, x: c, w, r, c, prot: written.isProtected(c), dead: false, over: false } : null);
      if (cell) merged.push(cell);
      c += cell?.w || 1;
    }
    kept.tail.splice(kept.tail.indexOf(inRow[0]), inRow.length, ...merged);
    row.copyCellsFrom(new row.constructor(row.length), 0, 0, row.length, false);
  }
}

/**
 * A kept cell whose wrapped-to place was written since its line was cut is overwritten there (as
 * in xterm, where it would have sat on that row): it can no longer be put back onto that row.
 * A row that is a line of its own (see noteBelow) changes only that line.
 */
function markOverwritten(kept, top, at) {
  for (const t of kept.tail) {
    const below = kept.below?.get(t.r);
    if (!below || at(top + t.r) !== below.line || (!below.own && cellState(below.line, t.c) !== below.states[t.c])) t.over = true;
  }
}

/**
 * DCH (`dir` < 0) / ICH (`dir` > 0) of `n` cells at column `x` on the row where kept cells of a cut
 * line sit (virtual row `r`): move them as xterm moves that row's cells (and the recorded real cells
 * under them), so each keeps its written-over state. Deleted cells and cells pushed past the row
 * end are gone; gaps become blank kept cells, so the line keeps their place when joined again.
 */
function shiftKeptRow(kept, r, x, n, dir) {
  const cols = kept.laidCols;
  const shift = (row) => {
    if (dir < 0) row.splice(x, n), row.push(...Array(n).fill(null));
    else row.splice(x, 0, ...Array(n).fill(null)), row.length = cols;
    return row;
  };
  const inRow = kept.tail.filter((t) => t.r === r);
  const WIDE = {};
  const slots = Array(cols).fill(null);
  for (const t of inRow) {
    slots[t.c] = t;
    if (t.w === 2 && t.c + 1 < cols) slots[t.c + 1] = WIDE;
  }
  if (dir < 0 && slots[x] === WIDE) slots[x - 1] = null; // xterm blanks a wide char cut at the cursor
  shift(slots);
  const later = kept.tail.some((t) => t.r > r);
  const last = slots.findLastIndex((slot) => slot && slot !== WIDE);
  const rebuilt = [];
  for (let c = 0; c < cols; c++) {
    const slot = slots[c];
    if (slot && slot !== WIDE && (slot.w === 1 || slots[c + 1] === WIDE)) {
      slot.c = c;
      rebuilt.push(slot);
      c += slot.w - 1;
    } else if (slot !== WIDE && (c <= last || later)) {
      rebuilt.push({ s: null, x: 0, w: 1, r, c, prot: false, dead: true, over: false });
    }
  }
  kept.tail.splice(Math.max(0, kept.tail.indexOf(inRow[0])), inRow.length, ...rebuilt);
  const below = kept.below?.get(r);
  if (below) shift(below.states);
  kept.cursor = null;
}

/**
 * Lay one wrapped logical line (written at `oldCols`) out again at `cols` inside its own rows.
 * `kept` (valid, with live cells, or null) is what an earlier cut left: its rows' current cells
 * come first, then its tail cells (an erased one is a blank), broken where an erase cleared a wrap
 * flag (each part without its trailing blanks). Cells that no longer fit are cut on
 * screen and kept in `stash` (under every row of the line) with the place each would have
 * wrapped to below these rows at `cols` and its DECSCA protection, so an erase reaching that
 * place drops just that cell (TerminalView._watchWrapped) and a later wider grid restores the
 * rest. `cursor` `[row, col]` inside the line moves with its logical cell (a cursor clamped by
 * the cut and not positioned since returns to its own cell); returns its new `[row, col]`, or
 * null when the cursor is elsewhere. `marks.moves` is this buffer's cursor-positioning count.
 */
function relayWrapped(lines, oldCols, cols, stash, cursor, marks, kept) {
  const blankCell = new lines[0].constructor(1);
  const tailCells = (t) => (t.dead ? Array.from({ length: t.w }, () => [blankCell, 0, 1]) : [[t.s, t.x, t.w, undefined, t]]);
  const tail = kept ? kept.tail.flatMap(tailCells) : [];
  const clones = lines.map((line) => line.clone());
  const current = wrappedCells(clones, oldCols, tail[0]?.[2] ?? 0);
  let cells = [...current, ...tail];
  if (kept) {
    // Where an erase cleared a wrap flag the line breaks there, as in xterm; each part keeps its
    // cells but not its trailing blanks, so an erased part leaves no gap.
    const parts = [];
    let row = -1;
    for (const cell of current) {
      if (cell[3] !== row && (row = cell[3], !parts.length || !clones[row].isWrapped)) parts.push([]);
      parts.at(-1).push(cell);
    }
    let tailRow = -1;
    for (const t of kept.tail) {
      if (t.r !== tailRow && (tailRow = t.r, kept.unwrapped.has(t.r))) parts.push([]);
      parts.at(-1).push(...tailCells(t));
    }
    cells = parts.flatMap((part) => {
      let n = part.length;
      while (n && !part[n - 1][0].hasContent(part[n - 1][1])) n--;
      return part.slice(0, n);
    });
  }
  let target = null;
  if (cursor) {
    const [cr, cx] = cursor;
    // Not positioned since the cut and still where it put it: its own cell may be one that was
    // cut, so use the saved one.
    if (kept?.cursor?.moves === marks.moves && kept.cursor.line === lines[cr] && kept.cursor.x === cx) {
      target = kept.cursor.target;
    } else {
      target = current.filter(([, x, , i]) => i < cr || (i === cr && x < cx)).length;
      if (cr === lines.length - 1 && !tail.length) target += Math.max(0, cx - clones[cr].getTrimmedLength());
    }
  }
  const blank = new lines[0].constructor(cols);
  lines.forEach((line, i) => {
    if (line.length > cols) line.resize(cols);
    line.copyCellsFrom(blank, 0, 0, cols, false);
    if (i) line.isWrapped = true;
  });
  // Where every cell lands at `cols`, rows past the line's own being virtual.
  const place = [];
  let row = 0;
  let col = 0;
  for (const [, , w] of cells) {
    if (col + w > cols) {
      row++;
      col = 0;
    }
    place.push([row, col]);
    col += w;
  }
  let k = 0;
  for (; k < cells.length && place[k][0] < lines.length; k++) {
    const [s, x, w] = cells[k];
    lines[place[k][0]].copyCellsFrom(s, x, place[k][1], w, false);
  }
  let moved = null;
  if (target !== null) {
    if (target < cells.length) moved = place[target];
    else {
      // Past the content blank cells continue the layout.
      for (let e = cells.length; e < target; e++) {
        if (col >= cols) {
          row++;
          col = 0;
        }
        col++;
      }
      moved = [row, col];
    }
    if (moved[0] >= lines.length) moved = [lines.length - 1, cols - 1];
  }
  const entryOf = (more) => ({
    lines: [...lines],
    laidCols: cols,
    after: lines.map((line) => Array.from({ length: cols }, (_, c) => cellState(line, c))),
    tail: [],
    unwrapped: new Set(), // virtual rows whose wrap flag an erase cleared
    cursor: null,
    ...more,
  });
  // Rows a wider grid leaves empty are blank lines of their own (xterm drops them), reserved for
  // the line while untouched so a narrower grid can wrap it into them again. A fitting line stays
  // known as wrapped, so a narrower grid keeps what it cuts instead of dropping it.
  const used = k ? place[k - 1][0] + 1 : 0;
  for (let i = Math.max(used, 1); i < lines.length; i++) lines[i].isWrapped = false;
  let entry = null;
  if (k < cells.length) {
    entry = entryOf({
      tail: cells.slice(k).map(([s, x, w, , from], h) => ({
        s, x, w, r: place[k + h][0], c: place[k + h][1], prot: Boolean(s.isProtected(x)), dead: false, over: Boolean(from?.over),
      })),
      cursor: moved && { target, line: lines[moved[0]], x: moved[1], moves: marks.moves },
    });
  } else if (used) entry = entryOf({ reserved: used });
  for (const line of lines) {
    if (entry) stash.set(line, entry);
    else stash.delete(line);
  }
  return moved;
}

export function withHiddenCursor(bytes) {
  const hidden = new Uint8Array(bytes.byteLength + HIDE_CURSOR.byteLength);
  hidden.set(bytes);
  hidden.set(HIDE_CURSOR, bytes.byteLength);
  return hidden;
}

function withImplicitCr(bytes) {
  let lfCount = 0;
  for (const byte of bytes) if (byte === 0x0a) lfCount += 1;
  if (lfCount === 0) return bytes;

  const normalized = new Uint8Array(bytes.length + lfCount);
  let out = 0;
  for (const byte of bytes) {
    if (byte === 0x0a) normalized[out++] = 0x0d;
    normalized[out++] = byte;
  }
  return normalized;
}

// 预加载 Corral Symbols 字体，尽早使 U+1F5AB 🖫 处于 loaded 状态（Issue #277）
if (typeof document !== 'undefined' && document.fonts?.load) {
  document.fonts.load("16px 'Corral Symbols'", '🖫').catch(() => {});
  if (nativeCapabilities.platform === 'windows') {
    // 首个网格要按真正画出来的字体量字宽。
    for (const weight of [400, 700]) {
      document.fonts.load(`${weight} 16px 'Corral Cells'`, '中│').catch(() => {});
      document.fonts.load(`${weight} 16px 'Corral Mono'`, 'x').catch(() => {});
    }
  }
}

export class TerminalView {
  /**
   * @param {HTMLElement} container 已有确定尺寸的挂载容器
   * @param {Object}   [opts]
   * @param {(rows:number, cols:number) => void} [opts.onResize]         几何变了（已 debounce）
   * @param {() => void}                         [opts.onHistoryBoundary] 视口滚到顶 / 顶部继续上滚
   * @param {(data:string) => void}               [opts.onData]            xterm 编好的按键字节
   * @param {(payload:string) => void}            [opts.onDirectory]       OSC 7 原文，每次收到都调用
   * @param {(data:string) => void}               [opts.onBinary]          xterm 原始二进制事件（X10 鼠标）

   * @param {number}   [opts.scrollback=0]  本地回滚行数。默认 0：历史唯一事实来源是协议
   *                                        scrollback 帧（UI-SPEC §6.2）
   * @param {number}   [opts.fontSize=13]
   * @param {(info:{queuedBytes:number,maxPendingBytes:number}) => void} [opts.onWriteBackpressure]
   * @param {number}   [opts.maxPendingWriteBytes] 仅供单测缩小积压预算
   * @param {Function} [opts.TerminalCtor]  仅供单测注入 FakeTerminal；生产走 @xterm/xterm
   * @param {boolean} [opts.hideCursor=false] 隐藏远端停靠的硬件游标（Cursor TUI）
   */
  constructor(container, opts = {}) {
    const {
      onResize, onHistoryBoundary, onData, onBinary, onDirectory, onWriteBackpressure,
      onPaste, onCtrlV, onForceTextPaste, onCopyError,
      scrollback = 0, fontSize = 13, fontFamily = 'ui-monospace, SF Mono, Menlo, monospace',
      maxPendingWriteBytes = MAX_PENDING_WRITE_BYTES,
      hideCursor = false, TerminalCtor = Terminal,
    } = opts;
    this.container = container;
    this.traceRef = opts.traceRef ?? null;
    this._writeSequence = 0;
    this._parsedSequence = 0;
    this._inputEchoPending = false;
    this.onResize = onResize || (() => {});
    this.onHistoryBoundary = onHistoryBoundary || (() => {});
    this.onData = onData || (() => {});
    this.onBinary = onBinary || (() => {});
    this.onWriteBackpressure = onWriteBackpressure || (() => {});
    this.onPaste = onPaste || (() => {});
    this.onCtrlV = onCtrlV || (() => {});
    this.onForceTextPaste = onForceTextPaste || (() => {});
    this.onCopyError = onCopyError || (() => {});
    this.maxPendingWriteBytes = Number.isInteger(maxPendingWriteBytes) && maxPendingWriteBytes > 0
      ? maxPendingWriteBytes : MAX_PENDING_WRITE_BYTES;

    this.fontSize = fontSize;
    this.fontFamily = fontFamily;
    // xterm's own factor; the DOM renderer's row height is set by _useFixedRows.
    this.lineHeight = terminalLineHeight(nativeCapabilities.platform);
    this.hideCursor = hideCursor === true;
    this._customTheme = Boolean(opts.theme);
    const initialCols = opts.initialCols || (opts.cols ?? null);
    const initialRows = opts.initialRows || (opts.rows ?? null);
    this.initialCols = initialCols;
    this.initialRows = initialRows;
    this._cellMetrics = opts.cellMetrics || null;
    this._disableWebgl = opts.disableWebgl ?? false;
    this._webglImporter = opts.webglImporter || undefined;
    this._renderSleeping = opts.renderSleep === true;
    this._onFirstPaint = opts.onFirstPaint || null;
    this._firstPaintRendered = false;

    const theme = resolveTerminalTheme(opts);
    this.term = new TerminalCtor({
      cols: initialCols || 80,
      rows: initialRows || 24,
      scrollback,
      fontSize,
      fontFamily: terminalFontFamily(fontFamily),
      lineHeight: this.lineHeight,
      customGlyphs: true,
      cursorBlink: false,
      cursorStyle: 'block',
      cursorInactiveStyle: this.hideCursor ? 'none' : 'outline',
      convertEol: false,
      // 输入走 onData → 协议。远程 delta 负责回显，xterm 不本地 echo。
      disableStdin: false,
      allowProposedApi: true,
      // xterm uses Option on macOS and Shift elsewhere to select in mouse mode.
      macOptionClickForcesSelection: true,
      theme,
      minimumContrastRatio: terminalMinimumContrastRatio(detectDarkMode(opts)),
    });
    this._lastDims = null;
    this._lastScrollLine = null;
    this._resizeTimer = null;
    this._gridTimer = null;
    this._hasFit = false;
    this._pendingCols = null;
    this._pendingRows = null;
    this._lastWheelAt = -Infinity;
    this._disposed = false;
    this._hasPainted = false;
    this._fixedGrid = null;
    this._writeQueue = [];
    this._writeHead = 0;
    this._queuedWriteBytes = 0;
    this._writeInFlight = false;
    this._writeScheduled = false;
    this._writeScheduleKind = null;
    this._writeHandle = null;
    this._recovering = false;
    this._cursorAnchor = null;
    this._anchorObservers = null;
    this._pasteListener = null;
    this._csiDisposables = null;

    this.term._terminalView = this;
    this.term._renderSleeping = this._renderSleeping;

    if (onDirectory) {
      this.term.parser?.registerOscHandler?.(7, (payload) => { onDirectory(payload); return true; });
    }

    // 运行期硬锁守卫：彻底防御 DECSET ?12h 与 DECSCUSR 转义序列动态激活光标闪烁，杜绝 WebGL 600ms 定时器死灰复燃
    this._lockCursorBlink();

    // 应用终端快捷键统一由 term.attachCustomKeyEventHandler 守护（裁决 §5.1）
    if (typeof this.term.attachCustomKeyEventHandler === 'function') {
      const isWindows = nativeCapabilities.platform === 'windows';
      this.term.attachCustomKeyEventHandler((event) => {
        // Composition 期间放行，避免一次手势在 keydown/keypress/keyup 重复执行
        if (event.isComposing || event.keyCode === 229) return true;
        if (event.type !== 'keydown') return true;

        // Copy through xterm's native `copy` event while the key gesture is
        // still active. This avoids Web Clipboard permission/focus failures.
        if (isWindows && (isCtrlC(event) || isCtrlShiftC(event))) {
          const selection = this.term.hasSelection?.() ? this.term.getSelection() : '';
          if (selection || event.shiftKey) {
            event.preventDefault?.();
            event.stopPropagation?.();
            if (selection) {
              try {
                if (!this.term.element?.ownerDocument?.execCommand('copy')) this.onCopyError();
              } catch {
                this.onCopyError();
              }
            }
            return false;
          }
          // Empty Ctrl+C remains xterm's normal ETX/PTY interrupt.
        }

        // 2. Windows Ctrl+Shift+V: 强制纯文本粘贴
        if (isWindows && isCtrlShiftV(event)) {
          // The browser would add its own paste event to the same key press.
          event.preventDefault?.();
          event.stopPropagation?.();
          this.onForceTextPaste();
          return false;
        }

        // 3. macOS Ctrl+V: 图片专用快捷键
        if (!isWindows && isCtrlV(event)) {
          this.onCtrlV();
          return false;
        }

        // 4. Windows Ctrl+V / macOS Cmd+V: 放行系统原生生成 paste 事件到 textarea，不被 xterm 编码为 0x16
        if ((isWindows && isCtrlV(event)) || (!isWindows && isCmdV(event))) {
          return false;
        }

        return true;
      });
    }
  }

  /** 挂载进容器并做一次 fit。 */
  open() {
    this.term.open(this.container);
    this._installSelectionGesture();
    this._useFixedRows();
    this._keepAsleep();
    if (this._renderSleeping) {
      // Opening queued a first frame: drop it, and draw once when first shown.
      this.pauseRendering();
      const renderService = this.term._core?._renderService;
      if (renderService) renderService._needsFullRefresh = true;
    }
    this._traceRenderDisposable = this.term.onRender?.(({ start, end }) => {
      this._markFirstPaint();
      if (isGeomTraceEnabled()) {
        geomTrace('render', { ref: this.traceRef, write_seq: this._parsedSequence,
          rows: this.term.rows, cols: this.term.cols, start_row: start, end_row: end });
      }
    });
    if (this.hideCursor) {
      this.term.write(HIDE_CURSOR);
      this._cursorMoveDisposable = this.term.onCursorMove?.(() => this._syncCursorAnchor());
      this._renderDisposable = this.term.onRender?.(() => this._syncCursorAnchor());
    }
    this._dataDisposable = this.term.onData((data) => {
      if (isGeomTraceEnabled()) geomTrace('input', { ref: this.traceRef, units: data.length });
      if (nativeCapabilities.platform === 'macos') this._inputEchoPending = true;
      this.onData(data);
    });
    // xterm emits X10 mouse reports through onBinary; each code unit is one raw byte.
    this._binaryDisposable = this.term.onBinary
      ? this.term.onBinary((data) => this.onBinary(data))
      : null;
    this._scrollDisposable = this.term.onScroll((line) => {
      if (line <= 0 && this._lastScrollLine > 0) this.onHistoryBoundary();
      this._lastScrollLine = line;
    });
    if (typeof window !== 'undefined' && window.matchMedia && !this._customTheme) {
      this._themeMql = window.matchMedia('(prefers-color-scheme: dark)');
      // The app's data-theme wins over the OS: a forced light or dark theme must survive an OS change.
      this._themeListener = () => this.setDark(detectDarkMode());
      this._themeMql.addEventListener?.('change', this._themeListener);
    }
    // 单一 textarea 唯一 paste 接缝（裁决 §5.2）
    const textarea = this.term.textarea;
    const isTestMode = import.meta.env?.VITE_TERMINAL_TEST_HOOKS === '1' || (typeof window !== 'undefined' && Boolean(window.__CORRAL_TEST_HOOKS__));
    if (isTestMode && textarea) {
      window.__CORRAL_TEST_HOOKS__ ??= {};
      window.__CORRAL_TEST_HOOKS__.terminals ??= new Set();
      window.__CORRAL_TEST_HOOKS__.terminals.add(this.term);
      window.__CORRAL_TEST_HOOKS__.activeViews ??= new Set();
      window.__CORRAL_TEST_HOOKS__.activeViews.add(this);
      this._testFocus = () => {
        window.__CORRAL_TEST_HOOKS__ ??= {};
        window.__CORRAL_TEST_HOOKS__.activeTerminal = this.term;
      };
      textarea.addEventListener('focus', this._testFocus);
      if (textarea.ownerDocument?.activeElement === textarea) this._testFocus();
    }
    if (textarea?.addEventListener) {
      this._pasteListener = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.onPaste(ev);
      };
      textarea.addEventListener('paste', this._pasteListener, true);
    }
    if (this.initialCols && this.initialRows && !this._hasFit) {
      this._hasFit = true;
      const cell = this._cell();
      this.lastFit = {
        container_width_px: this.container.clientWidth || 0,
        container_height_px: this.container.clientHeight || 0,
        cell_width_px: cell.w,
        derived_cols: this.initialCols,
        derived_rows: this.initialRows,
      };
      this._commitGrid(this.initialCols, this.initialRows, { reportDelay: false });
    } else {
      this.fit();
    }
    if (this.hideCursor) {
      this._syncCursorAnchor();
      const textarea = this.term.textarea;
      if (textarea?.addEventListener) {
        const sync = () => this._syncCursorAnchor();
        this._compositionListeners = ['compositionstart', 'compositionupdate', 'input', 'compositionend'].map((type) => {
          textarea.addEventListener(type, sync);
          return { type, sync };
        });
      }
      this._observeCursorAnchor();
    }
    // WebGL 接上之后再给调用方开订阅，避免首帧 snapshot 写在 DOM 上、addon 一切换就空屏。
    this.readyWebgl = attachWebglRenderer(this.term, this._webglImporter, { disableWebgl: this._disableWebgl }).then((addon) => {
      this._webglAddon = addon;
      // addon 换渲染器后必须再 fit 一次：探针 T1 70x29 → T3 73x23。
      if (addon) this.fit({ immediate: true, force: true });
      if (addon && typeof document !== 'undefined' && document.fonts?.status === 'loaded') {
        try {
          if (typeof this.term.clearTextureAtlas === 'function') this.term.clearTextureAtlas();
          else addon.clearTextureAtlas?.();
          this.term.refresh?.(0, this.term.rows - 1);
        } catch {}
      }
      this._notifyRenderDiagnostics();
      return addon;
    });

    // 监听 Web 字体加载完成：强制清理 WebGL 纹理图集缓存并重绘，防止首帧未命中字体时将豆腐块永久缓存在 Texture Atlas 中
    if (typeof document !== 'undefined' && document.fonts) {
      const handleFontsLoaded = (load) => {
        if (this._disposed || !this.term) return;
        forgetMeasurementsBefore(load);
        try {
          if (typeof this.term.clearTextureAtlas === 'function') {
            this.term.clearTextureAtlas();
          } else if (typeof this._webglAddon?.clearTextureAtlas === 'function') {
            this._webglAddon.clearTextureAtlas();
          }
          // A cell or glyph measured before its local font was ready has the fallback's width.
          if (this._remeasure) {
            this._remeasure();
            this.fit({ immediate: true });
          }
          this.term.refresh?.(0, this.term.rows - 1);
        } catch {}
      };

      // Without a graphics addon, fonts already loaded when it opened were measured and drawn right.
      const { ready } = document.fonts;
      const settled = document.fonts.status === 'loaded';
      ready?.then(() => { if (!settled || this._webglAddon) handleFontsLoaded(ready); }).catch(() => {});
      document.fonts.addEventListener?.('loadingdone', handleFontsLoaded);
      this._fontLoadingListener = handleFontsLoaded;
    }
  }

  /**
   * DOM 渲染器的行高改为统一行高：整数个物理像素，只随字号与显示密度变。
   * xterm 自己取“字体自带高度 × 倍率”，倍率又不得小于 1，压不到比字体自带高度更矮；它的所有
   * 尺寸变化（字体、字号、缩放、行列）都经过 _updateDimensions，在它之后改写即可。WebGL 不走这里。
   */
  _useFixedRows() {
    const core = this.term._core;
    const renderer = core?._renderService?._renderer?.value;
    if (!renderer?._rowElements || typeof renderer._updateDimensions !== 'function') return;
    // xterm writes the same dimensions rule on every resize; each write would rebuild the stylesheet.
    const sheet = renderer._dimensionsStyleElement;
    if (sheet) {
      let css = sheet.textContent;
      Object.defineProperty(sheet, 'textContent', {
        configurable: true,
        get: () => css,
        set: (value) => {
          if (value === css) return;
          css = value;
          sheet.replaceChildren(value);
        },
      });
    }
    const update = renderer._updateDimensions;
    renderer._updateDimensions = () => {
      update.call(renderer);
      const density = displayDensity();
      const row = terminalRowPixels(this.fontSize, density);
      const { css, device } = renderer.dimensions;
      device.cell.height = row;
      device.canvas.height = row * this.term.rows;
      css.cell.height = row / density;
      css.canvas.height = device.canvas.height / density;
      for (const el of renderer._rowElements) {
        el.style.height = `${css.cell.height}px`;
        el.style.lineHeight = `${css.cell.height}px`;
        // 字母下伸与框线可越出一个物理像素，不被本行裁掉。
        el.style.overflow = 'clip';
        el.style.overflowClipMargin = `${1 / density}px`;
      }
      renderer._screenElement.style.height = `${css.canvas.height}px`;
      const line = terminalTextLineHeight({ fontFamily: this.term.options.fontFamily, fontSize: this.fontSize, density });
      renderer._rowContainer.style.setProperty('--terminal-text-line', line ? `${line}px` : 'inherit');
    };
    this._remeasure = () => {
      core._charSizeService?.measure?.();
      renderer.handleCharSizeChanged(); // also drops the glyph widths xterm cached
    };
    renderer.handleCharSizeChanged();
    core._renderService._fireOnCanvasResize?.();
    // Registered after xterm's own handler, so the new density's cells are already in place.
    this._dprDisposable = core._coreBrowserService?.onDprChange?.(() => this.fit({ immediate: true, force: true }));
  }

  /**
   * 按容器像素重算 rows/cols。首帧立刻落到格子并上报订阅；之后 120ms 内的抖动只记目标，
   * 落定后再 term.resize + 上报。否则频繁切列会把旧 snapshot 按过渡宽度本地 reflow，
   * 回到原几何时 daemon resize 还是 no-op（不补快照），错乱就钉死。
   * 调用方刚读过容器尺寸时用 `width` / `height` 传入，不再读一次布局。
   * `force` 只用于字体/渲染器或显式手动重排；常驻 pane 恢复时相同容器尺寸必须静默。
   */
  isFitCurrent(size = this._measure()) {
    return Boolean(size && this.lastFit
      && Math.abs(this.lastFit.container_width_px - size.w) <= 1
      && Math.abs(this.lastFit.container_height_px - size.h) <= 1
      && this.lastFit.derived_cols === size.cols
      && this.lastFit.derived_rows === size.rows);
  }

  /** The host's size and the grid that fits it, or null while there is none. */
  _measure(w = this.container?.clientWidth, h = this.container?.clientHeight) {
    if (this._disposed || !this.container?.isConnected || !w || !h) return null;
    const cell = this._cell();
    return { w, h, cellWidth: cell.w, cols: wholeCells(w, cell.w), rows: wholeCells(h, cell.h) };
  }

  /**
   * D1: while a stage divider is held the grid is frozen — no fit commits, so the live
   * buffer is never reset or resized by a preview (or by a fit queued before the press).
   * Releasing returns whether a fit was held back, so the caller can re-fit.
   */
  holdGrid(held) {
    if (held) {
      if (this._gridTimer) {
        clearTimeout(this._gridTimer);
        this._gridTimer = null;
        this._gridDeferred = true;
      }
      this._gridHeld = true;
      return false;
    }
    const deferred = this._gridDeferred === true;
    this._gridHeld = false;
    this._gridDeferred = false;
    return deferred;
  }

  fit({ immediate = false, sync = false, force = false, width, height } = {}) {
    const el = this.container;
    if (this._disposed || !el || !el.isConnected) return;
    if (this._gridHeld) {
      this._gridDeferred = true;
      return;
    }
    const measured = this._measure(width, height);
    if (!measured) return;
    const { w, h, cellWidth, cols: derivedCols, rows: derivedRows } = measured;
    if (!force && this.isFitCurrent(measured)) return;
    this.lastFit = {
      container_width_px: w,
      container_height_px: h,
      cell_width_px: cellWidth,
      derived_cols: derivedCols,
      derived_rows: derivedRows,
    };
    if (isGeomTraceEnabled()) geomTrace('fit', { ref: this.traceRef, rows: derivedRows, cols: derivedCols, immediate, sync });
    const cols = this._fixedGrid ? this._fixedGrid.cols : derivedCols;
    const rows = this._fixedGrid ? this._fixedGrid.rows : derivedRows;
    this._pendingCols = cols;
    this._pendingRows = rows;
    if (!this._hasFit || immediate) {
      const initialFit = !this._hasFit;
      this._hasFit = true;
      if (sync) {
        clearTimeout(this._gridTimer);
        clearTimeout(this._resizeTimer);
        this._gridTimer = null;
        this._resizeTimer = null;
      }
      // The first settled grid is the subscription handshake; do not make it
      // wait for the resize debounce. `immediate` is reserved for renderer
      // changes and keeps the normal post-initial debounce semantics, unless sync is requested.
      const reportDelay = sync ? false : !initialFit;
      this._commitGrid(cols, rows, { reportDelay });
      return;
    }
    if (cols === this.term.cols && rows === this.term.rows) {
      clearTimeout(this._gridTimer);
      this._gridTimer = null;
      return;
    }
    clearTimeout(this._gridTimer);
    clearTimeout(this._resizeTimer);
    this._gridTimer = setTimeout(() => {
      this._gridTimer = null;
      if (this._disposed) return;
      if (this._gridHeld) {
        this._gridDeferred = true;
        return;
      }
      this._commitGrid(this._pendingCols, this._pendingRows, { reportDelay: false });
    }, GRID_DEBOUNCE_MS);
  }

  setFixedGrid(grid, { sync = true } = {}) {
    if (grid && Number.isInteger(grid.cols) && Number.isInteger(grid.rows)) {
      this._fixedGrid = { cols: grid.cols, rows: grid.rows };
      if (sync) {
        clearTimeout(this._gridTimer);
        clearTimeout(this._resizeTimer);
        this._gridTimer = null;
        this._resizeTimer = null;
      }
      this._commitGrid(grid.cols, grid.rows, { reportDelay: !sync });
    } else {
      this._fixedGrid = null;
    }
  }

  clearFixedGrid() {
    this._fixedGrid = null;
  }

  /**
   * Observers (each CSI hook returns false; xterm handles the sequence as usual):
   * - per buffer, a count of parsed output that positions the cursor (any net move, plus the
   *   explicit positioning CSIs, which may land back on the same cell within one write), so a cut
   *   wrapped line's saved cursor never outlives a move;
   * - ED (CSI Ps J) and DECSED (CSI ? Ps J), run just before xterm erases: each kept tail cell of
   *   a cut line, at the place it would have wrapped to, dies when the erase reaches that place
   *   (DECSED spares protected cells). Ranges as xterm 6: 0 = cursor to end, 1 = start to cursor,
   *   2 = every row; 3 only removes scrollback lines, which can never match a kept line again.
   *   It also clears those rows' wrap flags as xterm does. Erased cells on the line's own rows are
   *   simply blank now (see rowHolds). Kept rows it cuts off from their line become lines of their
   *   own on the rows they wrapped to, when the erase leaves those rows empty.
   */
  _watchWrapped() {
    const { term } = this;
    const watch = { moves: { normal: 0, alternate: 0 } };
    const moved = () => {
      watch.moves[term.buffer.active.type]++;
      return false;
    };
    const erase = (selective) => (params) => {
      const ps = typeof params[0] === 'number' ? params[0] : 0;
      const stash = this._wrapStash;
      if (!stash || ps > 2) return false;
      const b = term.buffer.active;
      const x = Math.min(b.cursorX, term.cols - 1);
      const y = Math.min(b.cursorY, term.rows - 1);
      // Viewport row/col the erase reaches, and rows whose wrap flag it clears (as xterm 6 does);
      // rows below the screen count as below the cursor.
      const hit = (r, c) => r >= 0 && (ps === 2 || (ps === 0 ? r > y || (r === y && c >= x) : r < y || (r === y && c <= x)));
      const unwraps = (r) => r >= 0 && (ps === 2 || (ps === 0 ? r > y || (r === y && x === 0)
        : r <= y || (r === y + 1 && x + 1 >= term.cols)));
      // A row cell this erase leaves standing (content outside its reach, or DECSED-protected).
      const stands = (line, r, c) => line.hasContent(c) && !(hit(r, c) && !(selective && line.isProtected(c)));
      for (let i = 0; i < b.length; i++) {
        const line = b.getLine(i)?._line;
        const kept = line && stash.get(line);
        if (kept?.lines[0] !== line) continue;
        const at = (n) => b.getLine(n)?._line;
        // Rewritten since it was cut (or its rows moved): nothing of it is kept any more.
        if (!settleKept(kept, i, at, stash)) continue;
        for (const t of kept.tail) {
          const r = i - b.baseY + t.r;
          if (!t.dead && !(selective && t.prot) && (hit(r, t.c) || (t.w === 2 && hit(r, t.c + 1)))) t.dead = true;
          if (unwraps(r)) kept.unwrapped.add(t.r);
        }
        // Cut off from the line, the kept rows are lines of their own, which xterm shows on the
        // rows they wrapped to: put what survives there, if this erase leaves those rows empty.
        if (!kept.tail.length || !kept.unwrapped.has(kept.tail[0].r)) continue;
        markOverwritten(kept, i, at);
        const rows = [...new Set(kept.tail.map((t) => t.r))];
        const real = rows.map((r) => b.getLine(i + r)?._line);
        const free = real.every((row, n) => row && row.length >= kept.laidCols
          && !Array.from({ length: row.length }, (_, c) => stands(row, i - b.baseY + rows[n], c)).some(Boolean));
        if (!free) continue;
        // Written over on that row since the cut, a cell is gone there even when this erase clears the write.
        for (const t of kept.tail) if (!t.dead && !t.over) b.getLine(i + t.r)._line.copyCellsFrom(t.s, t.x, t.c, t.w, false);
        real.forEach((row, n) => { row.isWrapped = !kept.unwrapped.has(rows[n]); });
        for (const own of kept.lines) stash.delete(own);
      }
      return false;
    };
    // EL / DECSEL / ECH on a row where kept cells would have wrapped to: first note any
    // write there since the cut (it may be erased back to blank now), then the cells this one
    // reaches (DECSEL sparing protected ones) can no longer be put back onto that row. An EL that
    // clears the row's wrap flag in xterm (to the end from column 0, or all of it) makes that row
    // a line of its own. On a row that already is one (see noteBelow), these edit only that line.
    const edit = (range, selective = false, unwraps = () => false) => (params) => {
      const stash = this._wrapStash;
      if (!stash) return false;
      const b = term.buffer.active;
      const at = (n) => b.getLine(n)?._line;
      const x = Math.min(b.cursorX, term.cols - 1);
      const y = Math.min(b.cursorY, term.rows - 1);
      const ps = typeof params[0] === 'number' ? params[0] : 0;
      const [from, to] = range(ps, x);
      for (let i = 0; i < b.length; i++) {
        const line = at(i);
        const kept = line && stash.get(line);
        if (kept?.lines[0] !== line || !kept.tail.length) continue;
        markOverwritten(kept, i, at);
        const r = y - (i - b.baseY);
        const below = kept.below?.get(r);
        if (below?.own) continue;
        for (const t of kept.tail) {
          if (t.r === r && t.c + t.w > from && t.c < to && !(selective && t.prot)) t.over = true;
        }
        if (below && unwraps(ps, x)) below.own = true;
      }
      return false;
    };
    const inLine = (ps, x) => [[x, term.cols], [0, x + 1], [0, term.cols]][ps] ?? [0, 0];
    const elUnwraps = (ps, x) => ps === 2 || (ps === 0 && x === 0);
    // DCH / ICH move the cells after the cursor on that row: the kept cells there move with them,
    // unless that row is a line of its own.
    const shift = (dir) => (params) => {
      const stash = this._wrapStash;
      if (!stash) return false;
      const b = term.buffer.active;
      const at = (i) => b.getLine(i)?._line;
      const x = Math.min(b.cursorX, term.cols - 1);
      const y = Math.min(b.cursorY, term.rows - 1);
      const n = Math.min((typeof params[0] === 'number' && params[0]) || 1, term.cols - x);
      for (let i = 0; i < b.length; i++) {
        const line = at(i);
        const kept = line && stash.get(line);
        if (kept?.lines[0] !== line || !kept.tail.length) continue;
        markOverwritten(kept, i, at);
        const r = y - (i - b.baseY);
        if (kept.tail.some((t) => t.r === r) && !kept.below?.get(r)?.own) shiftKeptRow(kept, r, x, n, dir);
      }
      return false;
    };
    watch.disposables = [
      term.onCursorMove?.(moved),
      term.parser?.registerCsiHandler?.({ final: 'K' }, edit(inLine, false, elUnwraps)),
      term.parser?.registerCsiHandler?.({ prefix: '?', final: 'K' }, edit(inLine, true, elUnwraps)),
      term.parser?.registerCsiHandler?.({ final: 'X' }, edit((n, x) => [x, x + (n || 1)])),
      term.parser?.registerCsiHandler?.({ final: 'P' }, shift(-1)),
      term.parser?.registerCsiHandler?.({ final: '@' }, shift(1)),
      ...[...'HfABCDEFGd`ae'].map((final) => term.parser?.registerCsiHandler?.({ final }, moved)),
      term.parser?.registerCsiHandler?.({ final: 'J' }, erase(false)),
      term.parser?.registerCsiHandler?.({ prefix: '?', final: 'J' }, erase(true)),
    ].filter(Boolean);
    return watch;
  }

  /**
   * D1/W4: the host owns reflow, so a column change never moves a row. xterm resizes with its
   * own reflow off (xterm 6 disables it for a winpty backend; restored right after). A wrapped
   * logical line (a row and its isWrapped continuations) is laid out again at the new width
   * inside its own rows (see relayWrapped: a live cursor in it moves with its cell, a cut tail
   * comes back on a wider grid); any other line is cut at the new width for good.
   */
  _resizeInPlace(cols, rows) {
    const { term } = this;
    const oldCols = term.cols;
    const stash = (this._wrapStash ??= new WeakMap());
    const watch = (this._wrapWatch ??= this._watchWrapped());
    const buffers = [term.buffer?.normal, term.buffer?.alternate].filter(Boolean);
    // Each buffer's cursor, by line and column, before xterm clamps it to the new width.
    const cursors = buffers.map((b) => ({ line: b.getLine(b.baseY + b.cursorY)?._line, x: b.cursorX }));
    // Written past the option setter where possible: its change event refreshes the screen and
    // rebuilds the renderer's stylesheet, twice per resize. xterm reads this option from here.
    const options = term._core?.optionsService?.rawOptions ?? term.options;
    const windowsPty = options?.windowsPty;
    if (options) options.windowsPty = { backend: 'winpty', buildNumber: 1 };
    try {
      term.resize(cols, rows);
    } finally {
      if (options) options.windowsPty = windowsPty;
    }
    buffers.forEach((buffer, b) => {
      const at = (y) => buffer.getLine(y)?._line;
      const cutLines = []; // [entry, top] of lines cut in this pass
      for (let y = 0; y < buffer.length;) {
        const start = y;
        // A cut line with live kept cells stays one line even where an erase cleared its rows'
        // wrap flags; otherwise the flags group the rows.
        const e = stash.get(at(y));
        const kept = e?.lines[0] === at(y) && keptUsable(e) && settleKept(e, y, at, stash) ? e : null;
        // Where an erase split the line's own rows, the earlier parts are lines of their own:
        // the kept entry covers only the last part, and the rows are read again.
        const cut = kept ? kept.lines.findLastIndex((line, i) => i > 0 && i < (kept.reserved ?? kept.lines.length)
          && !line.isWrapped) : -1;
        if (cut > 0) {
          for (const line of kept.lines.slice(0, cut)) stash.delete(line);
          kept.lines = kept.lines.slice(cut);
          kept.after = kept.after.slice(cut);
          for (const t of kept.tail) t.r -= cut;
          kept.unwrapped = new Set([...kept.unwrapped].map((r) => r - cut));
          if (kept.below) kept.below = new Map([...kept.below].map(([r, v]) => [r - cut, v]));
          if (kept.reserved !== undefined) kept.reserved -= cut;
          kept.cursor = null;
          continue;
        }
        if (kept) {
          markOverwritten(kept, start, at);
          absorbBelow(kept, start, at);
        }
        const group = kept ? [...kept.lines] : [at(y)];
        if (!kept) while (start + group.length < buffer.length && at(start + group.length)?.isWrapped) group.push(at(start + group.length));
        y += group.length;
        if (!group[0]) continue;
        if (group.length === 1 && !kept) {
          if (group[0].length > cols) group[0].resize(cols);
          continue;
        }
        const cr = cursors[b].line ? group.indexOf(cursors[b].line) : -1;
        const marks = { moves: watch.moves[buffer.type] };
        const moved = relayWrapped(group, oldCols, cols, stash, cr < 0 ? null : [cr, cursors[b].x], marks, kept);
        const made = stash.get(group[0]);
        if (made?.tail.length && made.lines[0] === group[0]) cutLines.push([made, start]);
        const raw = buffer._buffer;
        if (moved && raw) {
          raw.y = Math.min(rows - 1, Math.max(0, start + moved[0] - raw.ybase));
          raw.x = moved[1];
        }
      }
      // Only now are the rows below each cut line at their final cells.
      for (const [entry, top] of cutLines) noteBelow(entry, top, at);
    });
  }

  _commitGrid(cols, rows, { reportDelay = true } = {}) {
    if (isGeomTraceEnabled()) geomTrace('grid_commit', { ref: this.traceRef, rows, cols, report_delay: reportDelay });
    if (cols !== this.term.cols || rows !== this.term.rows) {
      // D1/W4: a local size change keeps the painted rows. A host pane that really reflows
      // answers with a snapshot that replaces the screen; one already at this grid answers
      // nothing, and its untouched rows must stay.
      if (cols !== this.term.cols) this._resizeInPlace(cols, rows);
      else this.term.resize(cols, rows);
      if (reportDelay) this._report();
      else {
        this._lastDims = `${rows}x${cols}`;
        this.onResize(rows, cols);
      }
    } else if (this._lastDims == null) {
      if (reportDelay) this._report();
      else {
        this._lastDims = `${rows}x${cols}`;
        this.onResize(rows, cols);
      }
    }
  }

  _cancelWriteSchedule() {
    if (!this._writeScheduled) return;
    if (this._writeScheduleKind === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._writeHandle);
    }
    this._writeScheduled = false;
    this._writeScheduleKind = null;
    this._writeHandle = null;
  }

  _scheduleWrite() {
    if (this._disposed || this._recovering || this._writeScheduled || this._writeInFlight
        || this._writeHead === this._writeQueue.length) return;
    this._writeScheduled = true;
    const run = () => {
      if (!this._writeScheduled) return;
      this._writeScheduled = false;
      this._writeScheduleKind = null;
      this._writeHandle = null;
      this._flushWrites();
    };
    // xterm already expedites parsing after user input. Do not hold that echo
    // for another animation frame; all other output keeps bounded batching.
    if (this._inputEchoPending) {
      this._inputEchoPending = false;
      run();
    } else if (typeof requestAnimationFrame === 'function') {
      this._writeScheduleKind = 'raf';
      this._writeHandle = requestAnimationFrame(run);
    } else if (typeof queueMicrotask === 'function') {
      this._writeScheduleKind = 'microtask';
      queueMicrotask(run);
    } else {
      this._writeScheduleKind = 'microtask';
      Promise.resolve().then(run);
    }
  }

  _triggerWriteRecovery() {
    if (this._recovering) return;
    const queuedBytes = this._queuedWriteBytes;
    this._cancelWriteSchedule();
    this._writeQueue.length = 0;
    this._writeHead = 0;
    this._queuedWriteBytes = 0;
    this._recovering = true;
    this.onWriteBackpressure({ queuedBytes, maxPendingBytes: this.maxPendingWriteBytes });
  }

  _write(kind, data) {
    this._writeInFlight = true;
    const writeSequence = ++this._writeSequence;
    if (isGeomTraceEnabled()) geomTrace('parse_start', { ref: this.traceRef, kind, write_seq: writeSequence });
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      this._parsedSequence = writeSequence;
      if (isGeomTraceEnabled()) geomTrace('parse_done', { ref: this.traceRef, kind, write_seq: writeSequence });
      this._writeInFlight = false;
      if (!this._disposed && !this._recovering) this._scheduleWrite();
    };
    try {
      if (kind === 'snapshot') {
        // xterm still holding an earlier write would draw it after a reset made now: reset behind it.
        if (this._parsedSequence < writeSequence - 1) this.term.write('', () => this.term.reset());
        else this.term.reset();
        this._hasPainted = true;
      }
      // 游标与写流零拷贝优化（MVP Phase M2）：
      // snapshot 清屏重构时保持单次原子写入 withHiddenCursor（保证光标在首绘前即处于隐藏态）；
      // 高频 delta 追加写入时直接引用传递 data 并追加静态常量 HIDE_CURSOR，保全游标语义同时杜绝高频流式逐帧全量内存拷贝。
      if (this.hideCursor && kind === 'snapshot') {
        this.term.write(withHiddenCursor(data), () => {
          done();
          this._markFirstPaint();
        });
      } else if (this.hideCursor) {
        this.term.write(data);
        this.term.write(HIDE_CURSOR, done);
      } else {
        this.term.write(data, () => {
          done();
          if (kind === 'snapshot') {
            this._markFirstPaint();
          }
        });
      }
    } catch (error) {
      done();
      throw error;
    }
  }

  _flushWrites() {
    if (this._disposed || this._recovering || this._writeInFlight) return;
    const first = this._writeQueue[this._writeHead];
    if (!first) return;

    let data;
    const kind = first.kind;
    if (kind === 'snapshot') {
      this._writeQueue[this._writeHead] = null;
      this._writeHead += 1;
      this._queuedWriteBytes -= first.data.byteLength;
      data = first.data;
    } else {
      const chunks = [];
      let total = 0;
      while (this._writeQueue[this._writeHead]?.kind === 'delta') {
        const item = this._writeQueue[this._writeHead];
        this._writeQueue[this._writeHead] = null;
        this._writeHead += 1;
        chunks.push(item.data);
        total += item.data.byteLength;
        this._queuedWriteBytes -= item.data.byteLength;
      }
      if (chunks.length === 1) data = chunks[0];
      else {
        data = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          data.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
    }
    if (this._writeHead === this._writeQueue.length) {
      this._writeQueue.length = 0;
      this._writeHead = 0;
    }
    this._write(kind, data);
  }

  /** Keep Cursor's IME composition view on its software follow-up prompt. */
  _syncCursorAnchor() {
    if (!this.hideCursor || this._disposed || this._renderSleeping) return;
    const buffer = this.term.buffer?.active;
    const getLine = buffer?.getLine?.bind(buffer);
    if (!getLine) return;
    let anchor = null;
    const ydisp = Number.isInteger(buffer.ydisp) ? buffer.ydisp : 0;
    for (let row = 0; row < this.term.rows; row += 1) {
      const line = getLine(ydisp + row);
      const text = line?.translateToString?.(false) || '';
      const match = FOLLOW_UP_RE.exec(text);
      if (match) {
        const charIndex = match.index + match[0].indexOf('Add a follow-up');
        anchor = { row, col: this._lineColumn(line, charIndex) };
        break;
      }
    }
    // Once the placeholder has been replaced with user text, retain its row and
    // move the IME anchor to the end of that same follow-up line.
    if (!anchor && this._cursorAnchor) {
      const row = this._cursorAnchor.row;
      const line = getLine(ydisp + row);
      const text = line?.translateToString?.(false) || '';
      if (FOLLOW_UP_PREFIX_RE.test(text)) {
        anchor = { row, col: this._lineColumn(line, text.length) };
      }
    }
    if (!anchor) return;
    this._cursorAnchor = anchor;
    const cell = this._cell();
    const left = anchor.col * cell.w;
    const top = anchor.row * cell.h;
    const textarea = this.term.textarea;
    if (textarea?.style) {
      textarea.style.left = `${left}px`;
      textarea.style.top = `${top}px`;
      textarea.style.width = `${cell.w}px`;
      textarea.style.height = `${cell.h}px`;
      textarea.style.lineHeight = `${cell.h}px`;
      textarea.style.zIndex = '-5';
    }
    const composition = this.term.element?.querySelector?.('.composition-view');
    if (composition?.style) {
      composition.style.left = `${left}px`;
      composition.style.top = `${top}px`;
      composition.style.height = `${cell.h}px`;
      composition.style.lineHeight = `${cell.h}px`;
    }
  }

  /** Reapply the anchor after xterm's internal composition/style mutation. */
  _observeCursorAnchor() {
    const Observer = globalThis.MutationObserver;
    if (typeof Observer !== 'function') return;
    const elements = [
      this.term.textarea,
      this.term.element?.querySelector?.('.composition-view'),
    ].filter(Boolean);
    this._anchorObservers = elements.map((element) => {
      const observer = new Observer(() => this._syncCursorAnchor());
      observer.observe(element, { attributes: true, attributeFilter: ['style'] });
      return observer;
    });
  }

  /**
   * 锁死当前激活的 decPrivateModes.cursorBlink 属性为只读 false。
   */
  _lockDecPrivateModes() {
    const decModes = this.term?._core?.coreService?.decPrivateModes;
    if (!decModes) return;
    if (typeof Object.getOwnPropertyDescriptor(decModes, 'cursorBlink')?.get === 'function') return;
    try {
      Object.defineProperty(decModes, 'cursorBlink', {
        get: () => false,
        set: () => {},
        configurable: true,
        enumerable: true,
      });
    } catch {}
  }

  /**
   * 运行期硬锁守卫：彻底防御外部进程/shell通过转义序列（DECSCUSR / DECSET 12）重新激活光标闪烁。
   * 防止 @xterm/addon-webgl 内部激活 600ms CursorBlinkStateManager 定时重绘导致 GPU 空转。
   * 并在 xterm / coreService 发生 reset 时（如首帧快照 writeSnapshot），对新生成的 decPrivateModes 持续生效。
   */
  _lockCursorBlink() {
    const term = this.term;
    if (!term) return;

    // 1. 锁死 options.cursorBlink 读写
    try {
      if (term.options) {
        Object.defineProperty(term.options, 'cursorBlink', {
          get: () => false,
          set: () => {},
          configurable: true,
          enumerable: true,
        });
      }
    } catch {}

    // 2. 锁死 optionsService.options.cursorBlink 读写
    const optsService = term._core?.optionsService;
    if (optsService?.options) {
      try {
        Object.defineProperty(optsService.options, 'cursorBlink', {
          get: () => false,
          set: () => {},
          configurable: true,
          enumerable: true,
        });
      } catch {}
    }

    // 3. 拦截 CoreService 与 term 自身的 reset，在重置生成新 decPrivateModes 时重新安装属性锁
    const coreService = term._core?.coreService;
    if (coreService && typeof coreService.reset === 'function') {
      const origCoreReset = coreService.reset.bind(coreService);
      coreService.reset = () => {
        origCoreReset();
        this._lockDecPrivateModes();
      };
    }
    if (typeof term.reset === 'function') {
      const origReset = term.reset.bind(term);
      term.reset = () => {
        origReset();
        this._lockDecPrivateModes();
      };
    }

    // 4. 初次锁定当前 decPrivateModes
    this._lockDecPrivateModes();

    // 5. 注册 CSI 处理器：动态读取当前激活的 decPrivateModes，精确解析 DECSCUSR 参数（规避重置后闭包失效）
    if (term.parser?.registerCsiHandler) {
      const d1 = term.parser.registerCsiHandler({ intermediates: ' ', final: 'q' }, (params) => {
        const decModes = term._core?.coreService?.decPrivateModes;
        if (decModes) this._lockDecPrivateModes();
        const param = params.length === 0 ? 1 : params[0];
        if (param === 0) {
          if (decModes) decModes.cursorStyle = undefined;
        } else if (param === 1 || param === 2) {
          if (decModes) decModes.cursorStyle = 'block';
        } else if (param === 3 || param === 4) {
          if (decModes) decModes.cursorStyle = 'underline';
        } else if (param === 5 || param === 6) {
          if (decModes) decModes.cursorStyle = 'bar';
        }
        return true;
      });
      const d2 = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
        if (params.length === 1 && params[0] === 12) {
          return true; // 拦截单一 DECSET 12 序列
        }
        return false;
      });
      this._csiDisposables = [d1, d2].filter(Boolean);
    }
  }

  /** Convert a string offset to xterm cell columns so CJK input remains aligned. */
  _lineColumn(line, charIndex) {
    if (!line?.getCell) return charIndex;
    let col = 0;
    let index = 0;
    while (index < charIndex && col < this.term.cols) {
      const cell = line.getCell(col);
      if (!cell) break;
      const chars = cell.getChars?.() || '';
      index += chars.length || 1;
      col += Math.max(1, cell.getWidth?.() || 1);
    }
    return Math.min(this.term.cols, col);
  }

  /** 全屏快照：清屏重建；只为裸 LF 补隐含 CR，同步原子写入，⛔ 不 trim、不按行拆。 */
  writeSnapshot(u8) {
    const data = withImplicitCr(u8);
    this._recovering = false;
    this._cancelWriteSchedule();
    this._writeQueue.length = 0;
    this._writeHead = 0;
    this._queuedWriteBytes = 0;
    this._writeInFlight = false;
    this._write('snapshot', data);
  }

  /** 增量：在浏览器帧内合并并以 xterm write callback 单飞。 */
  writeDelta(u8) {
    if (this._disposed || this._recovering) return false;
    const data = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8 || []);
    if (data.byteLength === 0) return true;
    if (this._queuedWriteBytes + data.byteLength > this.maxPendingWriteBytes) {
      this._triggerWriteRecovery();
      return false;
    }
    this._writeQueue.push({ kind: 'delta', data });
    this._queuedWriteBytes += data.byteLength;
    this._scheduleWrite();
    return true;
  }

  /**
   * 宿主捕获阶段拦下的滚轮，每个事件调用一次：普通屏、未开鼠标报告、本地回滚已到顶时继续上滚
   * 就是「要更早历史」。只发这个信号，远端滚动由调用方照旧处理。
   * @returns {boolean} 本次是否发出了信号
   */
  handleHistoryWheel(deltaY) {
    if (this._disposed || !(deltaY < 0)) return false;
    const buf = this.term.buffer?.active;
    if (buf?.type === 'alternate' || buf?.viewportY > 0) return false;
    if ((this.term.modes?.mouseTrackingMode ?? 'none') !== 'none') return false;
    const now = Date.now();
    if (now - this._lastWheelAt < WHEEL_THROTTLE_MS) return false;
    this._lastWheelAt = now;
    this.onHistoryBoundary();
    return true;
  }

  clear() {
    this._cancelWriteSchedule();
    this._writeQueue.length = 0;
    this._writeHead = 0;
    this._queuedWriteBytes = 0;
    this._recovering = false;
    this.term.reset();
    if (this.hideCursor) this.term.write(HIDE_CURSOR);
  }

  focus() {
    if (import.meta.env?.VITE_TERMINAL_TEST_HOOKS === '1') this._testFocus?.();
    try { this.term.focus(); } catch { /* 已 dispose */ }
  }

  blur() { try { this.term.blur(); } catch { /* 已 dispose */ } }

  scrollToBottom() { this.term.scrollToBottom(); }

  setTheme(theme) {
    if (this.term && this.term.options) {
      this.term.options.theme = theme;
    }
  }

  setDark(isDark) {
    this.setTheme(isDark ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME);
    if (this.term?.options) this.term.options.minimumContrastRatio = terminalMinimumContrastRatio(isDark);
  }

  /**
   * 动态更新终端字体与字号，并即时重新 fit 计算行列（Issue #193）。
   * @param {Object} [opts]
   * @param {string} [opts.fontFamily]
   * @param {number} [opts.fontSize]
   */
  updateFont({ fontFamily, fontSize } = {}) {
    if (this._disposed || !this.term?.options) return;
    let changed = false;
    if (typeof fontFamily === 'string' && fontFamily.trim()) {
      const trimmed = fontFamily.trim();
      if (this.fontFamily !== trimmed) {
        this.fontFamily = trimmed;
        this.term.options.fontFamily = terminalFontFamily(trimmed);
        changed = true;
      }
    }
    if (fontSize !== undefined && fontSize !== null) {
      const clamped = Math.min(24, Math.max(10, Number(fontSize) || 13));
      if (this.fontSize !== clamped || this.term.options.fontSize !== clamped) {
        this.fontSize = clamped; // read by _useFixedRows while the option change is applied
        this.term.options.fontSize = clamped;
        changed = true;
      }
    }
    if (changed) {
      this._cellMetrics = null;
      this.fit({ immediate: true, sync: true, force: true });
    }
  }

  get isRenderSleeping() {
    return this._renderSleeping;
  }

  /**
   * xterm's own IntersectionObserver un-pauses a terminal whose box is on screen, and a hidden pane
   * keeps its box. While asleep, only resumeRendering may start drawing again.
   */
  _keepAsleep() {
    const renderService = this.term._core?._renderService;
    const handle = renderService?._handleIntersectionChange;
    if (typeof handle !== 'function') return;
    renderService._handleIntersectionChange = (entry) => {
      if (!this._renderSleeping) handle.call(renderService, entry);
    };
    // xterm redraws every row on a selection refresh (each scroll asks for one) without checking
    // its pause. While asleep, keep only the state; the first frame after resuming draws it.
    const select = renderService.handleSelectionChanged;
    const state = renderService._selectionState;
    if (typeof select !== 'function' || !state) return;
    renderService.handleSelectionChanged = (start, end, columnSelectMode) => {
      if (!this._renderSleeping) {
        select.call(renderService, start, end, columnSelectMode);
        return;
      }
      if (start || state.start) renderService._needsSelectionRefresh = true;
      Object.assign(state, { start, end, columnSelectMode });
      renderService._needsFullRefresh = true;
    };
  }

  /**
   * 即时暂停 WebGL GPU 绘制提交循环（MVP Phase M2）：
   * 挂起 xterm 的 _renderService 绘制提交循环，取消排队的 rAF 回调，跳过游标 DOM 扫描，彻底消除后台 GPU 空转。
   */
  pauseRendering() {
    this._renderSleeping = true;
    if (this.term) this.term._renderSleeping = true;
    const renderService = this.term?._core?._renderService;
    if (renderService) {
      renderService._isPaused = true;
      const debouncer = renderService._renderDebouncer;
      if (debouncer?._animationFrame) {
        const win = debouncer._coreBrowserService?.window || globalThis.window || globalThis;
        try { win.cancelAnimationFrame?.(debouncer._animationFrame); } catch {}
        debouncer._animationFrame = undefined;
      }
      // The rows that frame was to draw would go out with xterm's next one, hidden or not: draw them on resume.
      if (debouncer?._rowStart !== undefined) {
        debouncer._rowStart = undefined;
        debouncer._rowEnd = undefined;
        renderService._needsFullRefresh = true;
      }
      if (renderService._animationFrame) {
        const win = renderService._coreBrowserService?.window || globalThis.window || globalThis;
        try { win.cancelAnimationFrame?.(renderService._animationFrame); } catch {}
        renderService._animationFrame = undefined;
      }
    }
  }

  /**
   * 即时唤醒 WebGL GPU 绘制提交循环（MVP Phase M2）：
   * 恢复 _renderService 绘制提交；若休眠期间积累了新输出，在常驻画布上触发一次原子增量 refresh(0, rows - 1)；
   * 若休眠期间画面静止则零额外重绘零提交。
   */
  resumeRendering() {
    if (!this._renderSleeping) return;
    this._renderSleeping = false;
    if (this.term) this.term._renderSleeping = false;
    const renderService = this.term?._core?._renderService;
    if (renderService) {
      renderService._isPaused = false;
      const charSize = renderService._charSizeService;
      if (charSize?.hasValidSize === false) charSize.measure?.();
      renderService._pausedResizeTask?.flush?.();
      if (renderService._needsFullRefresh) {
        renderService._needsFullRefresh = false;
        const endRow = Math.max(0, (this.term.rows || 1) - 1);
        this.term.refresh?.(0, endRow);
        // Hidden rows are stale. xterm draws on the next frame, which can be one frame after the
        // pane shows: draw now instead.
        const debouncer = renderService._renderDebouncer;
        if (debouncer?._animationFrame && typeof debouncer._innerRefresh === 'function') {
          const win = debouncer._coreBrowserService?.window || globalThis.window || globalThis;
          win.cancelAnimationFrame?.(debouncer._animationFrame);
          debouncer._innerRefresh();
        }
      }
    }
    this._syncCursorAnchor();
  }

  /**
   * 后台窗格渲染休眠状态机（MVP Phase M2）：
   * - 休眠（sleeping=true）：WebGL Canvas 与几何位置 100% 常驻保留，数据流照常解析写入 term.buffer，
   *   仅挂起 xterm 的 _renderService GPU 绘制提交循环与游标扫描，彻底消除后台 35%~60% GPU 空转；
   * - 唤醒（sleeping=false）：恢复 _renderService 绘制提交；若休眠期间有新数据到达（_needsFullRefresh），
   *   触发一次原子增量 refresh(0, rows - 1) 在常驻画布上呈现最新状态；若画面静止无变化则零重绘零提交！
   * @param {boolean} sleeping
   */
  setRenderSleep(sleeping) {
    if (sleeping) this.pauseRendering();
    else this.resumeRendering();
  }

  /**
   * A left drag selects text here and copies it on release, also while the program tracks the
   * mouse. The program then gets a plain click once it is released, and a whole drag only when
   * Alt is held at the press.
   */
  _installSelectionGesture() {
    const core = this.term._core;
    const selection = core?._selectionService;
    const mouse = core?.coreMouseService;
    if (!selection?.handleMouseDown || !mouse?.triggerMouseEvent) return;
    const forProgram = (ev) => ev.altKey && !ev.shiftKey;

    const shouldForceSelection = selection.shouldForceSelection.bind(selection);
    selection.shouldForceSelection = (ev) => (ev.button === 0 ? !forProgram(ev) : shouldForceSelection(ev));

    // Alt only says who gets a left drag; the program sees the drag without it.
    const triggerMouseEvent = mouse.triggerMouseEvent.bind(mouse);
    mouse.triggerMouseEvent = (e) => triggerMouseEvent(e.button === 0 ? { ...e, alt: false } : e);

    const handleMouseDown = selection.handleMouseDown.bind(selection);
    selection.handleMouseDown = (down) => {
      if (down.button !== 0) { handleMouseDown(down); return; }
      this._endPress?.();
      const tracked = (this.term.modes?.mouseTrackingMode ?? 'none') !== 'none';
      if (tracked && forProgram(down)) { this.term.clearSelection(); return; }

      // Selection is off while the program tracks the mouse. Forcing it there would also stop the
      // event, and the pane would not become the current one.
      if (tracked) selection._enabled = true;
      handleMouseDown(down);
      if (tracked) selection._enabled = false;
      const model = selection._model;
      // Double and triple clicks belong to a tracking program; a first Shift press has nothing to extend.
      if (tracked || !model.selectionStart) selection._handleSingleClick(down);
      this._followPress(down, tracked);
    };
  }

  /** Follow one left press until its release: keep its start on the pressed text, then copy or click. */
  _followPress(down, tracked) {
    const core = this.term._core;
    const selection = core._selectionService;
    const model = selection._model;
    const doc = this.term.element.ownerDocument;
    const cell = core._mouseService.getMouseReportCoords(down, core.screenElement);
    let start = model.selectionStart && [...model.selectionStart];
    let startLength = model.selectionStartLength;
    let buffer = core.buffer;
    let dragged = false;
    let pointer = down;
    let writeClipboard = null;
    const asking = setTimeout(() => { writeClipboard = askClipboard(); }, CLIPBOARD_ASK_MS);

    // Output may move or clear xterm's selection at any time: set it again from the press.
    const extend = () => {
      if (!dragged || !start) return;
      model.selectionStart = [...start];
      model.selectionStartLength = startLength;
      selection._handleMouseMove({ clientX: pointer.clientX, clientY: pointer.clientY, stopImmediatePropagation() {} });
      selection.refresh(); // the start may have moved under an unchanged end
    };
    const track = (ev) => {
      pointer = ev;
      dragged ||= Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) > DRAG_SLOP_PX;
      extend();
    };
    const onMove = (ev) => {
      // The system took the mouse and the release never came: this press is over.
      if (ev.buttons === 0) { this._endPress(); selection._removeMouseDownListeners(); return; }
      ev.stopPropagation();
      track(ev);
    };
    const onUp = (ev) => {
      if (ev.button !== 0) return;
      this._endPress();
      track(ev);
      if (!dragged && tracked && !down.shiftKey && cell) {
        for (const action of [MOUSE_DOWN, MOUSE_UP]) {
          core.coreMouseService.triggerMouseEvent({ ...cell, button: 0, action, ctrl: down.ctrlKey, alt: false, shift: false });
        }
      }
      const text = this.term.getSelection();
      if (text.trim()) this._copyOnRelease(text, writeClipboard);
    };
    // The live terminal keeps no scrollback, so a scroll moves the text of its region up one row.
    const scrolled = core._bufferService.onScroll(() => {
      if (core.buffer !== buffer) { buffer = core.buffer; return; } // another screen, not a scroll
      if (!start || start[1] < buffer.scrollTop || start[1] > buffer.scrollBottom) return;
      if (start[1] > buffer.scrollTop) { start[1] -= 1; return; }
      // The pressed line is gone: start from the earliest one left.
      if (!down.altKey) start[0] = 0;
      startLength = 0;
    });
    const parsed = this.term.onWriteParsed(extend);

    doc.addEventListener('mousemove', onMove, true);
    doc.addEventListener('mouseup', onUp, true);
    this._endPress = () => {
      this._endPress = null;
      clearTimeout(asking);
      doc.removeEventListener('mousemove', onMove, true);
      doc.removeEventListener('mouseup', onUp, true);
      scrolled.dispose();
      parsed.dispose();
    };
  }

  _copyOnRelease(text, writeClipboard) {
    try {
      if (this.term.element.ownerDocument.execCommand('copy')) return;
    } catch { /* same as a refusal */ }
    // The browser refuses the command after a long drag; the write asked for during it still works.
    (writeClipboard || askClipboard())(text).catch(() => { if (!this._disposed) this.onCopyError(); });
  }

  dispose() {
    this._disposed = true;
    this._endPress?.();
    if (typeof window !== 'undefined' && window.__CORRAL_TEST_HOOKS__?.activeViews) {
      window.__CORRAL_TEST_HOOKS__.activeViews.delete(this);
      this._notifyRenderDiagnostics();
    }
    if (import.meta.env?.VITE_TERMINAL_TEST_HOOKS === '1' && this._testFocus) {
      window.__CORRAL_TEST_HOOKS__?.terminals?.delete(this.term);
      this.term.textarea?.removeEventListener('focus', this._testFocus);
      if (window.__CORRAL_TEST_HOOKS__?.activeTerminal === this.term) {
        delete window.__CORRAL_TEST_HOOKS__.activeTerminal;
      }
      this._testFocus = null;
    }
    this._cancelWriteSchedule();
    this._writeQueue.length = 0;
    this._writeHead = 0;
    this._queuedWriteBytes = 0;
    clearTimeout(this._resizeTimer);
    clearTimeout(this._gridTimer);
    try { this._webglAddon?.dispose(); } catch { /* already gone */ }
    this._webglAddon = null;
    if (this._themeMql && this._themeListener) {
      this._themeMql.removeEventListener?.('change', this._themeListener);
      this._themeMql = null;
      this._themeListener = null;
    }
    if (this._dataDisposable) this._dataDisposable.dispose();
    if (this._binaryDisposable) this._binaryDisposable.dispose();
    if (this._scrollDisposable) this._scrollDisposable.dispose();
    if (this._cursorMoveDisposable) this._cursorMoveDisposable.dispose();
    if (this._renderDisposable) this._renderDisposable.dispose();
    this._traceRenderDisposable?.dispose();
    this._dprDisposable?.dispose();
    if (this._pasteListener && this.term.textarea?.removeEventListener) {
      this.term.textarea.removeEventListener('paste', this._pasteListener, true);
      this._pasteListener = null;
    }
    const textarea = this.term.textarea;
    for (const listener of this._compositionListeners || []) {
      textarea?.removeEventListener?.(listener.type, listener.sync);
    }
    this._compositionListeners = null;
    for (const observer of this._anchorObservers || []) observer.disconnect();
    this._anchorObservers = null;
    if (this._fontLoadingListener && typeof document !== 'undefined' && document.fonts?.removeEventListener) {
      document.fonts.removeEventListener('loadingdone', this._fontLoadingListener);
      this._fontLoadingListener = null;
    }
    for (const d of this._csiDisposables || []) d?.dispose?.();
    this._csiDisposables = null;
    for (const d of this._wrapWatch?.disposables || []) d?.dispose?.();
    this._wrapWatch = null;
    try { this.term.dispose(); } catch { /* 已 dispose */ }
  }

  get rows() { return this.term.rows; }
  get cols() { return this.term.cols; }

  get rendererType() {
    const canvas = (this.term?.element || this.container)?.querySelector?.('.xterm-screen canvas');
    const canvasOk = canvas ? (canvas.getBoundingClientRect?.()?.width ?? 2) >= 2 : false;
    return Boolean(this._webglAddon && (webglSurfaceOk(this.term) || canvasOk)) ? 'webgl' : 'dom';
  }

  get canvasCount() {
    const root = this.term?.element || this.container;
    return root?.querySelectorAll?.('.xterm-screen canvas')?.length ?? 0;
  }

  /**
   * 仅当终端已被 open() 挂载到 DOM 中、且实际完成文字屏幕绘制时，才判定为 true。
   * 未调用 open() 或容器已脱离 DOM 的实例，绝对不可报告 firstPaintRendered（防假绿）。
   */
  get isFirstPaintRendered() {
    const hasScreenElement = Boolean(this.term?.element && this.term.element.isConnected);
    return Boolean(hasScreenElement && this._firstPaintRendered);
  }

  _markFirstPaint() {
    if (this._disposed) return;
    const hasScreenElement = Boolean(this.term?.element && this.term.element.isConnected);
    if (!hasScreenElement) return;

    if (!this._firstPaintRendered && this._hasPainted) {
      this._firstPaintRendered = true;
      this._onFirstPaint?.({
        ref: this.traceRef,
        renderer: this.rendererType,
        canvasCount: this.canvasCount,
        cols: this.cols,
        rows: this.rows,
      });
      this._notifyRenderDiagnostics();
    }
  }

  _notifyRenderDiagnostics() {
    if (typeof window === 'undefined') return;
    const isTestMode = import.meta.env?.VITE_TERMINAL_TEST_HOOKS === '1' || Boolean(window.__CORRAL_TEST_HOOKS__);
    if (!isTestMode) return;

    window.__CORRAL_TEST_HOOKS__ ??= {};
    window.__CORRAL_TEST_HOOKS__.activeViews ??= new Set();

    // 只有未 dispose 且终端已打开（term.element 存在且挂载在 DOM 中）的实例才能驻留注册表
    if (!this._disposed && this.term?.element?.isConnected) {
      window.__CORRAL_TEST_HOOKS__.activeViews.add(this);
    } else {
      window.__CORRAL_TEST_HOOKS__.activeViews.delete(this);
    }

    const allViews = Array.from(window.__CORRAL_TEST_HOOKS__.activeViews).filter((v) => !v._disposed && Boolean(v.term?.element && v.term.element.isConnected));
    const panes = allViews.map((v) => ({
      ref: v.traceRef || '',
      ready: v.isFirstPaintRendered,
      rendered: v.isFirstPaintRendered,
      renderer: v.rendererType,
      canvasCount: v.canvasCount,
      cols: v.cols,
      rows: v.rows,
    }));
    const webglCount = panes.filter((p) => p.renderer === 'webgl').length;
    const diag = {
      firstPaintRendered: panes.length > 0 && panes.every((p) => p.rendered),
      activePanesCount: panes.length,
      activeRenderer: panes.length === 0 ? 'unknown' : (webglCount === panes.length ? 'webgl' : (webglCount === 0 ? 'dom' : 'mixed')),
      canvasCount: panes.reduce((acc, p) => acc + p.canvasCount, 0),
      cols: panes[0]?.cols ?? 0,
      rows: panes[0]?.rows ?? 0,
      panes,
    };
    window.__CORRAL_TEST_HOOKS__.renderDiagnostics = diag;
    window.__CORRAL_TEST_HOOKS__.getRenderDiagnostics = () => diag;
    try {
      window.dispatchEvent(new CustomEvent('corral:terminal-render', { detail: diag }));
    } catch {}
  }

  _report() {
    const dims = `${this.term.rows}x${this.term.cols}`;
    if (dims === this._lastDims) return;
    this._lastDims = dims;
    clearTimeout(this._resizeTimer);
    // 服务端对每次真 reflow 都补一帧 snapshot；拖窗口时不合并会闪烁重画。
    this._resizeTimer = setTimeout(() => {
      if (!this._disposed) this.onResize(this.term.rows, this.term.cols);
    }, 120);
  }

  /** Read the renderer's computed cell size without measuring DOM or caching across renderers. */
  _cell() {
    if (this._cellMetrics) return this._cellMetrics;
    // xterm 6 exposes exact WebGL advances here; screen width is rounded as a whole.
    const cell = this.term._core?._renderService?.dimensions?.css?.cell;
    if (cell?.width > 0 && cell?.height > 0) return { w: cell.width, h: cell.height };
    const metrics = getFontMetrics({
      fontFamily: this.term.options?.fontFamily || this.fontFamily,
      fontSize: this.fontSize,
    });
    return { w: metrics.cellWidth, h: metrics.cellHeight };
  }
}

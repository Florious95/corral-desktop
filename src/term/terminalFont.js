/*
 * 终端字体栈：正文字体 → 等宽兜底 → 符号字体。设置里的“正在使用”、预览与终端共用这里的规则，
 * 否则界面说的字体和画出来的字体会不一样。
 */
import { nativeCapabilities } from '../core/nativeCapabilities.js';

const SYMBOL_FONTS = new Set([
  'corral symbols', 'symbols nerd font mono', 'symbols nerd font',
  'apple symbols', 'apple color emoji', 'segoe ui symbol', 'segoe ui emoji',
]);
/** 后备链里只为补图标的 Nerd 字体；用户把它写在第一位时才是正文字体。 */
const NERD_FALLBACKS = new Set([
  'jetbrainsmono nerd font mono', 'jetbrainsmono nfm', 'jetbrainsmono nerd font', 'jetbrainsmono nf',
]);
const GENERIC_FONTS = new Set([
  'monospace', 'ui-monospace', 'serif', 'sans-serif', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-rounded', 'cursive', 'fantasy', 'math', 'emoji',
]);

export const fontName = (family) => String(family || '').trim().replace(/["']/g, '').trim();

/** @returns {{text: string[], symbols: string[]}} 栈里能当正文的字体，与只补符号的字体（保留原写法） */
export function splitFontStack(stack) {
  const families = String(stack || '').split(',').map((f) => f.trim()).filter(Boolean);
  const text = [];
  const symbols = [];
  families.forEach((family, i) => {
    const name = fontName(family).toLowerCase();
    if (!name || GENERIC_FONTS.has(name)) return;
    if (SYMBOL_FONTS.has(name) || (i > 0 && NERD_FALLBACKS.has(name))) symbols.push(family);
    else text.push(family);
  });
  return { text, symbols };
}

const NERD_CHAIN = '"Corral Symbols", "Symbols Nerd Font Mono", "Symbols Nerd Font", "JetBrainsMono Nerd Font Mono", "JetBrainsMono NFM", "JetBrainsMono Nerd Font", "JetBrainsMono NF"';

// Keep the chosen text font; strip any generic monospace suffix so symbol & Nerd Fonts can cascade before generic monospace (Issue #277).
export function terminalFontFamily(family) {
  if (nativeCapabilities.platform === 'windows') {
    // "Corral Cells" 只含汉字、全角标点与框线（tokens.css），须排在正文字体之前；
    // "Corral Mono" 须排在 Segoe UI Symbol 之前，后者自带变宽字母。
    const { text, symbols } = splitFontStack(family);
    return [
      '"Corral Cells"', ...text, '"Corral Mono"', ...symbols,
      NERD_CHAIN, '"Segoe UI Symbol", "Segoe UI Emoji", "Apple Symbols"', 'monospace',
    ].join(', ');
  }
  const cleanFamily = (family || '').replace(/(?:,\s*)?\bmonospace\b\s*$/i, '').trim();
  return `${cleanFamily ? `${cleanFamily}, ` : ''}${NERD_CHAIN}, "Apple Symbols", "Apple Color Emoji", "Segoe UI Symbol", monospace`;
}

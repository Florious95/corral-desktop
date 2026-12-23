import { fontName, splitFontStack } from '../term/terminalFont.js';

const SAMPLE = 'mmmmmmmmmmlliWQ@#0123456789';
const FALLBACKS = ['monospace', 'serif', 'sans-serif'];

/**
 * 本机是否装有这款字体。document.fonts.check 对没装的字体也会答“是”，所以量同一段文字：
 * 三种后备下只要有一种宽度与后备本身不同，画字的就是这款字体。
 * @returns {boolean|null} null：环境不能量字，无从判断
 */
export function isFontInstalled(name) {
  const family = fontName(name);
  if (!family) return false;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    const width = (font) => {
      ctx.font = `72px ${font}`;
      return ctx.measureText(SAMPLE).width;
    };
    const bare = FALLBACKS.map(width);
    if (!bare.every((w) => w > 0)) return null;
    return FALLBACKS.some((fallback, i) => width(`"${family}", ${fallback}`) !== bare[i]);
  } catch {
    return null;
  }
}

/** 字体栈里第一款已安装的正文字体；一款都没有时为 null。 */
export function resolveActualFont(stack, isInstalled = isFontInstalled) {
  const hit = splitFontStack(stack).text.find((family) => isInstalled(fontName(family)) === true);
  return hit ? fontName(hit) : null;
}

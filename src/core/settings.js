/**
 * 全局设置与持久化管理器（UI-SPEC 设置中心）。
 * 针对 Issue #193（终端字体与字号）和 Issue #195（目录跟踪）提供可靠持久化。
 */

export const DEFAULT_FONT_FAMILY =
  'Cascadia Code, Consolas, Fira Code, JetBrains Mono, Menlo, Monaco, "Corral Symbols", "Symbols Nerd Font Mono", "Symbols Nerd Font", "JetBrainsMono Nerd Font Mono", "JetBrainsMono NFM", "Apple Symbols", "Segoe UI Symbol", monospace';
export const DEFAULT_FONT_SIZE = 13;
export const DEFAULT_DIRECTORY_TRACKING = false;
export const DEFAULT_THEME_MODE = 'system';

// Keep a distinct installed-font fallback for every preset.
// Generic monospace is placed at the end of the full symbol fallback chain (Issue #277),
// so symbol & Nerd Fonts are not prematurely intercepted.
export const TERMINAL_FONT_FAMILIES = Object.freeze([
  'Cascadia Code, Consolas',
  'JetBrains Mono, "Andale Mono", Menlo, "Lucida Console"',
  'Fira Code, Monaco, "Courier New"',
  'Menlo, "Segoe UI Mono"',
  'Consolas, "Andale Mono"',
  'Courier New',
]);

export const DEFAULT_SETTINGS = Object.freeze({
  'terminal.fontFamily': DEFAULT_FONT_FAMILY,
  'terminal.fontSize': DEFAULT_FONT_SIZE,
  directoryTracking: false,
  themeMode: DEFAULT_THEME_MODE,
  agentOpenMode: 'terminal',
});

/** How a new Agent opens: 'gui', or 'terminal' for anything else. */
const openModeOf = (value) => (value === 'gui' ? 'gui' : 'terminal');

/**
 * 将终端字号严格限制在 10px ~ 24px 之间
 */
export function clampFontSize(size) {
  const num = typeof size === 'number' ? size : parseInt(size, 10);
  if (Number.isNaN(num)) return DEFAULT_FONT_SIZE;
  return Math.min(24, Math.max(10, num));
}

/**
 * 加载当前设置
 */
export function loadSettings() {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_SETTINGS };
  }
  const fontFamily = localStorage.getItem('terminal.fontFamily') || DEFAULT_FONT_FAMILY;
  const rawSize = localStorage.getItem('terminal.fontSize');
  const fontSize = rawSize ? clampFontSize(rawSize) : DEFAULT_FONT_SIZE;
  const rawTrack = localStorage.getItem('directoryTracking');
  const directoryTracking = rawTrack !== null ? rawTrack === 'true' : false;
  const rawTheme = localStorage.getItem('themeMode');
  const themeMode = (rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'system')
    ? rawTheme : DEFAULT_THEME_MODE;

  return {
    'terminal.fontFamily': fontFamily,
    'terminal.fontSize': fontSize,
    directoryTracking,
    themeMode,
    agentOpenMode: openModeOf(localStorage.getItem('agentOpenMode')),
  };
}

/** 保存失败的原因，只有这三句，不带英文错误串。 */
export function saveFailureReason(error) {
  const name = error?.name;
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') return '存储空间已满';
  if (name === 'SecurityError' || name === 'NotAllowedError' || name === 'InvalidAccessError') return '没有写入权限';
  return '无法写入本机存储';
}

function normalizeSetting(key, value) {
  if (key === 'terminal.fontSize') return clampFontSize(value);
  if (key === 'terminal.fontFamily') return String(value || DEFAULT_FONT_FAMILY);
  if (key === 'directoryTracking') return Boolean(value);
  if (key === 'agentOpenMode') return openModeOf(value);
  return (value === 'light' || value === 'dark' || value === 'system') ? value : DEFAULT_THEME_MODE;
}

/**
 * 持久化保存单项设置，返回实际存下的值。没有存储、写入抛错或读回不符时抛出错误。
 */
export function saveSetting(key, value) {
  if (!(key in DEFAULT_SETTINGS)) return value;
  const stored = normalizeSetting(key, value);
  localStorage.setItem(key, String(stored));
  if (localStorage.getItem(key) !== String(stored)) throw new Error('setting not stored');
  return stored;
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DARK_TERMINAL_THEME, LIGHT_TERMINAL_THEME, resolveTerminalTheme } from '../src/term/theme.js';
import { TerminalView } from '../src/term/TerminalView.js';

function hexToRgb(hex) {
  const clean = hex.replace(/^#/, '');
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance([r, g, b]) {
  const [rs, gs, bs] = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

function contrastRatio(hex1, hex2) {
  const l1 = relativeLuminance(hexToRgb(hex1));
  const l2 = relativeLuminance(hexToRgb(hex2));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('Dark terminal theme strictly satisfies WCAG AA (>= 4.5:1) on WSL dark base #0f1115', () => {
  const bg = DARK_TERMINAL_THEME.background;
  assert.equal(bg, '#0f1115', 'Background must match WSL dark terminal base');

  const checkContrast = (name, hex) => {
    const ratio = contrastRatio(hex, bg);
    assert.ok(
      ratio >= 4.5,
      `Color ${name} (${hex}) contrast ratio ${ratio.toFixed(2)}:1 must be >= 4.5:1 against ${bg}`,
    );
  };

  // 检查主要前景色和光标
  checkContrast('foreground', DARK_TERMINAL_THEME.foreground);
  checkContrast('cursor', DARK_TERMINAL_THEME.cursor);

  // 检查 ANSI 16 色中所有可读文本前景色
  const textColors = [
    ['red', DARK_TERMINAL_THEME.red],
    ['green', DARK_TERMINAL_THEME.green],
    ['yellow', DARK_TERMINAL_THEME.yellow],
    ['blue', DARK_TERMINAL_THEME.blue],
    ['magenta', DARK_TERMINAL_THEME.magenta],
    ['cyan', DARK_TERMINAL_THEME.cyan],
    ['white', DARK_TERMINAL_THEME.white],
    ['brightBlack', DARK_TERMINAL_THEME.brightBlack],
    ['brightRed', DARK_TERMINAL_THEME.brightRed],
    ['brightGreen', DARK_TERMINAL_THEME.brightGreen],
    ['brightYellow', DARK_TERMINAL_THEME.brightYellow],
    ['brightBlue', DARK_TERMINAL_THEME.brightBlue],
    ['brightMagenta', DARK_TERMINAL_THEME.brightMagenta],
    ['brightCyan', DARK_TERMINAL_THEME.brightCyan],
    ['brightWhite', DARK_TERMINAL_THEME.brightWhite],
  ];

  for (const [name, hex] of textColors) {
    checkContrast(name, hex);
  }
});

test('resolveTerminalTheme selects correct theme based on options', () => {
  const darkTheme = resolveTerminalTheme({ dark: true });
  assert.equal(darkTheme.background, '#0f1115');
  assert.equal(darkTheme.foreground, '#D5DCE6');

  const lightTheme = resolveTerminalTheme({ dark: false });
  assert.equal(lightTheme.background, '#fbfaf8');
  assert.equal(lightTheme.foreground, '#3a3835');

  const customTheme = resolveTerminalTheme({ dark: true, theme: { cursor: '#ff0000' } });
  assert.equal(customTheme.background, '#0f1115');
  assert.equal(customTheme.cursor, '#ff0000');
});

test('TerminalView supports setDark and dynamic theme updates', () => {
  class FakeTerminal {
    constructor(opts) {
      this.options = { theme: opts.theme };
      this.cols = 80;
      this.rows = 24;
    }
    open() {}
    dispose() {}
  }

  const container = { addEventListener() {}, removeEventListener() {} };
  const view = new TerminalView(container, {
    TerminalCtor: FakeTerminal,
    dark: false,
  });

  assert.equal(view.term.options.theme.background, '#fbfaf8');

  // 动态切换到暗色主题
  view.setDark(true);
  assert.equal(view.term.options.theme.background, '#0f1115');
  assert.equal(view.term.options.theme.foreground, '#D5DCE6');

  // 动态切回亮色主题
  view.setDark(false);
  assert.equal(view.term.options.theme.background, '#fbfaf8');
  assert.equal(view.term.options.theme.foreground, '#3a3835');
});

test('light mode raises too-faint foregrounds like CorralNative: minimumContrastRatio 4.5 light, 1 dark, live', () => {
  // Dark-themed CLIs paint ANSI 37 or 256-color 231 on the light stage; unraised, both vanish.
  assert.equal(contrastRatio(LIGHT_TERMINAL_THEME.white, LIGHT_TERMINAL_THEME.background), 1);
  assert.ok(contrastRatio('#ffffff', LIGHT_TERMINAL_THEME.background) < 1.05);

  class FakeTerminal {
    constructor(opts) {
      this.options = { theme: opts.theme, minimumContrastRatio: opts.minimumContrastRatio };
      this.cols = 80;
      this.rows = 24;
    }
    open() {}
    dispose() {}
  }
  const container = { addEventListener() {}, removeEventListener() {} };
  const light = new TerminalView(container, { TerminalCtor: FakeTerminal, dark: false });
  const dark = new TerminalView(container, { TerminalCtor: FakeTerminal, dark: true });
  assert.equal(light.term.options.minimumContrastRatio, 4.5);
  assert.equal(dark.term.options.minimumContrastRatio, 1);

  light.setDark(true);
  assert.deepEqual([light.term.options.theme.background, light.term.options.minimumContrastRatio], ['#0f1115', 1]);
  light.setDark(false);
  assert.deepEqual([light.term.options.theme.background, light.term.options.minimumContrastRatio], ['#fbfaf8', 4.5]);
});

test('an OS appearance change keeps a forced app theme (and its contrast) in the terminal', () => {
  const disposable = { dispose() {} };
  class FakeTerminal {
    constructor(opts) {
      this.options = { theme: opts.theme, minimumContrastRatio: opts.minimumContrastRatio };
      this.cols = 80;
      this.rows = 24;
    }
    open() {}
    onData() { return disposable; }
    onScroll() { return disposable; }
    dispose() {}
  }
  const listeners = [];
  const mql = { matches: false, addEventListener: (_, fn) => listeners.push(fn), removeEventListener() {} };
  let dataTheme = 'light';
  const saved = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { matchMedia: () => mql };
  globalThis.document = { documentElement: { getAttribute: () => dataTheme }, body: { classList: { contains: () => false } } };
  try {
    const view = new TerminalView({ addEventListener() {}, removeEventListener() {} }, { TerminalCtor: FakeTerminal });
    view.open();
    assert.equal(listeners.length, 1);
    // App forces light (data-theme stays light) while the OS turns dark.
    mql.matches = true;
    listeners[0]({ matches: true });
    assert.deepEqual([view.term.options.theme.background, view.term.options.minimumContrastRatio], ['#fbfaf8', 4.5]);
    // System mode: the app follows the OS by updating data-theme first.
    dataTheme = 'dark';
    listeners[0]({ matches: true });
    assert.deepEqual([view.term.options.theme.background, view.term.options.minimumContrastRatio], ['#0f1115', 1]);
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
  }
});

import { useState, useEffect, useMemo, useRef } from 'react';
import {
  DEFAULT_FONT_FAMILY,
  DEFAULT_FONT_SIZE,
  DEFAULT_DIRECTORY_TRACKING,
  TERMINAL_FONT_FAMILIES,
  DEFAULT_THEME_MODE,
  DEFAULT_SETTINGS,
  clampFontSize,
  saveSetting,
  saveFailureReason,
} from '../../core/settings.js';
import { fontName, splitFontStack, terminalFontFamily } from '../../term/terminalFont.js';
import { isFontInstalled as checkFont, resolveActualFont } from '../../lib/fontAvailability.js';
import { SunIcon, MoonIcon, MonitorIcon } from '../../lib/icons.jsx';
import './chrome.css';

const COMMON_FONTS = TERMINAL_FONT_FAMILIES;
const primaryFont = (font) => font.split(',')[0].trim().replace(/["']/g, '').toLowerCase();

const SAVED_MS = 2000;

/** 实际画字的是哪一款；无法量字时不下结论。 */
function actualFontNote(stack, isFontInstalled) {
  const [first] = splitFontStack(stack).text.map(fontName);
  if (isFontInstalled(first || 'Consolas') === null) return '';
  const actual = resolveActualFont(stack, isFontInstalled);
  const using = `正在使用 ${actual ?? '系统等宽字体'}`;
  return !first || actual === first ? using : `${first} 未安装，${using}`;
}

/** 设置即时生效；数字输入保留未完成的中间态，失焦 / Enter 才夹逼。 */
export default function SettingsDialog({
  open, settings, onUpdateSettings, onSaveFailed, onClose, isFontInstalled = checkFont,
}) {
  const dialogRef = useRef(null);
  const [fontFamily, setFontFamily] = useState(settings?.['terminal.fontFamily'] || DEFAULT_FONT_FAMILY);
  const [fontSize, setFontSize] = useState(settings?.['terminal.fontSize'] || DEFAULT_FONT_SIZE);
  const [fontSizeInput, setFontSizeInput] = useState(String(fontSize));
  const [directoryTracking, setDirectoryTracking] = useState(settings?.directoryTracking ?? DEFAULT_DIRECTORY_TRACKING);
  const [themeMode, setThemeMode] = useState(settings?.themeMode || DEFAULT_THEME_MODE);
  const [agentOpenMode, setAgentOpenMode] = useState(settings?.agentOpenMode ?? DEFAULT_SETTINGS.agentOpenMode);

  const [saved, setSaved] = useState({ status: 'idle', reason: '' });
  const [scrolled, setScrolled] = useState(false);
  const savedTimer = useRef(null);
  const storedRef = useRef(null); // 最近一次存上的值

  const showStored = () => {
    const stored = storedRef.current;
    setFontFamily(stored['terminal.fontFamily'] || DEFAULT_FONT_FAMILY);
    const size = stored['terminal.fontSize'] || DEFAULT_FONT_SIZE;
    setFontSize(size);
    setFontSizeInput(String(size));
    setDirectoryTracking(stored.directoryTracking ?? DEFAULT_DIRECTORY_TRACKING);
    setThemeMode(stored.themeMode || DEFAULT_THEME_MODE);
    setAgentOpenMode(stored.agentOpenMode ?? DEFAULT_SETTINGS.agentOpenMode);
  };

  useEffect(() => {
    if (!open) return;
    storedRef.current = { ...settings };
    showStored();
  }, [open, settings]);

  useEffect(() => {
    if (!open) return undefined;
    setSaved({ status: 'idle', reason: '' });
    setScrolled(false);
    return () => clearTimeout(savedTimer.current);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [open]);

  const missing = useMemo(
    () => (open ? COMMON_FONTS.map((font) => isFontInstalled(fontName(font.split(',')[0])) === false) : []),
    [open, isFontInstalled],
  );
  const fontNote = useMemo(
    () => (open ? actualFontNote(fontFamily || DEFAULT_FONT_FAMILY, isFontInstalled) : ''),
    [open, fontFamily, isFontInstalled],
  );

  if (!open) return null;

  const store = (key, value) => {
    clearTimeout(savedTimer.current);
    try {
      storedRef.current[key] = saveSetting(key, value);
    } catch (error) {
      const reason = saveFailureReason(error);
      showStored();
      setSaved({ status: 'failed', reason });
      onSaveFailed?.(reason);
      return;
    }
    setSaved({ status: 'saved', reason: '' });
    savedTimer.current = setTimeout(() => setSaved({ status: 'idle', reason: '' }), SAVED_MS);
    onUpdateSettings?.(key, value);
  };

  const handleFontFamilyChange = (value) => {
    setFontFamily(value);
    store('terminal.fontFamily', value);
  };

  const handleThemeModeChange = (mode) => {
    setThemeMode(mode);
    store('themeMode', mode);
  };

  const commitFontSize = (value = fontSizeInput) => {
    const size = clampFontSize(value);
    setFontSize(size);
    setFontSizeInput(String(size));
    if (size !== storedRef.current['terminal.fontSize']) store('terminal.fontSize', size); // 失焦不算改动
  };

  const handleFontSizeChange = (value) => {
    setFontSizeInput(value);
    const size = parseInt(value, 10);
    // “1”或空值仍可继续输入，不能提前变成 10 / 默认值。
    if (!Number.isNaN(size) && size >= 10 && size <= 24) {
      setFontSize(size);
      store('terminal.fontSize', size);
    }
  };

  const handleDialogKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === 'Tab') {
      const controls = dialogRef.current.querySelectorAll('button:not(:disabled), input:not(:disabled)');
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <>
      <div className="chr-scrim" onClick={onClose} />
      <div className="chr-dialog-pos">
        <div
          ref={dialogRef}
          className="chr-dialog settings-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-title"
          aria-describedby="settings-description"
          tabIndex={-1}
          onKeyDown={handleDialogKeyDown}
        >
          <header className={`settings-header${scrolled ? ' is-scrolled' : ''}`}>
            <div>
              <h2 id="settings-title">设置</h2>
              <p id="settings-description">微调终端外观，让工作区更顺手。</p>
            </div>
            <button type="button" className="chr-btn-reset settings-close" aria-label="关闭设置" onClick={onClose}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </header>

          <div className="settings-body" onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}>
            <section className="settings-section" aria-labelledby="settings-theme-title">
              <h3 className="settings-section-title" id="settings-theme-title">界面外观</h3>
              <div className="settings-card settings-theme-card">
                <div className="settings-field-heading">
                  <span id="settings-theme-label" className="settings-label">主题模式</span>
                  <span className="settings-hint">浅色、深色或跟随系统外观</span>
                </div>
                <div className="settings-theme-segmented" role="radiogroup" aria-labelledby="settings-theme-label">
                  <button
                    type="button"
                    role="radio"
                    className={`chr-btn-reset settings-segmented-btn${themeMode === 'light' ? ' is-active' : ''}`}
                    aria-checked={themeMode === 'light'}
                    onClick={() => handleThemeModeChange('light')}
                  >
                    <SunIcon size={14} strokeWidth={2} />
                    <span>浅色</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    className={`chr-btn-reset settings-segmented-btn${themeMode === 'dark' ? ' is-active' : ''}`}
                    aria-checked={themeMode === 'dark'}
                    onClick={() => handleThemeModeChange('dark')}
                  >
                    <MoonIcon size={14} strokeWidth={2} />
                    <span>深色</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    className={`chr-btn-reset settings-segmented-btn${themeMode === 'system' ? ' is-active' : ''}`}
                    aria-checked={themeMode === 'system'}
                    onClick={() => handleThemeModeChange('system')}
                  >
                    <MonitorIcon size={14} strokeWidth={2} />
                    <span>跟随系统</span>
                  </button>
                </div>
              </div>
            </section>

            <section className="settings-section" aria-labelledby="settings-typography-title">
              <h3 className="settings-section-title" id="settings-typography-title">终端外观</h3>
              <div className="settings-card">
                <div className="settings-field-heading">
                  <span id="settings-font-label" className="settings-label">字体</span>
                  <span className="settings-hint settings-font-note" title={fontNote || undefined}>{fontNote}</span>
                </div>
                <div className="settings-font-presets" role="group" aria-labelledby="settings-font-label">
                  {COMMON_FONTS.map((font, i) => (
                    <button
                      key={font}
                      type="button"
                      className={`chr-btn-reset settings-preset-btn${missing[i] ? ' is-missing' : ''}`}
                      style={missing[i] ? undefined : { fontFamily: font }}
                      aria-pressed={primaryFont(fontFamily || DEFAULT_FONT_FAMILY) === primaryFont(font)}
                      onClick={() => handleFontFamilyChange(font)}
                    >
                      {font.split(',')[0]}
                      {missing[i] && <span className="settings-preset-missing"> 未安装</span>}
                    </button>
                  ))}
                </div>
                <label className="settings-custom-label" htmlFor="setting-font-family">自定义字体栈</label>
                <input
                  id="setting-font-family"
                  name="terminal.fontFamily"
                  className="chr-input chr-setting-font-family"
                  aria-label="Terminal Font Family"
                  autoComplete="off"
                  value={fontFamily}
                  onChange={(event) => handleFontFamilyChange(event.target.value)}
                  placeholder="如 Menlo, Monaco, monospace"
                  spellCheck={false}
                />

                <div className="settings-size-field">
                  <div className="settings-field-heading">
                    <label className="settings-label" htmlFor="setting-font-size">字号</label>
                    <span className="settings-hint">10–24 px</span>
                  </div>
                  <div className="settings-font-size-row">
                    <input
                      type="range"
                      min="10"
                      max="24"
                      step="1"
                      className="settings-size-slider"
                      aria-label="终端字号滑块"
                      value={fontSize}
                      style={{ '--settings-range-progress': `${((fontSize - 10) / 14) * 100}%` }}
                      onChange={(event) => commitFontSize(event.target.value)}
                    />
                    <div className="settings-stepper">
                      <button type="button" className="chr-btn-reset settings-step" aria-label="减小字号" disabled={fontSize <= 10} onClick={() => commitFontSize(fontSize - 1)}>−</button>
                      <input
                        id="setting-font-size"
                        name="terminal.fontSize"
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoComplete="off"
                        className="chr-setting-font-size"
                        aria-label="Terminal Font Size"
                        value={fontSizeInput}
                        onChange={(event) => handleFontSizeChange(event.target.value.replace(/[^0-9]/g, ''))}
                        onBlur={() => commitFontSize()}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            commitFontSize();
                          } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                            event.preventDefault();
                            const size = parseInt(fontSizeInput || fontSize, 10);
                            commitFontSize((Number.isNaN(size) ? DEFAULT_FONT_SIZE : size) + (event.key === 'ArrowUp' ? 1 : -1));
                          }
                        }}
                      />
                      <span className="settings-unit">px</span>
                      <button type="button" className="chr-btn-reset settings-step" aria-label="增大字号" disabled={fontSize >= 24} onClick={() => commitFontSize(fontSize + 1)}>+</button>
                    </div>
                  </div>
                </div>

                <div className="settings-preview" role="region" aria-label="终端字体预览">
                  <div className="settings-preview-heading"><span>即时预览</span><span>{fontSize} px</span></div>
                  <div className="settings-preview-sample" style={{ fontFamily: terminalFontFamily(fontFamily || DEFAULT_FONT_FAMILY), fontSize }}>
                    <span><span className="settings-preview-prompt" aria-hidden="true">❯ </span>Aa Bb 012345 · 清晰可见</span>
                  </div>
                </div>
              </div>
            </section>

            <section className="settings-section" aria-labelledby="settings-workspace-title">
              <h3 className="settings-section-title" id="settings-workspace-title">工作区行为</h3>
              <div className="settings-card settings-tracking-card">
                <div className="settings-tracking-copy">
                  <label className="settings-label" htmlFor="setting-dir-tracking">目录跟踪</label>
                  <p id="settings-tracking-description" className="settings-hint">侧栏始终跟随当前会话；打开后，还采用终端报告的当前目录。</p>
                </div>
                <button
                  type="button"
                  id="setting-dir-tracking"
                  name="directoryTracking"
                  className="chr-btn-reset settings-switch chr-setting-dir-tracking"
                  role="switch"
                  aria-label="目录跟踪 (Directory Tracking)"
                  aria-describedby="settings-tracking-description"
                  aria-checked={directoryTracking}
                  onClick={() => {
                    const checked = !directoryTracking;
                    setDirectoryTracking(checked);
                    store('directoryTracking', checked);
                  }}
                >
                  <span className="settings-switch-knob" />
                </button>
              </div>
            </section>

            <section className="settings-section" aria-labelledby="settings-agent-title">
              <h3 className="settings-section-title" id="settings-agent-title">Agent</h3>
              <div className="settings-card settings-tracking-card">
                <div className="settings-tracking-copy">
                  <span id="settings-open-mode-label" className="settings-label">新建 Agent 的打开方式</span>
                  <p id="settings-open-mode-description" className="settings-hint">只影响之后新建的 Agent，已有会话不变。</p>
                </div>
                <div className="settings-theme-segmented is-compact" role="radiogroup" aria-labelledby="settings-open-mode-label" aria-describedby="settings-open-mode-description">
                  {[['terminal', '终端'], ['gui', '图形界面']].map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      className={`chr-btn-reset settings-segmented-btn${agentOpenMode === mode ? ' is-active' : ''}`}
                      aria-checked={agentOpenMode === mode}
                      onClick={() => {
                        setAgentOpenMode(mode);
                        store('agentOpenMode', mode);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </section>
          </div>

          <footer className="settings-footer">
            <span className={`settings-save-note is-${saved.status}`} role="status" aria-atomic="true">
              {saved.status !== 'idle' && (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={saved.status === 'saved' ? 'm3.5 8 3 3 6-6' : 'M8 2.5 14.5 13.5h-13zM8 6.8v3M8 11.6v.1'} />
                </svg>
              )}
              <span className="settings-save-state">
                {{ idle: '修改即时保存', saved: '已保存', failed: '未能保存' }[saved.status]}
              </span>
              {saved.reason && <span className="settings-save-reason">{saved.reason}</span>}
            </span>
            <button type="button" className="chr-btn-reset chr-btn chr-btn-primary settings-done" onClick={onClose}>完成</button>
          </footer>
        </div>
      </div>
    </>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import ProviderIcon from '../sidebar/ProviderIcon.jsx';
import { resolveProviderSelection } from '../../lib/providerSelection.js';
import { DEFAULT_LAUNCHERS } from '../../core/providers.js';
import './chrome.css';

/**
 * 新建 Agent 对话框（UI-SPEC §4.4）。Provider 列表来自当前设备 auth_ack 能力广告，
 * 组件不维护静态厂家列表，也不拼装服务端命令参数。
 * @param {Object} props
 * @param {boolean} props.open
 * @param {string} props.spaceName
 * @param {{provider:string,display_name:string,supports_bypass:boolean,supports_args?:boolean,naming:string}[]} [props.launchers]
 * @param {boolean} [props.loading]
 * @param {'terminal'|'gui'} [props.defaultOpenMode] 设置里的打开方式，只用来预选
 * @param {(provider:string) => boolean} [props.guiSupported] 目标设备能否用图形界面打开它
 * @param {(v:{name:string,provider:string,bypass:boolean,extraArgs?:string,openMode?:'gui'}) => void} props.onCreate
 * @param {() => void} props.onCancel
 */
export default function NewAgentDialog({
  open, spaceName, launchers = [], loading = false, defaultOpenMode = 'terminal', guiSupported = () => false, onCreate, onCancel,
}) {
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('');
  const [bypass, setBypass] = useState(false);
  const [args, setArgs] = useState('');
  const [chosenMode, setChosenMode] = useState(null); // 这次窗口里亲手选的；没选过就跟设置
  const wasOpen = useRef(false);
  // 主机广告的 launcher 照单按序列出；默认清单只用于主机未广告任何 launcher。
  const effectiveLaunchers = Array.isArray(launchers) && launchers.length > 0 ? launchers : DEFAULT_LAUNCHERS;
  const selected = useMemo(
    () => effectiveLaunchers.find((launcher) => launcher.provider === provider) || null,
    [effectiveLaunchers, provider],
  );

  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      return;
    }
    const opening = !wasOpen.current;
    wasOpen.current = true;
    if (opening) {
      setName('');
      setBypass(false);
      setArgs('');
      setChosenMode(null);
    }
    setProvider((current) => resolveProviderSelection(current, effectiveLaunchers, opening));
  }, [open, effectiveLaunchers]);

  useEffect(() => {
    if (!selected) {
      if (provider) setProvider(effectiveLaunchers[0]?.provider || '');
      if (bypass) setBypass(false);
      return;
    }
    if (!selected.supports_bypass && bypass) setBypass(false);
  }, [selected, effectiveLaunchers, provider, bypass]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      if (e.key === 'Escape' && !loading) onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, loading, onCancel]);

  if (!open) return null;
  const nameChars = Array.from(name);
  const nameHasControl = nameChars.some((ch) => /\p{Cc}/u.test(ch));
  const nameTooLong = nameChars.length > 64;
  const nameError = nameHasControl
    ? '名称不能包含控制字符'
    : nameTooLong ? '名称不能超过 64 个字符' : '';
  const bypassSupported = selected?.supports_bypass === true;
  const argsSupported = selected?.supports_args === true;
  // 原文交给主机，不拆分也不检查；不支持时草稿留在表单里，但不发出。
  const extraArgs = argsSupported ? args.trim() : '';
  const guiAllowed = !!selected && provider !== 'terminal' && guiSupported(provider);
  const openMode = guiAllowed ? chosenMode ?? defaultOpenMode : 'terminal';
  const canCreate = !loading && !!selected && !!name.trim() && !nameError;

  return (
    <>
      <div className="chr-scrim" onClick={loading ? undefined : onCancel} />
      <div className="chr-dialog-pos">
        <form
          autoComplete="off"
          className="chr-dialog nad-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="新建 Agent"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canCreate) return;
            onCreate({
              name: name.trim(), provider, bypass: !!selected.supports_bypass && bypass, ...(extraArgs ? { extraArgs } : {}),
              ...(openMode === 'gui' ? { openMode } : {}),
            });
          }}
        >
          <div className="chr-dialog-title">新建 Agent</div>
          <div className="chr-dialog-sub">在「{spaceName}」中创建</div>

          <label className="chr-label" htmlFor="new-agent-name">任务名称</label>
          <input
            id="new-agent-name"
            name="new-agent-name"
            className="chr-input"
            autoComplete="off"
            autoFocus
            required
            disabled={loading}
            value={name}
            placeholder="任务名称"
            aria-invalid={nameError ? 'true' : undefined}
            onChange={(e) => setName(e.target.value)}
          />
          {nameError ? <div className="nad-error" role="alert">{nameError}</div> : null}

          <div className="nad-sec">选择 Agent</div>
          <div className="nad-grid">
            {/* launchers.map 渲染可用 Agent 厂家卡片 */}
            {effectiveLaunchers.map((launcher) => (
              <button
                key={launcher.provider}
                type="button"
                className="chr-btn-reset nad-tile"
                aria-pressed={provider === launcher.provider}
                title={launcher.display_name}
                aria-label={launcher.display_name}
                disabled={loading}
                onClick={() => setProvider(launcher.provider)}
              >
                <ProviderIcon provider={launcher.provider} size={20} active />
                <span className="nad-tile-name">{launcher.display_name}</span>
              </button>
            ))}
          </div>

          <div className={`nad-bypass${bypassSupported ? '' : ' is-disabled'}`} aria-disabled={!bypassSupported}>
            <div className="nad-bypass-main">
              <div className="nad-bypass-title">Bypass permissions</div>
              <div className="nad-bypass-desc">允许 Agent 不经确认执行 shell 命令</div>
            </div>
            <button
              type="button"
              className="chr-btn-reset nad-switch"
              role="switch"
              aria-checked={bypassSupported && bypass}
              aria-label="Bypass permissions"
              disabled={loading || !bypassSupported}
              onClick={() => { if (bypassSupported) setBypass((v) => !v); }}
            >
              <span className="nad-knob" />
            </button>
          </div>

          {provider !== 'terminal' && (
            <div className="nad-open">
              <div className="nad-bypass-main">
                <div id="new-agent-open" className="nad-open-title">打开方式</div>
                {!guiAllowed && <div id="new-agent-open-note" className="nad-bypass-desc">这台设备暂不支持用图形界面打开它</div>}
              </div>
              <div className="settings-theme-segmented is-compact" role="radiogroup" aria-labelledby="new-agent-open">
                {[['terminal', '终端'], ['gui', '图形界面']].map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    className={`chr-btn-reset settings-segmented-btn${openMode === mode ? ' is-active' : ''}`}
                    aria-checked={openMode === mode}
                    aria-describedby={mode === 'gui' && !guiAllowed ? 'new-agent-open-note' : undefined}
                    disabled={loading || (mode === 'gui' && !guiAllowed)}
                    onClick={() => setChosenMode(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {argsSupported ? (
            <>
              <label className="chr-label" htmlFor="new-agent-args">补充参数（可选）</label>
              <input
                id="new-agent-args"
                name="new-agent-args"
                className="chr-input nad-args"
                aria-label="补充参数"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={loading}
                value={args}
                placeholder="例如：--agent core"
                onChange={(e) => setArgs(e.target.value)}
              />
            </>
          ) : null}

          <div className="nad-loading" role="status" aria-hidden={!loading}>{loading ? '正在创建 Agent…' : '\u00a0'}</div>
          <div className="chr-actions">
            <button type="button" className="chr-btn-reset chr-btn" disabled={loading} onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="chr-btn-reset chr-btn chr-btn-primary" disabled={!canCreate}>
              {loading ? '创建中…' : '创建'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}

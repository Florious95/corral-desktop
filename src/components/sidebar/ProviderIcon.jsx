import { normalizeProvider, providerLabel } from '../../core/providers.js';

// Canonical provider assets are consumed directly from the pinned core
// submodule. Vite emits them into the bundle; no CDN or runtime fetch.
import claudeCodeUrl from '../../../deps/corral-core/app/app/src/main/res/raw/provider_icon_claude_code.svg';
import codexUrl from '../../../deps/corral-core/app/app/src/main/res/raw/provider_icon_codex.svg';
import copilotUrl from '../../../deps/corral-core/app/app/src/main/res/drawable-nodpi/provider_copilot_color.png';
import grokUrl from '../../../deps/corral-core/app/app/src/main/res/drawable-nodpi/provider_grok.png';
import cursorUrl from '../../../deps/corral-core/app/app/src/main/res/raw/provider_icon_cursor.svg';
import piUrl from '../../../deps/corral-core/app/app/src/main/res/drawable-nodpi/provider_pi.png';
// Antigravity Variant 2: the official one-color path, canvas cropped to the glyph (SHA256 36b0bcbc…82fd).
import antigravityUrl from '../../assets/provider_icon_antigravity.svg';
// Plain terminal: the Android client's TerminalGlyph on the same 24×24 grid.
import terminalUrl from '../../assets/provider_icon_terminal.svg';

/** Canonical provider → [active, idle] asset. */
export const ICONS = {
  claude_code: [claudeCodeUrl, claudeCodeUrl],
  codex: [codexUrl, codexUrl],
  copilot: [copilotUrl, copilotUrl],
  grok: [grokUrl, grokUrl],
  cursor: [cursorUrl, cursorUrl],
  pi: [piUrl, piUrl],
  antigravity: [antigravityUrl, antigravityUrl],
  terminal: [terminalUrl, terminalUrl],
  // Sealed new-agent dialog compatibility aliases; DTOs use canonical IDs.
  'claude-code': [claudeCodeUrl, claudeCodeUrl],
  claude: [claudeCodeUrl, claudeCodeUrl],
  openai: [codexUrl, codexUrl],
};

/**
 * 兜底首字母圆圈的运行态色调（与原生 fallbackTint 一致）；未列出的用 --text-secondary，
 * 非运行态一律 --text-muted。
 */
const TINT = {
  claude_code: 'var(--tint-claude)',
  codex: 'var(--tint-codex)',
  copilot: 'var(--tint-default)',
  grok: 'var(--tint-grok)',
  cursor: 'var(--tint-cursor)',
  pi: 'var(--tint-default)',
  opencode: 'var(--tint-opencode)',
  zai: 'var(--tint-zai)',
  kimi: 'var(--tint-kimi)',
  'claude-code': 'var(--tint-claude)',
  claude: 'var(--tint-claude)',
};

/**
 * 单色资产：像原生 template 图一样只取 alpha 作遮罩，用 --text 上色（浅 #3A3835 / 深 #E5E7EB），
 * 换主题或状态时原位重新着色（Issue #296 R1、CorralNative PR-9）。
 */
const MONOCHROME_PROVIDERS = new Set(['codex', 'openai', 'cursor', 'pi', 'grok', 'antigravity', 'terminal']);
/** 非运行时不减淡，改用同色系单色（--provider-claude-idle）；运行时保留品牌原色。 */
const CLAUDE_PROVIDERS = new Set(['claude_code', 'claude-code', 'claude']);

/**
 * @param {Object} props
 * @param {string|null} [props.provider]
 * @param {number} [props.size=18]
 * @param {boolean} [props.active=false]  运行态（state 为 working）
 */
export default function ProviderIcon({ provider = null, size = 18, active = false }) {
  const canonical = normalizeProvider(provider);
  if (canonical !== 'unknown') provider = canonical;
  const label = providerLabel(provider, provider || 'Unknown Agent');
  const isMonochrome = Boolean(provider && MONOCHROME_PROVIDERS.has(provider));
  const pair = provider ? ICONS[provider] : null;
  if (pair) {
    const isIdleClaude = !active && CLAUDE_PROVIDERS.has(provider);
    const src = active ? pair[0] : pair[1];
    const className = `provider-icon${isMonochrome ? ' is-monochrome' : ''}${active ? ' is-active' : ''}`;
    const style = {
      display: 'block',
      flex: 'none',
      opacity: active || isIdleClaude ? 1 : 'var(--provider-icon-idle-opacity, 0.75)',
      transition: 'opacity var(--d-icon)',
    };
    if (isMonochrome || isIdleClaude) {
      return (
        <span
          role="img"
          aria-label={label}
          className={className}
          style={{
            ...style,
            width: size,
            height: size,
            backgroundColor: isIdleClaude ? 'var(--provider-claude-idle)' : 'var(--text)',
            maskImage: `url("${src}")`,
            maskSize: 'contain',
            maskRepeat: 'no-repeat',
            maskPosition: 'center',
          }}
        />
      );
    }
    return <img draggable={false} src={src} width={size} height={size} alt={label} className={className} style={style} />;
  }
  const tint = active ? (TINT[provider] ?? 'var(--text-secondary)') : 'var(--text-muted)';
  return (
    <span
      role="img"
      aria-label={label}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
        boxSizing: 'border-box',
        width: size,
        height: size,
        borderRadius: '50%',
        border: `1.5px solid ${tint}`,
        color: tint,
        fontSize: `${size * 0.5}px`,
        fontWeight: 700,
        fontFamily: 'var(--font-mono)',
      }}
    >
      {provider?.[0]?.toUpperCase() ?? '?'}
    </span>
  );
}

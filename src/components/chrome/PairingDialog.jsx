import { useEffect, useMemo, useState } from 'react';
import { buildPairingPayload, reachableWsUrls, serializePairingPayload } from '../../core/pairing.js';
import { isLocalUrl } from '../../core/local.js';
import { createQrMatrix, qrRaster } from '../../lib/qr.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';
import { XIcon } from '../../lib/icons.jsx';
import './chrome.css';

function targetLabel(url) {
  try { return new URL(url).host; } catch { return ''; }
}

function displayTarget(effectivePayload) {
  if (effectivePayload?.host_id) {
    const shortId = effectivePayload.host_id.slice(0, 8);
    const name = effectivePayload.name ? `${effectivePayload.name} · ` : '';
    return `${name}主机 ID: ${shortId}…`;
  }
  return targetLabel(effectivePayload?.url);
}

function browserReachableHost() {
  const host = globalThis.location?.hostname || '';
  if (!host || host.endsWith('.localhost') || isLocalUrl(`ws://${host}`)) return '';
  return host;
}

function hostValues(value) {
  return String(value || '').split(/[\s,]+/).map((host) => host.trim()).filter(Boolean);
}

async function qrPng(value) {
  const { width, height, data } = qrRaster(value);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

function PairingQr({ value }) {
  const matrix = useMemo(() => createQrMatrix(value), [value]);
  if (!matrix) return null;
  const quiet = 4;
  const cells = [];
  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.modules[row][col]) {
        cells.push(<rect key={`${row}:${col}`} x={col + quiet} y={row + quiet} width="1" height="1" />);
      }
    }
  }
  return (
    <svg
      className="pair-qr"
      viewBox={`0 0 ${matrix.size + quiet * 2} ${matrix.size + quiet * 2}`}
      role="img"
      aria-label="移动端配对二维码"
      shapeRendering="crispEdges"
    >
      <rect width="100%" height="100%" fill="var(--field-bg)" />
      <g fill="var(--ink-900)">{cells}</g>
    </svg>
  );
}

/**
 * 移动端配对二维码弹窗。Token 仅作为 QR/copy 的合法出口，不显示明文。
 * @param {Object} props
 * @param {boolean} props.open
 * @param {{v:number,url:string,token:string,ts_authkey:string,candidates:string[]}|null} props.payload
 * @param {() => void} props.onCancel
 * @param {(message:string) => void} [props.onCopied]  复制或保存图片的结果提示
 * @param {(token:string) => void} [props.onSaveToken]
 */
export default function PairingDialog({ open, payload, onCancel, onCopied, onSaveToken }) {
  const [token, setToken] = useState('');
  const [hosts, setHosts] = useState('');
  const [copyState, setCopyState] = useState('');
  const [saving, setSaving] = useState(false);
  const configuredToken = typeof payload?.token === 'string' ? payload.token : '';
  const hasHostId = Boolean(payload?.host_id);
  const loopback = isLocalUrl(payload?.url);
  const showLegacyHostInput = loopback && !hasHostId;
  const editableToken = configuredToken.length === 0;
  const effectivePayload = useMemo(() => {
    if (!payload) return null;
    const effectiveToken = configuredToken || token.trim();
    if (!effectiveToken) return null;

    if (hasHostId) {
      try {
        return buildPairingPayload({
          ...payload,
          token: effectiveToken,
        });
      } catch { return null; }
    }

    const candidates = loopback ? reachableWsUrls(payload.url, hostValues(hosts)) : payload.candidates;
    if (loopback && candidates.length === 0) return null;
    try {
      return buildPairingPayload({
        ...payload,
        url: loopback ? candidates[0] : payload.url,
        token: effectiveToken,
        candidates,
      });
    } catch { return null; }
  }, [payload, configuredToken, token, hosts, loopback, hasHostId]);
  const value = useMemo(() => {
    if (!effectivePayload) return '';
    try { return serializePairingPayload(effectivePayload); } catch { return ''; }
  }, [effectivePayload]);

  useEffect(() => {
    if (!open) return undefined;
    setToken(configuredToken);
    setHosts(showLegacyHostInput ? browserReachableHost() : '');
    setCopyState('');
    const onKey = (e) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onCancel, configuredToken, showLegacyHostInput]);

  if (!open) return null;

  const copy = async () => {
    if (!value) return;
    if (editableToken) onSaveToken?.(token.trim());
    try {
      if (!globalThis.navigator?.clipboard?.writeText) throw new Error('clipboard unavailable');
      await globalThis.navigator.clipboard.writeText(value);
      setCopyState(editableToken ? '已保存并复制' : '已复制');
      onCopied?.('配对信息已复制');
    } catch {
      setCopyState(editableToken ? '已保存，复制失败' : '复制失败');
      onCopied?.(editableToken ? 'Token 已保存，复制失败，请重试' : '复制失败，请重试');
    }
  };

  const saveImage = async () => {
    setSaving(true);
    try {
      if (await nativeCapabilities.pairingImage.save(await qrPng(value))) {
        onCopied?.('二维码已保存');
        if (editableToken) onSaveToken?.(token.trim());
      }
    } catch {
      onCopied?.('保存二维码失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="chr-scrim" onClick={onCancel} />
      <div className="chr-dialog-pos">
        <div
          className="chr-dialog pair-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="配对移动端"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pair-head">
            <div>
              <div className="chr-dialog-title">配对移动端</div>
              <div className="chr-dialog-sub">
                {hasHostId
                  ? '局域网已开启广播，用手机 App 扫描二维码即可快速匹配连接'
                  : '用手机扫描二维码，即可连接这台 Mac'}
              </div>
            </div>
            <button type="button" className="chr-btn-reset pair-close" aria-label="关闭" onClick={onCancel}>
              <XIcon size={15} strokeWidth={2} />
            </button>
          </div>

          {showLegacyHostInput && (
            <>
              <label className="chr-label pair-token-label" htmlFor="pair-host">本机可达地址（局域网 / Tailscale）</label>
              <input
                id="pair-host"
                className="chr-input pair-token"
                autoComplete="off"
                spellCheck={false}
                value={hosts}
                placeholder="192.168.1.23，可用逗号分隔多个地址"
                onChange={(e) => { setHosts(e.target.value); setCopyState(''); }}
              />
              <div className="pair-host-help">不要填写 127.0.0.1；手机需能访问此地址。</div>
            </>
          )}

          {editableToken && (
            <>
              <label className="chr-label pair-token-label" htmlFor="pair-token">配对 Token</label>
              <input
                id="pair-token"
                className="chr-input pair-token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={token}
                placeholder="粘贴 Corral 会话服务配对 Token"
                onChange={(e) => { setToken(e.target.value); setCopyState(''); }}
              />
            </>
          )}

          {value ? (
            <>
              <PairingQr value={value} />
              <div className="pair-target">{displayTarget(effectivePayload)}</div>
              <div className="pair-help">打开 Corral 移动端，选择扫码连接并对准此二维码</div>
              <div className="pair-actions">
                <button type="button" className="chr-btn-reset chr-btn" onClick={copy}>
                  {copyState || (editableToken ? '保存并复制配对信息' : '复制配对链接 / Token')}
                </button>
                {nativeCapabilities.environment === 'tauri' && (
                  <button type="button" className="chr-btn-reset chr-btn" disabled={saving} onClick={saveImage}>
                    保存二维码
                  </button>
                )}
                <button type="button" className="chr-btn-reset chr-btn chr-btn-primary" onClick={onCancel}>
                  完成
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="pair-empty">{showLegacyHostInput ? '移动端远程连接需要安全 Token 与可达地址' : '移动端远程连接需要安全 Token'}</div>
              <div className="pair-help">
                {showLegacyHostInput
                  ? '填写局域网或 Tailscale 地址，再粘贴安全配对 Token，即可生成二维码。'
                  : (hasHostId
                      ? '粘贴安全配对 Token 后，将立即生成绑定该主机标识的二维码。'
                      : '粘贴安全配对 Token 后，将立即生成二维码。')}
              </div>
              <div className="pair-actions">
                <button type="button" className="chr-btn-reset chr-btn chr-btn-primary" onClick={onCancel}>
                  关闭
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

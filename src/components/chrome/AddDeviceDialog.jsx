import { useEffect, useRef, useState } from 'react';
import { parseDevicePairing, validWsUrl } from '../../core/pairing.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';
import { QrIcon, SearchIcon } from '../../lib/icons.jsx';
import './chrome.css';

const WS_RE = /^wss?:\/\//;

/** Same limit as the native decoder: a larger image is refused before it is read into memory. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const hostOf = (url) => url.replace(WS_RE, '').split('/')[0];

/**
 * 添加设备对话框（UI-SPEC §4.3）。token 恒为密文态，不回显、不进日志。
 * @param {Object}  props
 * @param {boolean} props.open
 * @param {(d:{name:string,url:string,token:string,hostId?:string,routes?:string[]}) => void} props.onSubmit
 * @param {(d:{name:string,url:string,token:string}) => void} [props.onAdd]  onSubmit 的别名（UI-SPEC 与任务书命名不一致，两者都接）
 * @param {() => void} [props.onNearby]  改为查找附近主机
 * @param {() => void} props.onCancel
 */
export default function AddDeviceDialog({ open, onSubmit, onAdd, onNearby, onCancel }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [candidates, setCandidates] = useState([]);
  const [error, setError] = useState('');
  const [paired, setPaired] = useState(null); // { hostId, routes } of the payload filled in last
  const [decoding, setDecoding] = useState(false);
  const fileRef = useRef(null);
  const importRef = useRef(0); // a decode that outlives its form or a newer one is dropped

  useEffect(() => {
    importRef.current += 1;
    setDecoding(false);
    if (!open) return;
    setName('');
    setUrl('');
    setToken('');
    setCandidates([]);
    setPaired(null);
    setError('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  const register = ({ name: label, url: u, token: secret, host }) => {
    if (!validWsUrl(u)) {
      setError('地址必须以 ws:// 或 wss:// 开头');
      return;
    }
    (onSubmit || onAdd)({
      name: label.trim() || hostOf(u),
      url: u,
      token: secret,
      // An address typed over the payload's own ones is a manual registration.
      ...(host?.routes.includes(u) ? host : {}),
    });
  };

  const submit = (e) => {
    e.preventDefault();
    register({ name, url: url.trim(), token, host: paired });
  };

  const fill = (hit) => {
    if (hit.name) setName(hit.name);
    setUrl(hit.url);
    setToken(hit.token);
    setCandidates(hit.candidates);
    setPaired(hit.hostId ? { hostId: hit.hostId, routes: hit.routes } : null);
    setError('');
  };

  // 任意输入框里粘贴配对 JSON → 一键填充名称、地址、Token 与候选地址。
  const onPaste = (e) => {
    const hit = parseDevicePairing(e.clipboardData.getData('text'));
    if (!hit) return;
    e.preventDefault();
    fill(hit);
  };

  // 恰好一条带主机标识的配对资料才登记，等同于填好后点“添加”。
  const importImage = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // the same file can be chosen again
    if (!file) return;
    const run = ++importRef.current;
    setDecoding(true);
    setError('');
    let hit = null;
    try {
      if (file.size <= MAX_IMAGE_BYTES) {
        const texts = new Set(await nativeCapabilities.pairingImage.decode(new Uint8Array(await file.arrayBuffer())));
        if (texts.size === 1) hit = parseDevicePairing([...texts][0]);
      }
    } catch { /* refused below like any other unusable image */ }
    if (importRef.current !== run) return;
    setDecoding(false);
    if (!hit?.identified) {
      setError('无法导入，请选择有效的 Corral 配对二维码');
      return;
    }
    fill(hit);
    register({ name: hit.name || name, url: hit.url, token: hit.token, host: hit.hostId ? { hostId: hit.hostId, routes: hit.routes } : null });
  };

  return (
    <>
      <div className="chr-scrim" onClick={onCancel} />
      <div className="chr-dialog-pos">
        <form
          autoComplete="off"
          className="chr-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="添加设备"
          onSubmit={submit}
          onPaste={onPaste}
        >
          <div className="chr-dialog-title">添加设备</div>
          <div className="chr-dialog-sub">填写 Corral 会话服务打印的地址与配对 Token</div>
          <div className="add-hint">粘贴配对二维码里的 JSON 可自动填充</div>

          {nativeCapabilities.environment === 'tauri' && (
            <div className="add-sources">
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={importImage} />
              <button
                type="button"
                className="chr-btn-reset add-source"
                disabled={decoding}
                onClick={() => fileRef.current.click()}
              >
                <QrIcon size={16} stroke="var(--icon-strong)" strokeWidth={1.8} />
                <span>导入二维码图片…</span>
              </button>
              <button type="button" className="chr-btn-reset add-source" onClick={onNearby}>
                <SearchIcon size={16} stroke="var(--icon-strong)" strokeWidth={1.8} />
                <span>
                  发现附近主机
                  <span className="add-source-detail">自动查找局域网与 Tailscale 上的 Corral 主机</span>
                </span>
              </button>
            </div>
          )}

          <label className="chr-label" htmlFor="add-name">
            显示名称（可选）
          </label>
          <input
            id="add-name"
            className="chr-input"
            autoComplete="off"
            value={name}
            placeholder="Mac Studio @ Home"
            onChange={(e) => setName(e.target.value)}
          />

          <label className="chr-label" htmlFor="add-url">
            WebSocket 地址
          </label>
          <input
            id="add-url"
            className="chr-input"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            value={url}
            placeholder="ws://192.168.31.116:9900/ws"
            onChange={(e) => setUrl(e.target.value)}
          />

          {candidates.length > 1 && (
            <>
              <label className="chr-label" htmlFor="add-cand">
                候选地址（同一主机的其它网卡）
              </label>
              <select
                id="add-cand"
                className="chr-input add-select"
                value={candidates.includes(url) ? url : ''}
                onChange={(e) => setUrl(e.target.value)}
              >
                {!candidates.includes(url) && <option value="">自定义</option>}
                {candidates.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </>
          )}

          <label className="chr-label" htmlFor="add-token">
            配对 Token
          </label>
          <input
            id="add-token"
            className="chr-input"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />

          {error && <div className="chr-error">{error}</div>}

          <div className="chr-actions">
            <button type="button" className="chr-btn-reset chr-btn" onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="chr-btn-reset chr-btn chr-btn-primary">
              添加
            </button>
          </div>
        </form>
      </div>
    </>
  );
}

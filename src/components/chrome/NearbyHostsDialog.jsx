import { useEffect, useRef, useState } from 'react';
import { askWhoami, probeTarget, proveRoute } from '../../core/hostIdentity.js';
import { isLocalUrl } from '../../core/local.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';
import { createNearbyDiscovery } from '../../core/nearby.js';
import { parsePairingPayload } from '../../core/pairing.js';
import './chrome.css';

/** After this long an empty list says so; the scan itself goes on until the dialog closes. */
const SEARCHING_MS = 6000;
const SOURCE_LABEL = { lan: '局域网', tailscale: 'Tailscale' };

/**
 * 发现附近主机：打开即扫描，关闭即停止。令牌只交给先证明了自己身份的地址。
 * @param {Object} props
 * @param {Array<{id:string,url:string,hostId:string|null}>} props.devices
 * @param {(deviceId:string) => void} props.onConnectPaired
 * @param {(d:{name:string,url:string,token:string,hostId:string,routes:string[]}) => void} props.onRegister
 * @param {() => void} props.onManual
 * @param {() => void} props.onCancel
 */
export default function NearbyHostsDialog({ devices, onConnectPaired, onRegister, onManual, onCancel }) {
  const [round, setRound] = useState(0);
  const [hosts, setHosts] = useState([]);
  const [searching, setSearching] = useState(true);
  const [chosen, setChosen] = useState(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const localUrlRef = useRef(null);
  localUrlRef.current = devices.find((d) => isLocalUrl(d.url))?.url;
  const openRef = useRef(true);
  useEffect(() => {
    openRef.current = true;
    return () => { openRef.current = false; };
  }, []);

  useEffect(() => {
    const probe = nativeCapabilities.hostIdentity;
    setHosts([]);
    setSearching(true);
    // The local service is seen under another address (WSL), so it is recognised by its id.
    const own = new Set();
    const ownKnown = localUrlRef.current
      ? askWhoami(probe, probeTarget(localUrlRef.current)).then((r) => { own.add(r.host_id); }, () => {})
      : null;
    const discovery = createNearbyDiscovery({
      start: nativeCapabilities.nearby.start,
      whoami: async (target) => {
        const reply = await askWhoami(probe, { ...target, secure: false });
        await ownKnown;
        return reply;
      },
      excludedHostIds: own,
      onChange: setHosts,
    });
    discovery.start();
    const timer = setTimeout(() => setSearching(false), SEARCHING_MS);
    return () => {
      clearTimeout(timer);
      discovery.stop();
    };
  }, [round]);

  useEffect(() => {
    setChosen((prev) => {
      if (hosts.some((h) => h.hostId === prev)) return prev;
      return hosts.length === 1 ? hosts[0].hostId : null;
    });
  }, [hosts]);
  useEffect(() => { setToken(''); setError(''); }, [chosen]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy) onCancel(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  const deviceOf = (host) => devices.find((d) => d.hostId === host.hostId);
  const host = hosts.find((h) => h.hostId === chosen);
  const paired = host && deviceOf(host);
  const secret = token.trim();

  const connect = async (e) => {
    e.preventDefault();
    if (busy || !host || (!paired && !secret)) return;
    if (paired) {
      onConnectPaired(paired.id);
      return;
    }
    setBusy(true);
    setError('');
    const proofs = await Promise.all(host.urls.map((url) => (
      proveRoute({ url, hostId: host.hostId, token: secret, probe: nativeCapabilities.hostIdentity })
        .then(() => ({ url }), (err) => ({ code: err.code }))
    )));
    if (!openRef.current) return;
    setBusy(false);
    const routes = proofs.filter((p) => p.url).map((p) => p.url);
    if (routes.length === 0) {
      setError(proofs.some((p) => p.code !== 'unreachable' && p.code !== 'unsupported_route')
        ? '配对 Token 不正确，或该地址不是这台主机。'
        : `无法连接到「${host.name}」，请确认网络可达后重试。`);
      return;
    }
    try {
      onRegister({ name: host.name, url: routes[0], token: secret, hostId: host.hostId, routes });
    } catch {
      setError(`无法保存「${host.name}」，请稍后重试。`);
    }
  };

  // 粘贴整段配对资料时只取令牌，而且必须是选中这台主机的。
  const onPaste = (e) => {
    const hit = parsePairingPayload(e.clipboardData.getData('text'));
    if (!hit) return;
    e.preventDefault();
    if (hit.host_id === host.hostId) setToken(hit.token);
  };

  return (
    <>
      <div className="chr-scrim" onClick={busy ? undefined : onCancel} />
      <div className="chr-dialog-pos">
        <form
          autoComplete="off"
          className="chr-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="发现附近主机"
          onSubmit={connect}
        >
          <div className="chr-dialog-title">发现附近主机</div>
          <div className="chr-dialog-sub" role="status">
            {hosts.length > 0 ? `找到 ${hosts.length} 台主机 · 选择一台以连接`
              : searching ? '正在搜索局域网与 Tailscale 上的 Corral 主机…' : '未找到可用的主机'}
          </div>
          {hosts.length === 0 && !searching && (
            <div className="nearby-hint">请确认主机上的 Corral 会话服务正在运行，并且与这台电脑在同一局域网或 Tailscale 里。</div>
          )}

          {hosts.length > 0 && (
            <div className="nearby-list" role="radiogroup" aria-label="附近主机">
              {hosts.map((h) => (
                <label key={h.hostId} className={`nearby-row${h.hostId === chosen ? ' is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="nearby-host"
                    checked={h.hostId === chosen}
                    disabled={busy}
                    onChange={() => setChosen(h.hostId)}
                  />
                  <span className="nearby-name" title={h.name}>{h.name}</span>
                  {h.sources.map((s) => <span key={s} className="nearby-tag">{SOURCE_LABEL[s]}</span>)}
                  {deviceOf(h) && <span className="nearby-tag is-paired">已配对</span>}
                </label>
              ))}
            </div>
          )}

          {host && !paired && (
            <input
              className="chr-input"
              type="password"
              autoComplete="off"
              aria-label="配对 Token"
              placeholder="粘贴主机的配对 Token"
              value={token}
              disabled={busy}
              onPaste={onPaste}
              onChange={(e) => setToken(e.target.value)}
            />
          )}

          {busy && <div className="nearby-hint" role="status">正在验证主机身份…</div>}
          {error && <div className="chr-error" role="alert">{error}</div>}

          <div className="chr-actions">
            <button type="button" className="chr-btn-reset chr-btn" disabled={busy} onClick={() => { setError(''); setRound((n) => n + 1); }}>
              重新扫描
            </button>
            <button type="button" className="chr-btn-reset chr-btn nearby-manual" disabled={busy} onClick={onManual}>
              手动添加…
            </button>
            <button type="button" className="chr-btn-reset chr-btn" disabled={busy} onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="chr-btn-reset chr-btn chr-btn-primary" disabled={busy || !host || (!paired && !secret)}>
              {busy ? '连接中…' : '连接'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}

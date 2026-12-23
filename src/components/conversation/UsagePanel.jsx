import { Dialog } from './layers.jsx';

const count = (value) => value.toLocaleString('en-US');
const dollars = (value) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;

function Tile({ label, value, big }) {
  return (
    <div className={`cv-tile${big ? ' is-big' : ''}`}>
      <div className="cv-tile-label">{label}</div>
      <div className="cv-tile-value">{value}</div>
    </div>
  );
}

export default function UsagePanel({ usage, controller }) {
  const { phase, data, error, updatedAt } = usage;
  const context = data?.context ?? null;
  const percent = context?.percent ?? null;
  const show = (key, format = count) => (data ? format(data[key]) : '—');
  const close = () => controller.closeUsage();
  return (
    <Dialog label="用量与额度" className="cv-usage" onClose={close}>
      <div className="chr-dialog-title">用量与额度</div>
      <div className="chr-dialog-sub cv-lines" role="status">
        {phase === 'loading' && '正在读取当前会话的原生统计…'}
        {phase === 'ready' && `会话累计快照 · 更新于 ${new Date(updatedAt).toLocaleTimeString()}\n运行中的新增用量，请点击刷新读取。`}
        {(phase === 'failed' || phase === 'unavailable') && error}
      </div>
      <div className="cv-usage-body">
        <div className="cv-tiles is-two">
          <Tile big label="累计 TOKEN" value={show('total')} />
          <Tile big label="记录费用 · USD" value={show('cost', dollars)} />
        </div>
        <div className="cv-tiles is-four">
          <Tile label="输入" value={show('input')} />
          <Tile label="输出" value={show('output')} />
          <Tile label="缓存读取" value={show('cacheRead')} />
          <Tile label="缓存写入" value={show('cacheWrite')} />
        </div>
        <div className="cv-level">
          <div className="cv-level-head">
            <span>上下文水位</span>
            <span className="cv-level-value">{!data ? '—' : percent === null ? '未知' : `${percent.toFixed(1)}%`}</span>
          </div>
          {percent !== null && (
            <div className={`cv-level-bar${percent >= 90 ? ' is-high' : ''}`} role="meter" aria-label="上下文水位" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(percent, 100)}>
              <div style={{ width: `${Math.min(percent, 100)}%` }} />
            </div>
          )}
          {data && <div className="cv-level-note">{percent === null ? '当前来源未提供上下文水位' : `${count(context.tokens)} / ${count(context.window)}`}</div>}
        </div>
        <div className="cv-level-note cv-lines">{'账户额度 · 未提供\n会话用量不等于套餐剩余额度；费用为模型记录值，并非最终账单。'}</div>
      </div>
      <div className="chr-actions">
        <button type="button" className="chr-btn-reset chr-btn" disabled={phase === 'loading'} onClick={() => controller.refreshUsage()}>刷新</button>
        <button type="button" className="chr-btn-reset chr-btn chr-btn-primary" onClick={close}>关闭</button>
      </div>
    </Dialog>
  );
}

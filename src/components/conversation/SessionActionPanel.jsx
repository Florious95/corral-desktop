import { useEffect, useRef, useState } from 'react';
import { CheckIcon } from '../../lib/icons.jsx';
import { Dialog } from './layers.jsx';

const PANELS = {
  history: { title: '历史会话', submit: '切换会话', about: '选择主机原生历史会话并切换；原会话与各自草稿保留。只使用主机提供的会话身份，不接受文件路径。' },
  fork: { title: '从消息分叉', submit: '创建分叉', about: '选择一条用户消息，在它之前创建分叉；该消息原文将带回新会话草稿，原会话不变。' },
  new: { title: '开始新会话', submit: '开始新会话', height: 264, about: '在同一原生进程开始新会话，分配新的会话身份。当前历史与草稿保留，不会删除原会话。' },
  clone: { title: '克隆当前会话', submit: '克隆会话', about: '复制当前完整原生会话上下文并切换到克隆；原会话保持不变。空会话可能无法克隆。' },
  compact: { title: '压缩上下文', submit: '开始压缩', height: 362, about: '可填写需要保留的重点（最多 8192 UTF-8 字节），交由原生压缩器处理。不会编造节省比例或删除历史。' },
  export: { title: '导出会话', submit: '选择保存位置…', height: 264, about: '导出原生会话 HTML，可能包含对话、工具输出与敏感信息。请选择可信的本地保存位置；不会上传或公开分享。' },
};

function ChoiceList({ choices, history, picked, disabled, onPick, children }) {
  const list = useRef(null);
  useEffect(() => {
    if (choices?.length) list.current.querySelector('button:not(:disabled)')?.focus();
  }, [choices]);
  const navigate = (e) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const buttons = [...list.current.querySelectorAll('button:not(:disabled)')];
    const next = buttons.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1);
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : Math.max(0, Math.min(next, buttons.length - 1));
    buttons[index]?.focus();
  };
  return (
    <div className="cv-picker" ref={list} onKeyDown={navigate}>
      {choices?.length ? choices.map(({ id, title, modifiedMs, current }) => {
        const detail = history ? `${modifiedMs ? new Date(modifiedMs).toLocaleString() : '时间未提供'} · ${id}` : '在此消息之前分叉 · 原文将恢复到草稿';
        const label = title + '\n' + detail;
        return (
          <button
            key={id}
            type="button"
            className="cv-choice is-row"
            aria-pressed={id === picked}
            aria-label={current ? '当前 · ' + label : label}
            title={label}
            disabled={current || disabled}
            onClick={() => onPick(id)}
          >
            <span className="cv-choice-lines">
              <span className="cv-ellipsis">{title}</span>
              <span className="cv-choice-sub cv-ellipsis">{detail}</span>
            </span>
            {current && <span className="cv-current">当前</span>}
            {id === picked && <CheckIcon size={14} />}
          </button>
        );
      }) : children}
    </div>
  );
}

export default function SessionActionPanel({ action, controller, sessionName }) {
  const { kind, phase, status, choices, needsForce, canClose } = action;
  const panel = PANELS[kind];
  const picks = kind === 'history' || kind === 'fork';
  const [picked, setPicked] = useState(null);
  const [focus, setFocus] = useState('');
  const working = phase === 'loading' || phase === 'busy';
  const done = phase === 'done';
  const close = () => controller.closeAction();
  const submit = () => controller.submitAction(picks ? picked : kind === 'compact' ? focus : undefined);
  const message = status && <div className={`cv-panel-status${phase === 'error' ? ' is-error' : ''}`} role="status">{status}</div>;
  const title = done && kind === 'history' ? choices.find((choice) => choice.current)?.title || sessionName : sessionName;

  return (
    <Dialog label={panel.title} className={kind === 'clone' ? 'cv-panel is-clone' : 'cv-panel'} style={{ height: panel.height }} onClose={close}>
      <div className="chr-dialog-title">{panel.title}</div>
      {(picks || kind === 'clone') && (
        <div className="cv-panel-title">
          <span className="cv-ellipsis" title={title}>当前会话「{title}」</span>
          {choices && <span> · {choices.length} {kind === 'history' ? '个会话' : '条消息'}</span>}
        </div>
      )}
      <div className="chr-dialog-sub">{panel.about}</div>
      {picks && (
        <ChoiceList choices={choices} history={kind === 'history'} picked={done ? null : picked} disabled={working || done} onPick={setPicked}>
          {message}
        </ChoiceList>
      )}
      {panel.height && (
        <div className="cv-panel-body">
          {kind === 'compact' && (
            <textarea className="chr-input cv-panel-input" aria-label="需要保留的重点" placeholder="需要保留的重点（可不填）" value={focus} readOnly={working || done} onChange={(e) => setFocus(e.target.value)} />
          )}
        </div>
      )}
      {(!picks || choices?.length > 0) && message}
      <div className="chr-actions">
        {picks && !done && <button type="button" className="chr-btn-reset chr-btn cv-refresh" disabled={working} onClick={() => { setPicked(null); controller.reloadAction(); }}>刷新</button>}
        {done ? <button type="button" className="chr-btn-reset chr-btn chr-btn-primary" onClick={close}>完成</button> : (
          <>
            <button type="button" className="chr-btn-reset chr-btn" disabled={!canClose} onClick={close}>关闭</button>
            <button
              type="button"
              className={`chr-btn-reset chr-btn ${needsForce ? 'cad-danger' : 'chr-btn-primary'}`}
              disabled={working || (picks && !picked)}
              onClick={submit}
            >
              {needsForce ? '停止任务并继续' : panel.submit}
            </button>
          </>
        )}
      </div>
    </Dialog>
  );
}

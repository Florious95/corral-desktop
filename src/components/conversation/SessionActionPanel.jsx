import { useState } from 'react';
import { Dialog } from './layers.jsx';

const PANELS = {
  history: { title: '历史会话', submit: '切换会话', height: 460, about: '选择主机原生历史会话并切换；原会话与各自草稿保留。只使用主机提供的会话身份，不接受文件路径。' },
  fork: { title: '从消息分叉', submit: '创建分叉', height: 460, about: '选择一条用户消息，在它之前创建分叉；该消息原文将带回新会话草稿，原会话不变。' },
  new: { title: '开始新会话', submit: '开始新会话', height: 264, about: '在同一原生进程开始新会话，分配新的会话身份。当前历史与草稿保留，不会删除原会话。' },
  clone: { title: '克隆当前会话', submit: '克隆会话', height: 264, about: '复制当前完整原生会话上下文并切换到克隆；原会话保持不变。空会话可能无法克隆。' },
  compact: { title: '压缩上下文', submit: '开始压缩', height: 362, about: '可填写需要保留的重点（最多 8192 UTF-8 字节），交由原生压缩器处理。不会编造节省比例或删除历史。' },
  export: { title: '导出会话', submit: '选择保存位置…', height: 264, about: '导出原生会话 HTML，可能包含对话、工具输出与敏感信息。请选择可信的本地保存位置；不会上传或公开分享。' },
};

export default function SessionActionPanel({ action, controller }) {
  const { kind, phase, status, choices, needsForce, canClose } = action;
  const panel = PANELS[kind];
  const picks = kind === 'history' || kind === 'fork';
  const [picked, setPicked] = useState(null);
  const [focus, setFocus] = useState('');
  const working = phase === 'loading' || phase === 'busy';
  const done = phase === 'done';
  const close = () => controller.closeAction(); // does nothing while a confirmation is awaited
  const submit = () => controller.submitAction(picks ? picked : kind === 'compact' ? focus : undefined);

  return (
    <Dialog label={panel.title} className="cv-panel" style={{ height: panel.height }} onClose={close}>
      <div className="chr-dialog-title">{panel.title}</div>
      <div className="chr-dialog-sub">{panel.about}</div>
      <div className="cv-panel-body">
        {picks && choices?.map((choice) => (
          <button
            key={choice.id}
            type="button"
            className="cv-choice is-row"
            aria-pressed={choice.id === picked}
            disabled={choice.current || working || done}
            onClick={() => setPicked(choice.id)}
          >
            <span className={kind === 'fork' ? 'cv-choice-text' : 'cv-ellipsis'}>{choice.title}</span>
            {kind === 'history' && (
              <span className="cv-choice-sub cv-ellipsis">
                {choice.current ? '当前会话 · ' : ''}{choice.modifiedMs ? `${new Date(choice.modifiedMs).toLocaleString()} · ` : ''}{choice.id}
              </span>
            )}
          </button>
        ))}
        {kind === 'compact' && (
          <textarea className="chr-input cv-panel-input" aria-label="需要保留的重点" placeholder="需要保留的重点（可不填）" value={focus} readOnly={working || done} onChange={(e) => setFocus(e.target.value)} />
        )}
      </div>
      <div className={`cv-panel-status${phase === 'error' ? ' is-error' : ''}`} role="status">{status}</div>
      <div className="chr-actions">
        {picks && phase === 'error' && !choices && <button type="button" className="chr-btn-reset chr-btn" onClick={() => controller.reloadAction()}>重试</button>}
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

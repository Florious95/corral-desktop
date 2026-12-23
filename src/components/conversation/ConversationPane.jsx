import { useRef, useState } from 'react';
import ProviderIcon from '../sidebar/ProviderIcon.jsx';
import { MoreIcon } from '../../lib/icons.jsx';
import ConversationTranscript from './ConversationTranscript.jsx';
import ConversationComposer from './ConversationComposer.jsx';
import ModelPicker from './ModelPicker.jsx';
import SessionActionPanel from './SessionActionPanel.jsx';
import UsagePanel from './UsagePanel.jsx';
import { Popover } from './layers.jsx';
import { thinkingLabel } from './reasons.js';
import { useConversationState } from './useConversations.js';
import './conversation.css';

const GROUPS = [
  ['会话', [['history', '历史会话'], ['new', '开始新会话'], ['rename', '重命名会话'], ['fork', '从消息分叉'], ['clone', '克隆当前会话']]],
  ['上下文与用量', [['compact', '压缩上下文'], ['usage', '用量与额度'], ['export', '导出会话']]],
  ['显示', [['terminal', '切换到终端']]],
];

function statusOf({ pendingMode, phase, running, queued }) {
  if (pendingMode) return { text: pendingMode === 'terminal' ? '正在切换到终端…' : '正在切换到 GUI…', dot: 'unknown' };
  if (phase === 'connecting') return { text: '连接中…', dot: 'unknown' };
  if (phase === 'reconnecting') return { text: '正在重新连接…', dot: 'unknown' };
  if (phase === 'unavailable') return { text: '不可用', dot: 'unknown' };
  if (running === null) return { text: '状态未知', dot: 'unknown' };
  return { text: `${running ? '运行中' : '空闲'}${queued > 0 ? ` · 排队 ${queued}` : ''}`, dot: running ? 'working' : 'idle' };
}

function RenameField({ action, name, controller }) {
  const busy = action.phase === 'busy';
  return (
    <>
      <input
        className="cv-rename"
        aria-label="会话名称"
        defaultValue={name}
        readOnly={busy}
        autoFocus
        onFocus={(e) => e.target.select()}
        onContextMenu={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && !e.repeat) controller.submitAction({ name: e.currentTarget.value });
          else if (e.key === 'Escape') controller.closeAction();
        }}
      />
      <span className={`cv-rename-hint${action.phase === 'error' ? ' is-error' : ''}`} role="status" title={action.status}>
        {action.status || 'Enter 保存 · Escape 取消'}
      </span>
    </>
  );
}

function ActionsMenu({ anchor, state, controller, onClose }) {
  const choose = (kind) => {
    if (kind === 'terminal') {
      controller.requestMode('terminal');
      onClose();
      return;
    }
    // Judged again now: a menu that is no longer valid stays open and shows the reason.
    if (controller.actionBlock(kind)) return;
    if (kind === 'usage') controller.openUsage();
    else controller.openAction(kind);
    onClose();
  };
  const onKeyDown = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const items = [...e.currentTarget.querySelectorAll('button:not(:disabled)')];
    items.at((items.indexOf(document.activeElement) + step) % items.length)?.focus();
  };
  return (
    <Popover anchor={anchor} label="会话操作" role="menu" className="cv-menu" onClose={onClose}>
      <div onKeyDown={onKeyDown}>
        {GROUPS.map(([title, items]) => (
          <div key={title} role="group" aria-label={title} className="cv-menu-group">
            <div className="cv-menu-title">{title}</div>
            {items.map(([kind, label]) => {
              const reason = kind === 'terminal' ? (state.pendingMode ? '正在切换显示模式' : null) : controller.actionBlock(kind);
              return (
                <button key={kind} type="button" role="menuitem" className="chr-btn-reset cm-item" disabled={reason !== null} onClick={() => choose(kind)}>
                  <span>{label}</span>
                  {reason && <span className="cv-menu-reason">{reason}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </Popover>
  );
}

/** The structured conversation shown over a pane's terminal. */
export default function ConversationPane({ conversation, agent, active, onNotice }) {
  const state = useConversationState(conversation);
  const { controller } = conversation;
  const [layer, setLayer] = useState(null); // 'models' | 'menu'
  const modelRef = useRef(null);
  const menuRef = useRef(null);
  const { session, action, pendingMode, phase } = state;
  const status = statusOf(state);
  const name = session.name || agent.title || agent.ref;
  const renaming = action?.kind === 'rename';

  const openModels = () => {
    controller.openModels(); // says why when it cannot
    if (!pendingMode && ['loading', 'failed', 'ready'].includes(phase)) setLayer('models');
  };

  return (
    <section className="cv-pane" aria-label={`对话：${name}`}>
      <header className="cv-head">
        <ProviderIcon provider={agent.provider} size={16} active={state.running === true} />
        {renaming ? <RenameField action={action} name={name} controller={controller} /> : (
          <>
            <span className="cv-name" title={name}>{name}</span>
            <button
              ref={modelRef}
              type="button"
              className="cv-model"
              aria-haspopup="dialog"
              aria-expanded={layer === 'models'}
              title={session.thinking ? `${session.model ?? '模型未知'} · 思考${thinkingLabel(session.thinking)}` : '模型与思考'}
              onClick={openModels}
            >
              {session.model ?? '选择模型'}
            </button>
          </>
        )}
        <span className="cv-head-space" />
        <span className={`cv-dot is-${status.dot}`} role="img" aria-label={status.text} title={status.text} />
        {!renaming && <span className="cv-status" aria-hidden="true">{status.text}</span>}
        <span className="cv-segments" role="group" aria-label="显示模式">
          <button type="button" aria-pressed="true">GUI</button>
          <button type="button" aria-pressed="false" disabled={pendingMode !== null} onClick={() => controller.requestMode('terminal')}>终端</button>
        </span>
        <button
          ref={menuRef}
          type="button"
          className="cv-icon-btn"
          title="会话操作"
          aria-label="会话操作"
          aria-haspopup="menu"
          aria-expanded={layer === 'menu'}
          onClick={() => setLayer('menu')}
        >
          <MoreIcon size={16} />
        </button>
      </header>

      <ConversationTranscript state={state} controller={controller} onFailed={onNotice} />
      <ConversationComposer state={state} controller={controller} active={active && !renaming} />

      {layer === 'models' && <ModelPicker anchor={modelRef} state={state} controller={controller} onClose={() => setLayer(null)} />}
      {layer === 'menu' && <ActionsMenu anchor={menuRef} state={state} controller={controller} onClose={() => setLayer(null)} />}
      {action && !renaming && <SessionActionPanel key={action.kind} action={action} controller={controller} />}
      {state.usage && <UsagePanel usage={state.usage} controller={controller} />}
    </section>
  );
}

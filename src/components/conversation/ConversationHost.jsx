import { useCallback, useEffect, useSyncExternalStore } from 'react';
import ConversationPane from './ConversationPane.jsx';
import { Dialog } from './layers.jsx';

const none = () => () => {};

/** One field of a pane's conversation; re-renders only when that field changes. */
function useField(conversation, read) {
  return useSyncExternalStore(conversation?.subscribe ?? none, useCallback(
    () => (conversation ? read(conversation.getState()) : null),
    [conversation, read],
  ));
}

const readMode = (state) => state.mode;
const readRun = (state) => state.terminalRun;
const readConsent = (state) => state.consent;
const readTerminalNotice = (state) => (state.mode === 'terminal' ? state.notice : null);

/**
 * A pane's terminal, covered by its conversation while the user has chosen that.
 * The terminal stays mounted underneath: covering it changes neither its subscription nor its grid.
 * @param {(covered:boolean, streamRun:number)=>JSX.Element} props.children renders the terminal
 */
export default function ConversationHost({ conversation = null, agent, active, onNotice, children }) {
  const covered = useField(conversation, readMode) === 'gui';
  const streamRun = useField(conversation, readRun) ?? 0;
  const consent = useField(conversation, readConsent);
  const notice = useField(conversation, readTerminalNotice);
  useEffect(() => { if (notice) onNotice(notice); }, [notice, onNotice]);

  return (
    <>
      {children(covered, streamRun)}
      {covered && <ConversationPane conversation={conversation} agent={agent} active={active} onNotice={onNotice} />}
      {consent && <Consent consent={consent} name={agent.title || agent.ref} onAnswer={(yes) => conversation.controller.confirmMode(yes)} />}
    </>
  );
}

function Consent({ consent, name, onAnswer }) {
  const { mode, interrupts, reason } = consent;
  const consequence = mode === 'terminal'
    ? '切换到终端会先停止当前任务并清空排队输入，会话内容会保留并在 Pi 终端中继续。'
    : interrupts
      ? 'Pi 终端中有任务可能仍在运行。切换到原生 GUI 会中断它，并恢复同一会话。'
      : '会话正在工作中。切换到原生 GUI 不会停止任务，输出将在 GUI 中继续显示。';
  return (
    <Dialog label="Pi 正在运行任务" role="alertdialog" onClose={() => onAnswer(false)}>
      <div className="chr-dialog-title">Pi 正在运行任务</div>
      <div className="chr-dialog-sub cv-wrap">{name}</div>
      <div className="cad-warning cv-wrap">
        {consequence}
        {reason && <div className="cv-consent-reason">主机说明：{reason}</div>}
      </div>
      <div className="chr-actions">
        <button type="button" className="chr-btn-reset chr-btn" data-autofocus onClick={() => onAnswer(false)}>取消</button>
        <button type="button" className={`chr-btn-reset chr-btn ${interrupts ? 'cad-danger' : 'chr-btn-primary'}`} onClick={() => onAnswer(true)}>
          {interrupts ? '停止任务并切换' : '切换到 GUI'}
        </button>
      </div>
    </Dialog>
  );
}

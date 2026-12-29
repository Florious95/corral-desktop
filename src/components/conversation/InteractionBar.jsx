import { useEffect, useState } from 'react';

const KINDS = { allow_once: '仅此一次', allow_always: '永久允许', reject_once: '拒绝这一次', reject_always: '永久拒绝' };

/** The local clock, ticking once a second until `until`. */
function useClock(until) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until === null) return undefined;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= until) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);
  return now;
}

function remaining(ms) {
  const seconds = Math.ceil(ms / 1000);
  return `剩余 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function Question({ item, more, controller }) {
  const { id, method, title, message, options, placeholder, prefill, expiresAt, phase, error } = item;
  const [value, setValue] = useState(prefill ?? '');
  const [asked, setAsked] = useState(null); // the permanent option waiting for its second confirmation
  const now = useClock(expiresAt);
  const expired = expiresAt !== null && now >= expiresAt;
  const disabled = expired || phase === 'sending';
  const answer = (reply) => controller.answerInteraction(id, reply);
  const permanent = options.find((option) => option.value === asked);
  const field = {
    className: 'chr-input cv-ask-field',
    'aria-label': title ?? '回答',
    value,
    placeholder: placeholder ?? undefined,
    disabled,
    onChange: (e) => setValue(e.target.value),
    onContextMenu: (e) => e.stopPropagation(),
  };

  return (
    <div className="cv-ask" role="group" aria-label="等待你的回答">
      <div className="cv-ask-head">
        <span>等待你的回答</span>
        {more > 0 && <span>还有 {more} 个问题</span>}
        <span className="cv-head-space" />
        {expiresAt !== null && <span>{expired ? '已过期' : remaining(expiresAt - now)}</span>}
      </div>
      {title && <div className="cv-ask-title" title={title}>{title}</div>}
      {message && <div className="cv-ask-message" tabIndex={0}>{message}</div>}
      {method === 'input' && <input type="text" autoComplete="off" {...field} />}
      {method === 'editor' && <textarea rows={4} {...field} />}
      {options.length > 0 && !permanent && (
        <div className="cv-ask-options">
          {options.map((option, i) => (
            <button
              key={i}
              type="button"
              className="chr-btn-reset chr-btn cv-ask-option"
              disabled={disabled}
              onClick={() => (option.kind?.endsWith('_always') ? setAsked(option.value) : answer({ value: option.value }))}
            >
              <span>{option.label}</span>
              {KINDS[option.kind] && <span className="cv-ask-kind">{KINDS[option.kind]}</span>}
            </button>
          ))}
        </div>
      )}
      {permanent && (
        <div className="cv-ask-again" role="group" aria-label="再次确认">
          <span className="cv-wrap">「{permanent.label}」以后一直有效（{KINDS[permanent.kind] ?? '永久'}），确定吗？</span>
          <button type="button" className="chr-btn-reset chr-btn" disabled={disabled} onClick={() => setAsked(null)}>返回</button>
          <button type="button" className="chr-btn-reset chr-btn cad-danger" disabled={disabled} onClick={() => answer({ value: permanent.value, permanent: true })}>确定</button>
        </div>
      )}
      <div className="cv-ask-foot">
        <span className={`cv-ask-status${error ? ' is-error' : ''}`} role="status">{phase === 'sending' ? '正在提交…' : error}</span>
        <button type="button" className="chr-btn-reset chr-btn" disabled={disabled} onClick={() => answer({ cancelled: true })}>取消</button>
        {method === 'confirm' && <button type="button" className="chr-btn-reset chr-btn" disabled={disabled} onClick={() => answer({ confirmed: false })}>拒绝</button>}
        {method === 'confirm' && <button type="button" className="chr-btn-reset chr-btn chr-btn-primary" disabled={disabled} onClick={() => answer({ confirmed: true })}>确认</button>}
        {(method === 'input' || method === 'editor') && <button type="button" className="chr-btn-reset chr-btn chr-btn-primary" disabled={disabled} onClick={() => answer({ value })}>提交</button>}
      </div>
    </div>
  );
}

/** The oldest question the agent waits on. It never takes the focus and never answers by itself. */
export default function InteractionBar({ interactions, controller }) {
  const [item] = interactions;
  return item ? <Question key={item.id} item={item} more={interactions.length - 1} controller={controller} /> : null;
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpIcon, PaperclipIcon, StopIcon, XIcon } from '../../lib/icons.jsx';
import PromptLibrary from './PromptLibrary.jsx';

const BUILT_IN = [
  { name: 'compact', description: '压缩上下文', insert: '/compact ' },
  { name: 'new', description: '开始新会话', insert: '/new ' },
];

function statusText({ notice, sending, stopping, unconfirmed, inputReady, running, canSteer }) {
  if (notice) return notice;
  if (sending) return sending === 'uploading' ? '正在上传附件…' : '正在确认发送…';
  if (stopping) return '正在停止…';
  if (unconfirmed) return '发送结果未确认';
  if (!inputReady) return '连接就绪后可发送 · 草稿已保留';
  if (running && !canSteer) return '生成中 · 完成或停止后再发送';
  return running ? '生成中 · 可发送中途指令' : 'Enter 发送 · Shift+Enter 换行';
}

/** The host's commands for a draft like "/com"; the last row opens the template library. */
function Completion({ id, items, status, partial, selected, onChoose }) {
  const listRef = useRef(null);
  useEffect(() => { listRef.current.children[selected]?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  return (
    <div className="cv-complete">
      <div className="cv-complete-head"><span>命令</span><span className="cv-ellipsis">{status}</span></div>
      <div ref={listRef} id={id} role="listbox" aria-label="命令" className="cv-complete-list">
        {[...items, null].map((item, i) => (
          <div
            key={item ? item.name : ' manage'}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === selected}
            className="cv-complete-item"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onChoose(item)}
          >
            {item ? (
              <>
                <span className="cv-complete-name">/{item.name}{item.hint && <span className="cv-complete-arg"> {item.hint}</span>}</span>
                <span className="cv-ellipsis">{item.description}</span>
                {item.terminalOnly && <span className="cv-complete-tag">仅终端</span>}
              </>
            ) : '管理模板…'}
          </div>
        ))}
        {partial && <div role="presentation" className="cv-complete-note">列表可能不完整</div>}
      </div>
    </div>
  );
}

export default function ConversationComposer({ state, controller, active }) {
  const { draft, attachments, inputReady, running, sending, stopping, commands, canSteer } = state;
  const inputRef = useRef(null);
  const fileRef = useRef(null);
  const composing = useRef(false);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);

  // Not a controlled input: while the input method composes, its text and caret are its own.
  useLayoutEffect(() => {
    if (!composing.current && inputRef.current.value !== draft) inputRef.current.value = draft;
  }, [draft]);

  useEffect(() => {
    if (!active) return;
    const holder = document.activeElement;
    const pane = inputRef.current.closest('.cv-pane');
    // Like the terminal: never taken from a dialog, a menu, an editor elsewhere or this pane itself.
    const held = holder && (pane.contains(holder) || holder.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')
      || (holder.matches('input, textarea, select') && !holder.closest('.terminal-stage')));
    if (!held) inputRef.current.focus({ preventScroll: true });
  }, [active]);

  const query = /^\/\S*$/.test(draft) ? draft.slice(1).toLowerCase() : null;
  const asking = query !== null;
  const slashed = draft.startsWith('/');
  const loaded = useRef(false); // once for each time a slash is typed
  useEffect(() => { if (!slashed) loaded.current = false; }, [slashed]);
  useEffect(() => {
    setDismissed(false);
    if (!asking || loaded.current) return;
    loaded.current = true;
    controller.loadCommands();
  }, [asking, controller]);
  const completing = asking && !dismissed;
  const builtins = canSteer ? BUILT_IN : [];
  const matches = completing
    ? [...builtins, ...commands.items.filter((c) => !builtins.some((b) => b.name === c.name))].filter((c) => c.name.toLowerCase().includes(query)) : [];
  // Without a match nothing is preselected: Enter still sends what was typed.
  useEffect(() => setSelected(0), [query]);
  const choice = matches.length === 0 && selected === 0 ? -1 : Math.min(selected, matches.length);

  const choose = (item) => {
    if (item?.terminalOnly) controller.offerTerminal();
    else controller.setDraft(item ? item.insert : '');
    if (!item) setLibraryOpen(true);
    inputRef.current.focus();
  };

  const onKeyDown = (e) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (completing) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) {
        e.preventDefault();
        const count = matches.length + 1;
        setSelected(matches.length === 0 ? 1 : (choice + step + count) % count);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissed(true);
        return;
      }
      const literal = !canSteer && e.key === 'Enter' && /^\/(new|clear|compact)$/.test(draft);
      if (!literal && choice >= 0 && !e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
        e.preventDefault();
        if (!e.repeat) choose(matches[choice]);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && canSend) controller.submit();
    }
  };

  const filled = draft.trim() !== '' || attachments.length > 0;
  const canStop = inputReady && running === true && !stopping;
  const stopIsMain = running === true && !filled;
  const canSend = inputReady && running !== null && (!running || canSteer) && !sending && !stopping && filled;
  const mainLabel = stopIsMain ? '停止生成' : running && canSteer ? '发送中途指令' : '发送消息';
  const addLabel = canSteer ? '添加文件或图片' : '添加文件';
  // Pressing a button must not end a composition: an unfinished one is not sent.
  const keepFocus = (e) => e.preventDefault();

  return (
    <div className="cv-composer">
      {completing && <Completion id={`cv-complete-${controller.ref}`} items={matches} status={commands.loading && commands.items.length === 0 ? '正在读取主机命令…' : commands.status} partial={commands.partial} selected={choice} onChoose={choose} />}
      <div className="cv-card">
        {attachments.length > 0 && (
          <div className="cv-attachments">
            {attachments.map((a) => (
              <div key={a.id} className="cv-attachment" title={a.name}>
                <span className="cv-ellipsis">{a.name}</span>
                <button type="button" className="cv-attachment-remove" aria-label={`移除 ${a.name}`} disabled={sending !== null} onClick={() => controller.removeAttachment(a.id)}>
                  <XIcon size={10} strokeWidth={2.2} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={inputRef}
          className="cv-input"
          rows={1}
          defaultValue={draft}
          placeholder="发送消息，输入 / 查看命令…"
          aria-label="消息"
          aria-controls={completing ? `cv-complete-${controller.ref}` : undefined}
          aria-activedescendant={completing && choice >= 0 ? `cv-complete-${controller.ref}-${choice}` : undefined}
          onChange={(e) => controller.setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onCompositionStart={() => { composing.current = true; controller.setComposing(true); }}
          onCompositionEnd={(e) => {
            composing.current = false;
            controller.setComposing(false);
            controller.setDraft(e.currentTarget.value);
          }}
          onContextMenu={(e) => e.stopPropagation()}
        />
        <div className="cv-tools">
          <button type="button" className="cv-icon-btn" title={addLabel} aria-label={addLabel} onClick={() => fileRef.current.click()}>
            <PaperclipIcon size={16} />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              controller.addAttachments([...e.target.files]);
              e.target.value = '';
            }}
          />
          <span className="cv-head-space" />
          {running === true && filled && (
            <button type="button" className="cv-icon-btn" title="停止生成" aria-label="停止生成" disabled={!canStop} onMouseDown={keepFocus} onClick={() => controller.stop()}>
              <StopIcon size={16} />
            </button>
          )}
          <button
            type="button"
            className="cv-main-btn"
            title={mainLabel}
            aria-label={mainLabel}
            disabled={stopIsMain ? !canStop : !canSend}
            onMouseDown={keepFocus}
            onClick={() => (stopIsMain ? controller.stop() : controller.submit())}
          >
            {stopIsMain ? <StopIcon size={16} /> : <ArrowUpIcon size={16} strokeWidth={2.2} />}
          </button>
        </div>
      </div>
      <div className="cv-hint">
        <span role="status">{statusText(state)}</span>
        {state.terminalOffer && <button type="button" className="cv-text-btn" onMouseDown={keepFocus} onClick={() => controller.requestMode('terminal')}>切换到终端</button>}
      </div>
      {libraryOpen && (
        <PromptLibrary
          hostPrompts={controller.link?.slash ? [] : commands.items.filter((c) => c.source === 'prompt')}
          onInsert={(text) => {
            const current = controller.getState().draft;
            controller.setDraft(current ? `${current}\n${text}` : text);
            setLibraryOpen(false);
          }}
          onClose={() => setLibraryOpen(false)}
        />
      )}
    </div>
  );
}

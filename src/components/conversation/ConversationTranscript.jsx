import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { clipToolOutput, highlight, parseMarkdown } from '../../lib/conversationMarkdown.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';
import { reasonText } from './reasons.js';
import InfoCard from './InfoCard.jsx';

const PHASES = { pending: '等待结果', running: '运行中', succeeded: '完成', failed: '失败', interrupted: '已中断' };
const OLDER = {
  complete: '会话开始',
  limit: '更早的内容保留在主机上 · 本地最多显示 1500 条',
  partial: '主机仅提供最近的历史窗口，更早内容未包含',
};
/** Within this distance of the end the reader counts as being at the end. */
const END_SLACK = 24;

/** Not an anchor element: a middle or modified click must not open a page inside the app. */
function Link({ href, children, onFailed }) {
  const open = () => nativeCapabilities.shell.openExternal(href).catch(() => onFailed('无法打开链接'));
  return (
    <span role="link" tabIndex={0} className="cv-link" title={href} onClick={open} onKeyDown={(e) => { if (e.key === 'Enter') open(); }}>
      {children}
    </span>
  );
}

function Inline({ parts, onFailed }) {
  return parts.map((part, i) => {
    if (part.type === 'bold') return <strong key={i}>{part.text}</strong>;
    if (part.type === 'code') return <code key={i} className="cv-inline-code">{part.text}</code>;
    if (part.type === 'link') return <Link key={i} href={part.href} onFailed={onFailed}>{part.text}</Link>;
    return part.text;
  });
}

function CodeBlock({ language, code }) {
  const [copied, setCopied] = useState(false);
  const tokens = useMemo(() => highlight(code, language), [code, language]);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => navigator.clipboard.writeText(code).then(() => setCopied(true), () => {});
  return (
    <div className="cv-code">
      <div className="cv-code-head">
        <span>{language || '代码'}</span>
        <button type="button" className="cv-text-btn" onClick={copy}>{copied ? '已复制' : '复制'}</button>
      </div>
      <pre>{tokens.map((t, i) => (t.kind === 'plain' ? t.text : <span key={i} className={`cv-tok-${t.kind}`}>{t.text}</span>))}</pre>
    </div>
  );
}

const Markdown = memo(function Markdown({ text, onFailed }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  const inline = (parts) => <Inline parts={parts} onFailed={onFailed} />;
  return blocks.map((block, i) => {
    switch (block.type) {
      case 'heading': return <div key={i} role="heading" aria-level={block.level} className={`cv-h cv-h${Math.min(block.level, 4)}`}>{inline(block.inline)}</div>;
      case 'item':
        return (
          <div key={i} className="cv-item" style={{ marginLeft: block.depth * 18 }}>
            <span className="cv-marker">{block.marker}</span>
            <span>{inline(block.inline)}</span>
          </div>
        );
      case 'quote': return <blockquote key={i} className="cv-quote">{inline(block.inline)}</blockquote>;
      case 'rule': return <hr key={i} className="cv-rule" />;
      case 'code': return <CodeBlock key={i} language={block.language} code={block.code} />;
      case 'table':
        return (
          <div key={i} className="cv-table">
            <table>
              <thead><tr>{block.header.map((cell, c) => <th key={c} style={{ textAlign: block.align[c] || 'left' }}>{inline(cell)}</th>)}</tr></thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>{row.map((cell, c) => <td key={c} style={{ textAlign: block.align[c] || 'left' }}>{inline(cell)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default: return <p key={i} className="cv-p">{inline(block.inline)}</p>;
    }
  });
});

/** A tool row's full text is {"arguments":…,"output":"…"}; anything else is the host's short summary. */
function parseTool(text) {
  if (!text.startsWith('{')) return null;
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  if (typeof body.output !== 'string' && body.arguments === undefined) return null;
  let args = body.arguments ?? null;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* still streaming */ } }
  const known = args && typeof args === 'object'
    ? ['command', 'path', 'file_path', 'pattern', 'query', 'url'].map((key) => args[key]).find((value) => typeof value === 'string') : null;
  return {
    args: args === null ? '' : typeof args === 'string' ? args : JSON.stringify(args, null, 2),
    preview: (known ?? (typeof args === 'string' ? args : '')).split('\n')[0],
    output: body.output ?? '',
  };
}

function BodyState({ row, state, onLoad }) {
  if (!row.deferred) return null;
  if (state && state !== 'loading') {
    return (
      <div className="cv-body-state">
        全文载入失败：{reasonText(state)} <button type="button" className="cv-text-btn" onClick={() => onLoad(row.id)}>重试</button>
      </div>
    );
  }
  return <div className="cv-body-state">正在载入全文…</div>;
}

const Chevron = ({ open }) => <span className={`cv-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />;

// Mounted only while the complete body is here. Eviction, removal and a new revision all close it.
function SkillDisclosure({ skill, beforeToggle }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="cv-skill-head" aria-expanded={open} onClick={() => { beforeToggle(); setOpen(!open); }}>
        <Chevron open={open} />/skill:{skill.name}
      </button>
      {open && <div className="cv-skill-body">{skill.body}</div>}
    </>
  );
}

const Row = memo(function Row({ row, bodyState, beforeToggle, onLoad, onFailed }) {
  const ref = useRef(null);
  const [expanded, setExpanded] = useState(false);
  const toggle = () => { beforeToggle(); setExpanded(!expanded); };
  const folds = row.kind === 'tool' || row.kind === 'reasoning';
  const wanted = row.deferred && !row.card && !bodyState && (!folds || expanded);
  // Full texts are read for the rows being looked at only.
  useEffect(() => {
    if (!wanted) return undefined;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) onLoad(row.id); }, { rootMargin: '200px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [wanted, row, onLoad]);
  const tool = useMemo(() => (row.kind === 'tool' ? parseTool(row.text) : null), [row]);
  const state = <BodyState row={row} state={bodyState} onLoad={onLoad} />;

  let content;
  if (row.card) content = <InfoCard card={row.card} />;
  else if (row.kind === 'user') {
    const images = row.images > 0 && <div className="cv-images">附 {row.images} 张图片</div>;
    const { skill } = row;
    content = skill ? (
      <>
        {skill.body === undefined
          ? <div className="cv-skill-head">/skill:{skill.name}</div>
          : <SkillDisclosure key={row.revision} skill={skill} beforeToggle={beforeToggle} />}
        {skill.request ? <div className="cv-bubble">{skill.request}{images}</div> : images}
        {state}
      </>
    ) : <div className="cv-bubble">{row.text}{images}{state}</div>;
  } else if (row.kind === 'reasoning') {
    content = (
      <>
        <button type="button" className="cv-think-head" aria-expanded={expanded} onClick={toggle}>
          <Chevron open={expanded} />{row.streaming ? '正在思考…' : '思考'}
        </button>
        {expanded && (
          <div className="cv-think-body">
            {row.redacted && !row.text ? '思考内容已由模型隐藏' : <Markdown text={row.text} onFailed={onFailed} />}
            {state}
          </div>
        )}
      </>
    );
  } else if (row.kind === 'tool') {
    const phase = PHASES[row.tool?.phase] ?? '状态未知';
    const output = expanded ? clipToolOutput(tool ? tool.output : row.text) : null;
    content = (
      <div className={`cv-tool is-${row.tool?.phase || 'unknown'}`}>
        <button type="button" className="cv-tool-head" aria-expanded={expanded} onClick={toggle}>
          <Chevron open={expanded} />
          <span className="cv-tool-name">{row.tool?.name || 'tool'}</span>
          <span className="cv-tool-preview">{tool ? tool.preview : row.text.split('\n')[0]}</span>
          <span className="cv-tool-phase">{phase}</span>
        </button>
        {expanded && (
          <div className="cv-tool-body">
            {tool?.args && <><div className="cv-tool-label">参数</div><pre>{tool.args}</pre></>}
            <div className="cv-tool-label">{tool ? '输出' : '结果摘要'}</div>
            <pre className="cv-tool-output">{output.text}</pre>
            {output.clipped && <div className="cv-body-state">输出过长，此处显示前 {output.shownLines} 行（共 {output.totalLines} 行）</div>}
            {state}
          </div>
        )}
      </div>
    );
  } else if (row.kind === 'assistant') content = <>{<Markdown text={row.text} onFailed={onFailed} />}{state}</>;
  else content = <div className="cv-notice">{row.kind === 'notice' ? '' : `${row.kind} · `}{row.text}{state}</div>;

  return <div ref={ref} data-row={row.id} className={`cv-row is-${row.card ? 'text' : folds ? 'step' : row.kind === 'user' ? 'user' : 'text'}`}>{content}</div>;
});

const EMPTY = {
  connecting: '正在连接会话…',
  loading: '正在载入会话历史…',
  reconnecting: '正在连接会话…',
  failed: '会话历史载入失败',
  unavailable: '结构化会话不可用',
};

export default function ConversationTranscript({ state, controller, onFailed }) {
  const { rows, bodies, older, phase, error } = state;
  const scrollRef = useRef(null);
  const contentRef = useRef(null);
  const following = useRef(true);
  const anchor = useRef(null); // the row being read: { id, offset from the top of the view }
  const [away, setAway] = useState(false);

  const measure = useCallback(() => {
    const view = scrollRef.current;
    following.current = view.scrollHeight - view.scrollTop - view.clientHeight <= END_SLACK;
    setAway(!following.current);
  }, []);

  const remember = useCallback(() => {
    const view = scrollRef.current;
    measure();
    const elements = contentRef.current.querySelectorAll('[data-row]');
    let low = 0;
    let high = elements.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (elements[middle].offsetTop + elements[middle].offsetHeight <= view.scrollTop) low = middle + 1;
      else high = middle;
    }
    const element = elements[low];
    anchor.current = element ? { id: element.dataset.row, offset: element.offsetTop - view.scrollTop } : null;
  }, [measure]);

  const settle = useCallback(() => {
    const view = scrollRef.current;
    if (following.current) view.scrollTop = view.scrollHeight;
    else if (anchor.current) {
      const element = contentRef.current.querySelector(`[data-row="${CSS.escape(anchor.current.id)}"]`);
      if (element) view.scrollTop = element.offsetTop - anchor.current.offset;
      measure();
    }
  }, [measure]);

  useLayoutEffect(settle, [rows, older, settle]);
  useEffect(() => {
    const observer = new ResizeObserver(settle);
    observer.observe(contentRef.current);
    observer.observe(scrollRef.current);
    return () => observer.disconnect();
  }, [settle]);

  const beforeToggle = useCallback(() => {
    // Opening a card at the end keeps its head where it is instead of following the new end.
    remember();
    following.current = false;
  }, [remember]);
  const load = useCallback((id) => controller.loadBody(id), [controller]);

  const toEnd = () => {
    following.current = true;
    setAway(false);
    settle();
  };

  const stopped = phase === 'failed' || phase === 'unavailable';
  return (
    <div className="cv-body">
      <div ref={scrollRef} className="cv-scroll" role="log" aria-live="off" aria-label="对话内容" tabIndex={0} onScroll={remember}>
        <div ref={contentRef} className="cv-column">
          {rows.length > 0 && (
            <div className="cv-older">
              {older === 'available' && <button type="button" className="cv-text-btn" onClick={() => controller.loadOlder()}>载入更早的消息</button>}
              {older === 'loading' && '正在载入更早的消息…'}
              {older === 'failed' && <>更早的消息载入失败 <button type="button" className="cv-text-btn" onClick={() => controller.loadOlder()}>重试</button></>}
              {OLDER[older]}
            </div>
          )}
          {rows.map((row) => (
            <Row
              key={row.id}
              row={row}
              bodyState={bodies[row.id]}
              beforeToggle={beforeToggle}
              onLoad={load}
              onFailed={onFailed}
            />
          ))}
          {rows.length > 0 && stopped && (
            <div className="cv-older" role="alert">
              {EMPTY[phase]}：{reasonText(error)} <button type="button" className="cv-text-btn" onClick={() => controller.retry()}>重试</button>
            </div>
          )}
        </div>
      </div>
      {rows.length === 0 && (
        <div className="cv-empty" role="status">
          <div>{EMPTY[phase] ?? '还没有消息'}</div>
          {error && phase !== 'ready' && <div className="cv-empty-reason">{reasonText(error)}</div>}
          {stopped && <button type="button" className="chr-btn-reset chr-btn" onClick={() => controller.retry()}>重试</button>}
        </div>
      )}
      {away && rows.length > 0 && <button type="button" className="cv-to-end" onClick={toEnd}>回到最新</button>}
    </div>
  );
}

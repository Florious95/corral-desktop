import { useState } from 'react';
import { loadPrompts, savePrompts } from '../../core/conversation/prompts.js';
import { safeRandomUUID } from '../../lib/uuid.js';
import { Dialog } from './layers.jsx';

const BLANK = { id: null, title: '', text: '' };

/** Templates kept on this computer, and the prompts the host offers. Inserting only appends to the draft. */
export default function PromptLibrary({ hostPrompts, onInsert, onClose }) {
  const [items, setItems] = useState(() => loadPrompts(localStorage));
  const [current, setCurrent] = useState(() => items[0] ?? BLANK);
  const [hint, setHint] = useState('保存在当前客户端；插入只追加草稿，不自动发送。');
  const fromHost = current.host === true;

  const save = () => {
    if (!current.title.trim() || Array.from(current.title).length > 120 || !current.text.trim()) {
      setHint('请填写名称（最多120字符）与内容。');
      return;
    }
    const saved = { ...current, id: current.id ?? safeRandomUUID() };
    const next = current.id ? items.map((item) => (item.id === saved.id ? saved : item)) : [...items, saved];
    if (!savePrompts(localStorage, next)) {
      setHint('未保存：最多100项、合计1MiB。');
      return;
    }
    setItems(next);
    setCurrent(saved);
    setHint('已保存');
  };
  const remove = () => {
    const next = items.filter((item) => item.id !== current.id);
    if (!savePrompts(localStorage, next)) {
      setHint('未保存：最多100项、合计1MiB。');
      return;
    }
    setItems(next);
    setCurrent(next[0] ?? BLANK);
    setHint('已删除');
  };
  const row = (item) => (
    <button key={item.id} type="button" className="cv-choice" aria-pressed={item.id === current.id} onClick={() => setCurrent(item)}>
      <span className="cv-ellipsis">{item.title}</span>
    </button>
  );

  return (
    <Dialog label="快捷指令与 Prompt 模板" className="cv-library" onClose={onClose}>
      <div className="chr-dialog-title">快捷指令与 Prompt 模板</div>
      <div className="chr-dialog-sub" role="status">{hint}</div>
      <div className="cv-library-body">
        <div className="cv-library-list">
          {items.map(row)}
          {hostPrompts.length > 0 && <div className="cv-menu-title">主机模板</div>}
          {hostPrompts.map((c) => row({ id: `/${c.name}`, title: `/${c.name}`, text: c.description, host: true }))}
        </div>
        <div className="cv-library-form">
          <input
            className="chr-input"
            aria-label="名称"
            placeholder="名称"
            value={current.title}
            readOnly={fromHost}
            onChange={(e) => setCurrent({ ...current, title: e.target.value })}
          />
          <textarea
            className="chr-input"
            aria-label="内容"
            placeholder="内容"
            value={current.text}
            readOnly={fromHost}
            onChange={(e) => setCurrent({ ...current, text: e.target.value })}
          />
        </div>
      </div>
      <div className="chr-actions">
        <button type="button" className="chr-btn-reset chr-btn" onClick={() => setCurrent(BLANK)}>新增</button>
        <button type="button" className="chr-btn-reset chr-btn" disabled={fromHost} onClick={save}>保存</button>
        <button type="button" className="chr-btn-reset chr-btn" disabled={fromHost || !current.id} onClick={remove}>删除</button>
        <span className="cv-head-space" />
        <button type="button" className="chr-btn-reset chr-btn" onClick={onClose}>关闭</button>
        <button
          type="button"
          className="chr-btn-reset chr-btn chr-btn-primary"
          disabled={!fromHost && !current.text.trim()}
          onClick={() => onInsert(fromHost ? `${current.title} ` : current.text)}
        >
          插入草稿
        </button>
      </div>
    </Dialog>
  );
}

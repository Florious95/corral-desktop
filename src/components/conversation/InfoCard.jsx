import { useEffect, useState } from 'react';
import { meterText } from '../../core/conversation/cards.js';

const UNKNOWN = '未知';

function Meter({ section }) {
  const { value, percent, reset } = meterText(section, Date.now());
  return (
    <>
      <div className="cv-level-head"><span>{section.label}</span><span className="cv-level-value">{value}</span></div>
      {percent !== null && (
        <div className="cv-level-bar" role="progressbar" aria-label={section.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} aria-valuetext={value}>
          <div style={{ width: `${percent}%` }} />
        </div>
      )}
      {reset && <div className="cv-level-note">{reset}</div>}
    </>
  );
}

function Section({ section }) {
  switch (section.kind) {
    case 'meter': return <Meter section={section} />;
    case 'kv':
      return (
        <dl className="cv-info-kv">
          {section.rows.map(({ key, value }, i) => <div key={i}><dt>{key}</dt><dd>{value ?? UNKNOWN}</dd></div>)}
        </dl>
      );
    case 'table':
      return (
        <div className="cv-table" tabIndex={0}>
          <table>
            <thead><tr>{section.columns.map((column, i) => <th key={i}>{column}</th>)}</tr></thead>
            <tbody>
              {section.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{cell ?? UNKNOWN}</td>)}</tr>)}
            </tbody>
          </table>
        </div>
      );
    case 'list': return <ul className="cv-info-list">{section.items.map((item, i) => <li key={i}>{item}</li>)}</ul>;
    default: return <div className="cv-info-text">{section.text}</div>;
  }
}

/** @param {Object} props.card what `parseInfoCard` returned; every text in it is shown as plain text */
export default function InfoCard({ card }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => navigator.clipboard.writeText(card.fallbackText).then(() => setCopied(true), () => {});
  return (
    <div className="cv-info" role="group" aria-label={card.title}>
      <div className="cv-info-head">
        <span className="cv-info-title">{card.title}</span>
        <button type="button" className="cv-text-btn" onClick={copy}>{copied ? '已复制' : '复制'}</button>
      </div>
      {card.sourceCommand !== null && <div className="cv-info-source">{card.sourceCommand}</div>}
      {card.sections.map((section, i) => <div key={i} className="cv-info-section"><Section section={section} /></div>)}
    </div>
  );
}

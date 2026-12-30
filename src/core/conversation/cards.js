/*
 * The host's generic information card. All or nothing: a card with one part this client cannot read is
 * no card at all, and its row shows the text that came with it.
 */

const UNITS = new Set(['percent', 'tokens', 'usd', 'requests', 'count']);
const MAX_TEXT = 4096;

const isString = (value) => typeof value === 'string';
const isId = (value) => isString(value) && value !== '';
const isCell = (value) => value === null || isString(value);
const isAmount = (value) => value === null || Number.isFinite(value);
const isTime = (value) => value === null || (isString(value) && !Number.isNaN(Date.parse(value)));
const isText = (value) => isString(value) && Array.from(value).length <= MAX_TEXT;
const isList = (value, limit, valid) => Array.isArray(value) && value.length <= limit && value.every(valid);

const SECTIONS = {
  meter: ({ label, used, limit, unit, resets_at: resetsAt }) => isString(label) && isAmount(used) && isAmount(limit)
    && UNITS.has(unit) && isTime(resetsAt) && { label, used, limit, unit, resetsAt },
  kv: ({ rows }) => isList(rows, 64, (row) => isString(row?.key) && isCell(row.value))
    && { rows: rows.map(({ key, value }) => ({ key, value })) },
  table: ({ columns, rows }) => isList(columns, 8, isString) && columns.length > 0
    && isList(rows, 100, (row) => isList(row, 8, isCell) && row.length === columns.length) && { columns, rows },
  list: ({ items }) => isList(items, 100, isString) && { items },
  text: ({ text }) => isText(text) && { text },
};

/** @returns {{title:string,sourceCommand:string|null,fallbackText:string,sections:Object[]}|null} */
export function parseInfoCard(card) {
  if (card?.schema_version !== 1 || card.type !== 'InfoCard' || !isId(card.card_id) || !isId(card.session_id)
    || !isId(card.locator) || !isId(card.revision) || !isString(card.summary) || card.raw_resource === undefined) return null;
  const { title, source_command: sourceCommand, fallback_text: fallbackText, sections } = card.body ?? {};
  if (!isString(title) || !isCell(sourceCommand) || !isText(fallbackText) || fallbackText === ''
    || !Array.isArray(sections) || sections.length > 16) return null;
  const parsed = sections.map((section) => {
    const fields = section && Object.hasOwn(SECTIONS, section.kind) && SECTIONS[section.kind](section);
    return fields ? { kind: section.kind, ...fields } : null;
  });
  return parsed.includes(null) ? null : { title, sourceCommand, fallbackText, sections: parsed };
}

const UNKNOWN = '未知';
const grouped = (value) => value.toLocaleString('en-US');

function amount(value, unit) {
  if (value === null) return UNKNOWN;
  switch (unit) {
    case 'percent': return `${Math.round(value * 10) / 10}%`;
    case 'usd': return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
    case 'requests': return `${grouped(value)} 次`;
    default: return grouped(value);
  }
}

function resetText(resetsAt, now) {
  if (!resetsAt) return null;
  const at = new Date(resetsAt);
  const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  const today = at.toDateString() === new Date(now).toDateString();
  return `${today ? '' : `${at.getMonth() + 1}月${at.getDate()}日 `}${time} 重置`;
}

/**
 * @param {number} now local clock, UTC milliseconds
 * @returns {{value:string,percent:number|null,reset:string|null}} `percent` null: there is no bar to draw
 */
export function meterText({ used, limit, unit, resetsAt }, now) {
  let percent = null;
  if (unit === 'percent') percent = used;
  else if (used !== null && limit !== null && limit > 0) percent = (used / limit) * 100;
  return {
    value: used === null && limit === null ? UNKNOWN : `${amount(used, unit)} / ${amount(limit, unit)}`,
    percent: percent === null ? null : Math.min(100, Math.max(0, percent)),
    reset: resetText(resetsAt, now),
  };
}

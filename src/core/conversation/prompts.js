/* Prompt templates kept on this computer: { id, title, text }. */

const KEY = 'corral.conversation.prompts.v1';
const MAX_ITEMS = 100;
const MAX_BYTES = 1 << 20;
const MAX_TITLE = 120;

const tooLarge = (raw) => new TextEncoder().encode(raw).length > MAX_BYTES;
const valid = (item) => typeof item?.id === 'string' && item.id !== ''
  && typeof item.title === 'string' && item.title.trim() !== '' && Array.from(item.title).length <= MAX_TITLE
  && typeof item.text === 'string' && item.text.trim() !== '';

export function loadPrompts(storage) {
  try {
    const raw = storage.getItem(KEY);
    if (!raw || tooLarge(raw)) return [];
    const items = JSON.parse(raw);
    return Array.isArray(items) && items.length <= MAX_ITEMS && items.every(valid)
      ? items.map(({ id, title, text }) => ({ id, title, text })) : [];
  } catch { return []; }
}

/** @returns {boolean} false: not saved, and the stored library is as it was */
export function savePrompts(storage, items) {
  if (!Array.isArray(items) || items.length > MAX_ITEMS || !items.every(valid)) return false;
  const raw = JSON.stringify(items.map(({ id, title, text }) => ({ id, title, text })));
  if (tooLarge(raw)) return false;
  try {
    storage.setItem(KEY, raw);
    return true;
  } catch { return false; }
}

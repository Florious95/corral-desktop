/*
 * Questions an agent is waiting on, oldest first. Nothing here ever answers one: an item leaves only
 * because the host settled it, the user's answer was accepted, or the subscription it came from ended.
 */

const METHODS = new Set(['confirm', 'select', 'permission', 'input', 'editor']);

const text = (value) => (typeof value === 'string' && value !== '' ? value : null);

function optionsOf(method, options) {
  if (!Array.isArray(options)) return [];
  if (method === 'select') return options.filter((o) => typeof o === 'string').map((o) => ({ value: o, label: o, kind: null }));
  if (method !== 'permission') return [];
  return options.filter((o) => text(o?.optionId)).map((o) => ({ value: o.optionId, label: text(o.name) ?? o.optionId, kind: text(o.kind) }));
}

/** @param {{now:()=>number}} opts */
export function createInteractions({ now }) {
  let items = Object.freeze([]);
  const set = (next) => { items = Object.freeze(next.map((item) => Object.freeze(item))); };
  const patch = (id, fields) => set(items.map((item) => (item.id === id ? { ...item, ...fields } : item)));
  const find = (id) => items.find((item) => item.id === id);

  return {
    get items() { return items; },

    /** An `extension_ui_request`. The same id again only updates what is shown. */
    request(event) {
      if (!METHODS.has(event?.method) || !text(event.id)) return false;
      const shown = {
        id: event.id,
        method: event.method,
        title: text(event.title),
        message: text(event.message),
        options: optionsOf(event.method, event.options),
        placeholder: text(event.placeholder),
        prefill: text(event.prefill),
        expiresAt: Number.isFinite(event.expiresAt) ? event.expiresAt : null,
      };
      if (find(event.id)) patch(event.id, shown);
      else set([...items, { ...shown, phase: 'open', error: null }]);
      return true;
    },

    /** An `interaction_resolved`: gone in whatever phase it is. @returns {boolean} whether it was here */
    resolve(event) {
      if (!find(event?.id)) return false;
      set(items.filter((item) => item.id !== event.id));
      return true;
    },

    /** The outcome of an answer: gone without an error, open for another answer with one. */
    settle(id, error = null) {
      if (!find(id)) return;
      if (error) patch(id, { phase: 'failed', error });
      else set(items.filter((item) => item.id !== id));
    },

    /** Claims the question for one answer. @returns {boolean} false while one is on its way, or past the deadline */
    begin(id) {
      const item = find(id);
      if (!item || item.phase === 'sending' || (item.expiresAt !== null && now() >= item.expiresAt)) return false;
      patch(id, { phase: 'sending', error: null });
      return true;
    },

    clear() { if (items.length > 0) set([]); },
  };
}

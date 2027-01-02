/*
 * Bounded display projection of one windowed conversation view.
 * HTTP pages are fixed at the snapshot and only fill history; contiguous live commits alone move
 * `appliedSeq`. Neither path overwrites a newer row revision or revives a removed row.
 * Pages, updates and items are the host's wire objects.
 */

import { parseSkillInvocation, skillPreviewName } from './skillInvocation.js';

const MAX_BODY_BYTES = 8 << 20;
const MAX_TOMBSTONES = 2048;
const MAX_PARKED = 256;

const utf8Length = (text) => new TextEncoder().encode(text).length;
const before = (a, b) => a.order_key < b.order_key || (a.order_key === b.order_key && a.id < b.id);
const validItem = (item) => typeof item?.id === 'string' && item.id !== '' && Number.isInteger(item.revision)
  && typeof item.order_key === 'string';

/** Rows are shared with the UI: one object per item revision and body, so an unchanged row keeps its identity. */
function toRow(item, body) {
  const deferred = item.body_state === 'deferred';
  const current = deferred && body?.revision === item.revision;
  // A previous revision may still be the fullest streaming output, but never reuse an old user request.
  const summary = item.summary || '';
  let text = current || (item.kind !== 'user' && body?.text.length > summary.length) ? body.text : summary;
  let skill;
  if (item.kind === 'user' && item.content_state !== 'observed_suffix') {
    if (current || item.body_state === 'complete') {
      const value = parseSkillInvocation(text);
      if (value) {
        text = value.displayText;
        skill = Object.freeze({ name: value.name, body: value.body, request: value.request });
      }
    } else {
      const name = skillPreviewName(text);
      if (name) {
        text = '/skill:' + name;
        skill = Object.freeze({ name });
      }
    }
  }
  return Object.freeze({
    id: item.id,
    kind: item.kind,
    text,
    ...(skill && { skill }),
    revision: item.revision,
    streaming: item.streaming === true,
    deferred: deferred && !current,
    redacted: item.redacted === true,
    images: item.image_count || 0,
    tool: item.kind === 'tool'
      ? Object.freeze({ id: item.tool_id || item.id, name: item.tool_name || '', phase: item.tool_phase || '' }) : null,
  });
}

export function createTranscript({ viewId, sourceEpoch, snapshotSeq, limit = 1500 }) {
  let entries = []; // { item, row } in display order
  let index = new Map(); // id → entry
  let cachedRows = null;
  let adopted = false;
  let appliedSeq = snapshotSeq;
  let beforeCursor = null;
  let hasOlder = false;
  let truncated = false;
  let partial = false;
  let buffered = [];
  const tombstones = new Set();
  const parked = new Map(); // live rows older than the loaded window, until their page arrives
  const bodies = new Map(); // id → { revision, text, bytes }, least recently used first
  let bodyBytes = 0;

  const owns = (page) => page?.view_id === viewId && page.source_epoch === sourceEpoch && page.snapshot_seq === snapshotSeq
    && Array.isArray(page.items ?? []) && (page.items ?? []).every(validItem);

  const dropBody = (id) => {
    bodyBytes -= bodies.get(id)?.bytes ?? 0;
    bodies.delete(id);
  };

  const insert = (item) => {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (before(entries[middle].item, item)) low = middle + 1;
      else high = middle;
    }
    const entry = { item, row: null };
    entries.splice(low, 0, entry);
    index.set(item.id, entry);
  };

  const take = (id) => {
    const entry = index.get(id);
    if (!entry) return;
    index.delete(id);
    entries.splice(entries.indexOf(entry), 1);
  };

  const remove = (id) => {
    parked.delete(id);
    tombstones.add(id);
    if (tombstones.size > MAX_TOMBSTONES) tombstones.delete(tombstones.values().next().value);
    dropBody(id);
    take(id);
  };

  const upsert = (item) => {
    const entry = index.get(item.id);
    if (entry) {
      if (item.revision < entry.item.revision) return;
      if (entry.item.order_key === item.order_key) {
        entry.item = item;
        entry.row = null;
        return;
      }
      take(item.id);
      insert(item);
      return;
    }
    tombstones.delete(item.id);
    // Never place a lone live row next to the loaded suffix of an older range.
    if (hasOlder && entries.length > 0 && item.order_key < entries[0].item.order_key) {
      const held = parked.get(item.id);
      if (held ? held.revision <= item.revision : parked.size < MAX_PARKED) parked.set(item.id, item);
      return;
    }
    insert(item);
  };

  /** Live growth past the bound drops the oldest rows; the host still has them. */
  const trim = () => {
    const excess = entries.length - limit;
    if (excess <= 0) return;
    for (const { item } of entries.splice(0, excess)) {
      index.delete(item.id);
      dropBody(item.id);
    }
    truncated = true;
    hasOlder = false;
  };

  const adoptItems = (items) => {
    for (const item of items) {
      if (index.has(item.id) || tombstones.has(item.id)) continue;
      const live = parked.get(item.id);
      parked.delete(item.id);
      insert(live && live.revision >= item.revision ? live : item);
    }
  };

  const adoptEnd = (page) => {
    beforeCursor = page.before_cursor || null;
    hasOlder = page.has_more_before === true && beforeCursor !== null && !truncated;
    partial = partial || page.source_omitted === true || (page.history_support ?? 'complete') !== 'complete';
    cachedRows = null;
  };

  const commit = (update) => {
    for (const id of update.removes ?? []) remove(id);
    for (const item of update.upserts ?? []) if (validItem(item)) upsert(item);
    appliedSeq = update.commit_seq;
    trim();
    cachedRows = null;
  };

  return {
    get appliedSeq() { return appliedSeq; },
    get beforeCursor() { return beforeCursor; },
    get hasOlder() { return hasOlder; },
    /** Rows were dropped or left on the host because of the local display limit. */
    get truncated() { return truncated; },
    /** The host itself has only part of the history. */
    get partial() { return partial; },
    get adopted() { return adopted; },

    /** The newest page, once; commits buffered while it was on its way follow it in order. */
    adoptInitial(page) {
      if (adopted || !owns(page)) return false;
      adopted = true;
      adoptItems(page.items ?? []);
      adoptEnd(page);
      trim();
      for (const update of buffered) commit(update);
      buffered = [];
      return true;
    },

    /** The page before `beforeCursor`. Rows already here win over its fixed copies. */
    adoptOlder(page) {
      if (!adopted || !hasOlder || !owns(page) || (page.before_cursor || null) === beforeCursor) return false;
      const items = page.items ?? [];
      const fresh = items.filter((item) => !index.has(item.id) && !tombstones.has(item.id)).sort((a, b) => (before(a, b) ? -1 : 1));
      const room = Math.max(0, limit - entries.length);
      if (fresh.length > room) truncated = true;
      adoptItems(fresh.slice(Math.max(0, fresh.length - room)));
      adoptEnd(page);
      return true;
    },

    applyUpdate(update) {
      if (update?.view_id !== viewId || update.source_epoch !== sourceEpoch) return 'ignored';
      const expected = buffered.length > 0 ? buffered[buffered.length - 1].commit_seq : appliedSeq;
      if (update.base_seq !== expected || !(update.commit_seq > update.base_seq)) return 'gap';
      if (!adopted) {
        buffered.push(update);
        return 'buffered';
      }
      commit(update);
      return 'applied';
    },

    /** Commits held back until the initial page. */
    get buffered() { return buffered.length; },

    item: (id) => index.get(id)?.item,
    hasBody: (id) => bodies.has(id),

    /** Keeps a full text fetched for exactly `revision` of a row still shown. */
    storeBody(id, revision, text) {
      const entry = index.get(id);
      const bytes = utf8Length(text);
      if (!entry || entry.item.revision < revision || bodies.get(id)?.revision > revision || bytes > MAX_BODY_BYTES) return false;
      dropBody(id);
      bodies.set(id, { revision, text, bytes });
      bodyBytes += bytes;
      for (const victim of bodies.keys()) {
        if (bodyBytes <= MAX_BODY_BYTES) break;
        if (victim === id) continue;
        dropBody(victim);
        const dropped = index.get(victim);
        if (dropped) dropped.row = null;
      }
      entry.row = null;
      cachedRows = null;
      return true;
    },

    rows() {
      cachedRows ??= Object.freeze(entries.map((entry) => (entry.row ??= toRow(entry.item, bodies.get(entry.item.id)))));
      return cachedRows;
    },
  };
}

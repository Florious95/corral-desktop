// Information cards: what is read, how numbers are written, what is shown instead of a card that cannot be read.
// Contract: shared:conversation/infocard, win:diff/conversation/gui. All data is scripted: REPLAY_ONLY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUI, SECTIONS, WINDOWED, infoCard, item, load, rig } from './conversation-fixture.js';
import { chat, all, nameIn, text } from './conversation-app-fixture.js';

const { parseInfoCard, meterText } = await load('../src/core/conversation/cards.js');
const meter = (over = {}) => ({ kind: 'meter', label: '额度', used: 42, limit: 100, unit: 'percent', resets_at: null, ...over });
const NOW = new Date(2026, 11, 29, 9, 0).getTime();
/** One meter as the host sends it, read and written out. Blanks do not matter. */
function shown(over, now = NOW) {
  const card = parseInfoCard(infoCard({ sections: [meter(over)] }));
  assert.ok(card, `the card is read: ${JSON.stringify(over)}`);
  const out = meterText(card.sections[0], now);
  return { ...out, value: out.value.replace(/\s/g, '') };
}

test('a card gives its title, command, text and sections', () => {
  const card = parseInfoCard(infoCard());
  assert.ok(card, 'a valid card is read');
  assert.deepEqual([card.title, card.sourceCommand, card.fallbackText], ['用量与额度', '/usage', '本周额度 42.5%']);
  assert.deepEqual(card.sections.map((s) => s.kind), SECTIONS.map((s) => s.kind));
  assert.deepEqual([card.sections[1].used, card.sections[1].limit], [1.5, null], 'what is not known stays null');
  assert.ok('resetsAt' in card.sections[0] && !('resets_at' in card.sections[0]));
  assert.equal(parseInfoCard(infoCard({ source_command: null }))?.sourceCommand, null);
});
test('a card with anything unreadable is not read at all, not even in part', () => {
  assert.ok(parseInfoCard(infoCard()), 'the card these are made from is read');
  const without = (name) => { const c = infoCard(); delete c[name]; return c; };
  const section = (s) => infoCard({ sections: [meter(), s] });
  const many = (n, x) => Array.from({ length: n }, () => x);
  const bad = {
    'another version': infoCard({}, { schema_version: 2 }), 'another type': infoCard({}, { type: 'FileDiffCard' }), 'locator is a number': infoCard({}, { locator: 5 }),
    'no title': infoCard({ title: undefined }), 'empty text': infoCard({ fallback_text: '' }), 'command is a number': infoCard({ source_command: 3 }), 'sections are no list': infoCard({ sections: {} }),
    'unknown section': section({ kind: 'chart', data: [] }), 'unknown unit': section(meter({ unit: 'bananas' })), 'a number as text': section(meter({ used: '42' })),
    'row without key': section({ kind: 'kv', rows: [{ value: 'x' }] }), '17 sections': infoCard({ sections: many(17, meter()) }),
    '65 pairs': section({ kind: 'kv', rows: many(65, { key: 'k', value: 'v' }) }), '9 columns': section({ kind: 'table', columns: many(9, 'c'), rows: [] }),
    '101 rows': section({ kind: 'table', columns: ['c'], rows: many(101, ['x']) }), '101 items': section({ kind: 'list', items: many(101, 'x') }), 'long text': section({ kind: 'text', text: 'x'.repeat(4097) }),
    'long fallback': infoCard({ fallback_text: 'x'.repeat(4097) }), nothing: null, 'a string': 'InfoCard',
    ...Object.fromEntries(['schema_version', 'type', 'card_id', 'session_id', 'revision', 'summary', 'body'].map((name) => [`no ${name}`, without(name)])),
  };
  assert.deepEqual(Object.keys(bad).filter((what) => parseInfoCard(bad[what]) !== null), []);
});
test('the largest card allowed is still read', () => {
  const many = (n, x) => Array.from({ length: n }, () => x);
  const card = parseInfoCard(infoCard({ fallback_text: 'x'.repeat(4096), sections: [{ kind: 'kv', rows: many(64, { key: 'k', value: 'v' }) }, { kind: 'table', columns: many(8, 'c'), rows: many(100, many(8, 'x')) }, { kind: 'list', items: many(100, 'x') }, { kind: 'text', text: 'x'.repeat(4096) }, ...many(12, meter())] }));
  assert.equal(card?.sections.length, 16);
});
test('numbers are written by their unit', () => {
  for (const [over, want] of [
    [{ unit: 'percent', used: 42.5 }, /^42\.5%/], [{ unit: 'percent', used: 42 }, /^42%/], [{ unit: 'percent', used: 42.34 }, /^42\.3%/],
    [{ unit: 'usd', used: 1.5, limit: 20 }, /^\$1\.50\/\$20\.00$/], [{ unit: 'usd', used: 0.0042, limit: 20 }, /^\$0\.0042\/\$20\.00$/],
    [{ unit: 'tokens', used: 1234567, limit: 2000000 }, /^1,234,567\/2,000,000$/], [{ unit: 'requests', used: 1200, limit: 5000 }, /^1,200次\/5,000次$/], [{ unit: 'count', used: 3, limit: 4 }, /^3\/4$/],
  ]) assert.match(shown(over).value, want, JSON.stringify(over));
});
test('what the host does not know is 未知, never 0, and gives no share', () => {
  assert.deepEqual([shown({ unit: 'tokens', used: 12, limit: null }).value, shown({ unit: 'tokens', used: 12, limit: null }).percent], ['12/未知', null]);
  assert.deepEqual([shown({ unit: 'tokens', used: null, limit: 100 }).value, shown({ unit: 'tokens', used: null, limit: 100 }).percent], ['未知/100', null]);
  assert.deepEqual([shown({ unit: 'usd', used: null, limit: null }).value, shown({ unit: 'usd', used: null, limit: null }).percent], ['未知', null]);
  assert.deepEqual([shown({ unit: 'percent', used: null, limit: null }).value, shown({ unit: 'percent', used: null, limit: null }).percent], ['未知', null]);
  assert.deepEqual([shown({ unit: 'tokens', used: 0, limit: 100 }).value, shown({ unit: 'tokens', used: 0, limit: 100 }).percent], ['0/100', 0], 'a real zero stays one');
});
test('the bar follows the share, stops when full and needs a limit above zero', () => {
  assert.equal(shown({ unit: 'percent', used: 42.5, limit: null }).percent, 42.5, 'a percentage is its own share');
  assert.equal(shown({ unit: 'tokens', used: 50, limit: 200 }).percent, 25);
  assert.equal(shown({ unit: 'tokens', used: 50, limit: 0 }).percent, null);
  const over = shown({ unit: 'tokens', used: 300, limit: 200 });
  assert.deepEqual([over.percent, over.value], [100, '300/200'], 'the numbers stay true');
});
test('the time of the reset is local, with the date when it is not today', () => {
  const at = (...d) => shown({ resets_at: new Date(...d).toISOString() }).reset;
  assert.match(String(at(2026, 11, 29, 18, 5)), /^18:05\s*重置$/);
  const later = String(at(2026, 11, 31, 8, 0));
  assert.match(later, /08:00\s*重置$/);
  assert.match(later, /12\D+31/);
  assert.equal(shown({ resets_at: null }).reset, null);
});

/* ——— in the conversation ——— */
const row = (r, id) => { const found = r.state().rows.find((x) => x.id === id); assert.ok(found, `row ${id} is there`); return found; };
test('a row carries its card, a newer revision replaces the whole card, and other rows have none', async (t) => {
  const r = rig(t, { caps: GUI });
  r.page = [item('a', 'k1', '普通'), item('c', 'k2', '本周额度 42.5%', { kind: 'notice', card: infoCard() })];
  await r.gui();
  assert.equal(row(r, 'a').card, null);
  assert.match(JSON.stringify(row(r, 'c').card ?? null), /用量与额度/);
  await r.update(10, 11, { upserts: [item('c', 'k2', '新的额度', { kind: 'notice', revision: 2, card: infoCard({ title: '新的标题', sections: [meter()] }, { revision: 'c'.repeat(64) }) })] });
  const next = JSON.stringify(row(r, 'c').card);
  assert.ok(next.includes('新的标题') && !next.includes('本月花费'), next);
  assert.equal(r.state().rows.length, 2);
  const plain = await rig(t, { caps: ['conversation_v1'] }).gui();
  await plain.event({ type: 'extension_ui_request', id: 'n', method: 'notify', message: '只是告知' });
  assert.deepEqual(plain.state().rows.map((x) => x.card), [null], 'a host without history pages has none either');
});
const showing = async (t, over, options = {}) => (await chat(t, { caps: GUI, provider: 'codex', page: [item('a', 'k1', '前一行'), item('c', 'k2', '附带的完整文字', { kind: 'notice', ...over }), item('z', 'k3', '后一行')], ...options })).open();

test('a card is drawn from its sections, by a neutral name, with unknown values said', async (t) => {
  const u = await showing(t, { card: infoCard() });
  const card = u.named('group', '用量与额度');
  assert.ok(card, 'the card is a group named by its title');
  const words = text(card);
  for (const part of ['用量与额度', '/usage', '本周额度', '42.5%', '$1.50', '套餐', '团队', '席位', '未知', '模型', '甲模型', '第二项', '以上为脚本数据']) assert.ok(words.includes(part), part);
  assert.doesNotMatch(words, /\$0|codex/i, 'nothing invented, no name of the Agent');
  const bars = all(card, (n) => n.attrs.role === 'progressbar');
  assert.deepEqual(bars.map((n) => Number(n.attrs['aria-valuenow'])), [42.5], 'no bar without a limit');
  assert.ok(u.says('前一行') && u.says('后一行') && !u.says('附带的完整文字'));
});
test('the words of a card are plain text', async (t) => {
  const u = await showing(t, { card: infoCard({ title: '**标题** <b>x</b>', sections: [{ kind: 'text', text: '[链接](https://example.com) https://example.com' }] }) });
  const card = u.named('group', '**标题** <b>x</b>');
  assert.ok(card, 'the title is shown as written');
  assert.ok(text(card).includes('[链接](https://example.com) https://example.com'));
  assert.deepEqual(all(card, (n) => n.tag === 'a' || n.attrs.role === 'link' || n.props?.dangerouslySetInnerHTML), []);
});
test('the same card looks the same for every Agent', async (t) => {
  const drawn = [];
  for (const provider of ['codex', 'claude_code', 'an_agent_of_the_future']) {
    const u = await showing(t, { card: infoCard() }, { provider });
    const card = u.named('group', '用量与额度');
    assert.ok(card, `${provider} gets the card`);
    drawn.push(text(card));
  }
  assert.equal(new Set(drawn).size, 1);
});
test('instead of a card that cannot be read its text is shown; the row and the connection stay', async (t) => {
  const ok = await showing(t, { card: infoCard() });
  assert.ok(ok.named('group', '用量与额度'), 'a good card is drawn');
  for (const [what, over] of Object.entries({
    'bad section': { card: infoCard({ sections: [meter(), { kind: 'chart' }] }) }, 'left out by the host': { card_omitted: true }, 'not a card': { card: 'x' }, 'another type': { card: infoCard({}, { type: 'FileDiffCard' }) },
  })) {
    const u = await showing(t, over);
    assert.ok(u.says('附带的完整文字'), `${what}: its text`);
    assert.equal(u.named('group', '用量与额度'), undefined, `${what}: no half of a card`);
    assert.ok(u.says('前一行') && u.says('后一行') && u.composer() && u.wire.closeCount === 0, what);
  }
});
test('a host without cards shows the same result as text', async (t) => {
  const u = await showing(t, {}, { caps: WINDOWED });
  assert.ok(u.says('附带的完整文字') && !all(u.pane(), (n) => n.attrs.role === 'progressbar').length);
});
test('a long table scrolls inside its card', async (t) => {
  const { MODES, computed, ancestors } = await import('./css-cascade.js');
  const u = await showing(t, { card: infoCard({ sections: [{ kind: 'table', columns: Array.from({ length: 8 }, (_, i) => `很长的列名称${i}`), rows: [] }] }) });
  const card = u.named('group', '用量与额度');
  assert.ok(card, 'the card is drawn');
  const cell = u.at('很长的列名称7', card), path = ancestors(cell);
  assert.ok(path.slice(0, path.indexOf(card) + 1).some((n) => ['auto', 'scroll'].includes(computed(n, MODES[0]).get('overflow-x') ?? computed(n, MODES[0]).get('overflow'))), nameIn(u.dom(), card));
});

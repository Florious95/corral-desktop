// Text of conversation rows and the local prompt library. Contract: shared:conversation/{render,catalogs}, win:diff/conversation/modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, memory } from './conversation-fixture.js';

const { parseMarkdown, safeLink, highlight, clipToolOutput } = await load('../src/lib/conversationMarkdown.js');
const { loadPrompts, savePrompts } = await load('../src/core/conversation/prompts.js');
const KEY = 'corral.conversation.prompts.v1';

test('only web addresses with a host and mail addresses can be opened', () => {
  for (const ok of ['https://example.com/a?b=1#c', 'http://example.com', 'mailto:a@example.com']) assert.ok(safeLink(ok), ok);
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\nscript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'vbscript:x', 'ftp://example.com', 'http://', 'https:///x', '//example.com', '/etc/passwd', 'notes.md', '', null, undefined]) {
    assert.equal(safeLink(bad), null, String(bad));
  }
});
test('text becomes blocks; plain, unclosed and empty text is never lost or fatal', () => {
  const source = '# 标题\n\n段落\n\n- 一\n1. 二\n> 引用\n\n---\n\n| a | b |\n|:--|--:|\n| x | y |\n\n\x60\x60\x60js\nlet a\n\x60\x60\x60';
  const blocks = parseMarkdown(source);
  assert.ok(Array.isArray(blocks) && blocks.length >= 7, 'heading, paragraph, items, quote, rule, table and code');
  assert.deepEqual(parseMarkdown(''), []);
  assert.match(JSON.stringify(parseMarkdown('前\n\x60\x60\x60py\nprint(1)')), /print\(1\)/);
  assert.match(JSON.stringify(parseMarkdown('**粗 和 \x60码')), /\*\*粗 和 \x60码/, 'unclosed marks stay as typed');
  assert.deepEqual(parseMarkdown(source), blocks, 'the same text gives the same result');
});
test('colouring tells keywords, strings, numbers and comments apart and changes no character', () => {
  const code = 'const x = "s"; // 注释\nreturn 42;\n\t<b>&amp;';
  const parts = highlight(code, 'js');
  assert.equal(parts.map((p) => p.text).join(''), code);
  const kindOf = (s) => parts.find((p) => p.text.includes(s)).kind;
  assert.equal(new Set(['const', '"s"', '42', '注释'].map(kindOf)).size, 4);
  for (const [text, language] of [['anything at all', 'no-such-language'], ['x = 1', undefined], ['', 'js'], ['"open string', 'js'], ['/* open', 'js']]) {
    assert.equal(highlight(text, language).map((p) => p.text).join(''), text, String(language));
  }
});
test('tool output is cut after 600 lines or 96 KiB, and says how much is shown', () => {
  const lines = (n, s = 'x') => Array.from({ length: n }, (_, i) => s + i).join('\n');
  assert.deepEqual(clipToolOutput('short'), { text: 'short', shownLines: 1, totalLines: 1, clipped: false });
  assert.deepEqual([clipToolOutput(lines(600)).clipped, clipToolOutput(lines(600)).text], [false, lines(600)]);
  const long = clipToolOutput(lines(700));
  assert.deepEqual([long.text.trimEnd(), long.shownLines, long.totalLines, long.clipped], [lines(600), 600, 700, true]);
  const wide = clipToolOutput(Array.from({ length: 200 }, () => '汉'.repeat(400)).join('\n'));
  assert.deepEqual([wide.clipped, wide.totalLines, wide.shownLines < 200], [true, 200, true]);
  const size = new TextEncoder().encode(wide.text).length;
  assert.ok(size <= 96 * 1024 && size > 90 * 1024, `${size} bytes`);
  assert.ok(!wide.text.includes('\ufffd'), 'no character is cut in half');
});
test('prompt templates are kept under their own key and read back in order', () => {
  const s = memory(), items = [{ id: '1', title: '甲', text: '第一\n行' }, { id: '2', title: '乙', text: '二' }];
  assert.deepEqual(loadPrompts(s), []);
  assert.equal(savePrompts(s, items), true);
  assert.deepEqual([loadPrompts(s), [...s.m.keys()]], [items, [KEY]]);
});
test('a damaged library reads as empty', () => {
  for (const bad of ['{', 'null', '{"a":1}', '"x"', '42']) { const s = memory(); s.setItem(KEY, bad); assert.deepEqual(loadPrompts(s), [], bad); }
  assert.deepEqual(loadPrompts({ getItem() { throw new Error('denied'); } }), []);
});
test('an invalid or oversized library is refused and the saved one stays', () => {
  const good = [{ id: '1', title: '甲', text: '一' }], one = (over) => [{ id: '1', title: '甲', text: '一', ...over }];
  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i), title: 't', text: 'x' }));
  for (const [what, items] of Object.entries({ 'no title': one({ title: '  ' }), 'no text': one({ text: '' }), 'long title': one({ title: '题'.repeat(121) }), '101 items': many(101), 'over 1 MiB': one({ text: '汉'.repeat(400_000) }) })) {
    const s = memory();
    savePrompts(s, good);
    assert.equal(savePrompts(s, items), false, what);
    assert.deepEqual(loadPrompts(s), good, what);
  }
  assert.equal(savePrompts(memory(), many(100)), true);
  assert.equal(savePrompts(memory(), one({ title: '题'.repeat(120) })), true);
  assert.equal(savePrompts({ getItem: () => null, setItem() { throw new Error('full'); } }, good), false, 'a full store is reported');
});

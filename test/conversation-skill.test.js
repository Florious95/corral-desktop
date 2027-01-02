import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSkillInvocation, skillPreviewName } from '../src/core/conversation/skillInvocation.js';

const head = '<skill name="review" location="/s/review/SKILL.md">\n';
const marker = 'References are relative to ';
const body = '写 </skill> 结尾。\n  </skill>\n</skill> 是结束标记\n</skill>\n紧接着的字\n最后一行';
const whole = head + body + '\n</skill>';

test('the first closing line followed by EOF or a blank line wins; only the outside of the request is trimmed', () => {
  for (const [tail, request] of [['', ''], ['\n\n  \n\t', ''], ['\n\n \n 第一行\n\n  第二行 🙂 \n', '第一行\n\n  第二行 🙂'], ['\n\n解释：\n</skill>\n\n再总结', '解释：\n</skill>\n\n再总结']]) {
    assert.deepEqual(parseSkillInvocation(whole + tail), {
      name: 'review', body, request, displayText: '/skill:review' + (request ? '\n\n' + request : ''),
    });
  }
  assert.deepEqual(parseSkillInvocation('<skill name="没装过 的/技能" location="位置">\n\n</skill>'), {
    name: '没装过 的/技能', body: '', request: '', displayText: '/skill:没装过 的/技能',
  });
});

test('only the exact whole form is a skill, not a typed command, suffix, quote or broken tag', () => {
  for (const input of ['', 'plain', '/skill:review 请看', '请看 ' + whole, '\n' + whole, ' ' + whole, '> ' + whole,
    '</skill>\n\n请看', '后半截\n</skill>', head + '正文', head + '正文 </skill>\n\n请看', whole + '\n', whole + '\n请看', whole + '请看',
    ...['<skill name="" location="/s">', '<skill name="review" location="">', '<skill name="review">',
      '<skill location="/s" name="review">', '<skill name="re\nview" location="/s">', '<skill name="review" location="/s\n/t">',
      '<skill name="re"view" location="/s">', '<skill name="review" location="/s"/t">', '<skill name="review" location="/s" extra="1">',
      '<skill name="review" location="/s">正文', '<Skill name="review" location="/s">'].map((s) => s + '\n正文\n</skill>'),
  ]) assert.equal(parseSkillInvocation(input), null, input);
});

test('only certain cuts give a name, including a cut location, the exact header and every prefix of Pi’s marker', () => {
  const raw = head + marker + '/s/review.\n\n正文很长';
  for (let i = head.length - 1; i <= raw.length; i++) assert.equal(skillPreviewName(raw.slice(0, i)), 'review');
  for (const cut of ['', '/', '/很长的/位置 带空格']) assert.equal(skillPreviewName('<skill name="review" location="' + cut), 'review');
  for (const s of [whole, whole + '\n\n请求', raw + '\n</skill>']) assert.equal(skillPreviewName(s), 'review');
  for (const s of ['', 'plain', '<skill name="rev', '<skill name="review"', '<skill name="" location="/s',
    '<skill name="review" location="/s\n/t', '<skill name="review" location="/s" extra', head + '正文的开头',
    head + 'References are here', '引用 ' + head + marker, '后半截\n</skill>\n\n请看']) assert.equal(skillPreviewName(s), null, s);
});

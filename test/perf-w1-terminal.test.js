// Real xterm in the in-memory page. Contracts: shared:draw/suspend, win:diff/draw/settling,
// win:diff/session/firstgrid.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as page from './perf-dom.js';
import { TerminalView } from '../src/term/TerminalView.js';
import { clearFontMetricsCache } from '../src/term/fontMetrics.js';
import { setNativeEngineForTests, resetNativeEngineForTests } from '../src/core/nativeCapabilities.js';

setNativeEngineForTests({ platform: 'windows' });
after(resetNativeEngineForTests);

const bytes = (s) => new TextEncoder().encode(s);
async function terminal(t, opts = {}, { width = 800, height = 400, before = () => {} } = {}) {
  const host = document.createElement('div');
  Object.assign(host.style, { width: `${width}px`, height: `${height}px` });
  document.body.appendChild(host);
  const view = new TerminalView(host, { disableWebgl: true, fontFamily: 'Consolas', ...opts });
  let draws = 0;
  view.term.onRender(() => { draws += 1; });
  before(view);
  view.open();
  t.after(() => { view.dispose(); host.remove(); });
  await view.readyWebgl;
  await page.sleep(20);
  return { view, host, draws: () => draws, screen: () => host.querySelector('.xterm-rows').textContent };
}
async function print(view, from, to) {
  for (let i = from; i <= to; i++) {
    view.writeDelta(bytes(`line ${i}\r\n`));
    if (i % 10 === 0) await page.sleep(2);
  }
  await page.sleep(100); // a frame takes several timers, and Windows rounds each one up to 16 ms
}

test('a terminal that starts hidden takes 200 pieces of output without drawing, and its first reveal shows the last of it', async (t) => {
  const { view, draws, screen } = await terminal(t, { renderSleep: true });
  page.reportOnScreen(); // the renderer's own visibility check answers after opening
  const before = draws();
  await print(view, 1, 200);
  assert.equal(draws() - before, 0, 'draws while it was never shown');
  view.setRenderSleep(false);
  await page.sleep(30);
  assert.match(screen(), /line 200/);
  assert.ok(draws() > before, 'the reveal draws');
});

test('a hidden terminal stays undrawn when the renderer reports it on screen again after a resize', async (t) => {
  const { view, host, draws, screen } = await terminal(t);
  await print(view, 1, 5);
  assert.match(screen(), /line 5/, 'a shown terminal draws');
  view.setRenderSleep(true);
  host.style.width = '640px';
  view.fit({ immediate: true, sync: true });
  page.reportOnScreen();
  const before = draws();
  await print(view, 6, 60);
  assert.equal(draws() - before, 0, 'draws while hidden');
  view.setRenderSleep(false);
  await page.sleep(30);
  assert.match(screen(), /line 60/);
  await print(view, 61, 62);
  assert.match(screen(), /line 62/, 'and it goes on drawing');
});

for (const hidden of [false, true]) {
  test(`changing the columns of a ${hidden ? 'hidden' : 'shown'} terminal announces no option change and rebuilds no style sheet`, async (t) => {
    const { view, host } = await terminal(t);
    await print(view, 1, 3);
    if (hidden) view.setRenderSleep(true);
    const announced = [];
    view.term._core.optionsService.onOptionChange((name) => announced.push(name));
    const sheets = page.themeSheets();
    for (const width of [640, 720]) {
      host.style.width = `${width}px`;
      view.fit({ immediate: true, sync: true });
      assert.equal(view.cols, width / 8);
    }
    await page.sleep(20);
    assert.deepEqual({ announced, sheets: page.themeSheets() - sheets }, { announced: [], sheets: 0 });
    view.setRenderSleep(false);
    await page.sleep(20);
    assert.match(host.querySelector('.xterm-rows').textContent, /line 1.*line 3/, 'the painted rows are kept');
  });
}

test('a font size change still announces itself and rebuilds the style sheet', async (t) => {
  const { view, host } = await terminal(t);
  host.style.width = '640px';
  view.fit({ immediate: true, sync: true });
  const announced = [];
  view.term._core.optionsService.onOptionChange((name) => announced.push(name));
  const sheets = page.themeSheets();
  view.updateFont({ fontFamily: 'Consolas', fontSize: 16 });
  await page.sleep(20);
  assert.ok(announced.includes('fontSize'));
  assert.ok(page.themeSheets() > sheets);
});

test('the option borrowed for a column change is given back, also when the resize fails', async (t) => {
  const { view, host } = await terminal(t);
  const original = view.term.options.windowsPty;
  host.style.width = '640px';
  view.fit({ immediate: true, sync: true });
  assert.deepEqual(view.term.options.windowsPty, original);
  const resize = view.term.resize;
  view.term.resize = () => { throw new Error('resize failed'); };
  host.style.width = '480px';
  assert.throws(() => view.fit({ immediate: true, sync: true }), /resize failed/);
  view.term.resize = resize;
  assert.deepEqual(view.term.options.windowsPty, original);
});

test('five terminals in one font measure its row height once; a new size and a loaded font measure again', async (t) => {
  clearFontMetricsCache();
  const from = page.stats.rowMeasures;
  const opened = [];
  for (let i = 0; i < 5; i++) opened.push(await terminal(t, { fontFamily: 'Cascadia Mono', fontSize: 15 }));
  assert.equal(page.stats.rowMeasures - from, 1);
  const sized = page.stats.rowMeasures;
  opened[0].view.updateFont({ fontFamily: 'Cascadia Mono', fontSize: 18 });
  await page.sleep(10);
  assert.ok(page.stats.rowMeasures > sized, 'a size never measured before');
  const loaded = page.stats.rowMeasures;
  page.fontsLoaded();
  await page.sleep(10);
  assert.ok(page.stats.rowMeasures > loaded, 'a font that has just loaded may be taller than its stand-in');
});

test('without a graphics add-on a ready terminal asks for no extra full repaint, and its first content still shows', async (t) => {
  const repaints = [];
  const { view, screen } = await terminal(t, {}, { before: (v) => {
    const refresh = v.term.refresh;
    v.term.refresh = (...rows) => { repaints.push(rows); return refresh.apply(v.term, rows); };
  } });
  assert.deepEqual(repaints, []);
  view.writeSnapshot(bytes('first content'));
  await page.sleep(30);
  assert.match(screen(), /first content/);
});

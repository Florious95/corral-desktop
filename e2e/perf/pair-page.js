/*
 * What a person could read, frame by frame. A session is on screen when its own
 * first line, "<name> <rows>x<columns>", stands in the rows of its visible pane.
 * No product hook is used. Times are epoch milliseconds of the frame after the
 * one in which the content was found, so it had been painted by then.
 */
(() => {
  const at = {}, epoch = (t) => performance.timeOrigin + t;
  for (const type of ['pointerdown', 'input']) addEventListener(type, (e) => { at[type] = epoch(e.timeStamp); }, true);
  addEventListener('resize', () => { at.resize = epoch(performance.now()); });
  const look = ({ uid, name }) => {
    const el = [...document.querySelectorAll('.pane-host')].find((x) => x.dataset.paneUid === uid);
    if (!el || el.classList.contains('is-hidden') || !el.offsetWidth || getComputedStyle(el).visibility === 'hidden') return { shown: false, lines: [] };
    const lines = [...el.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent.replace(/\u00a0/g, ' ').trimEnd());
    return { shown: true, lines, wrong: lines.some((l) => { const m = /^(PERF-\d+) /.exec(l); return m && m[1] !== name; }), size: lines.map((l) => /^PERF-\d+ (\d+x\d+)$/.exec(l)).find(Boolean)?.[1] ?? null };
  };
  const frames = (each) => new Promise((resolve) => {
    let last = null, gap = 0;
    const tick = (now) => { if (last !== null) gap = Math.max(gap, now - last); last = now; const r = each(now); if (r) resolve({ ...r, gap: Math.round(gap) }); else requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  window.__pair = {
    at,
    read: (target) => look(target),
    /** Until every target can be read (and holds "text", if asked); then 200 ms more, looking for flashes. Null when time runs out. */
    watch(targets, ms = 8000) {
      const end = performance.now() + ms;
      let found = 0, t = null, wrong = false, blank = 0;
      return frames((now) => {
        const seen = targets.map((x) => ({ ...look(x), text: x.text }));
        wrong ||= seen.some((s) => s.wrong);
        if (found && t === null) t = epoch(now);
        if (found && seen.some((s) => !s.size)) blank += 1;
        if (!found && seen.every((s) => s.size && (!s.text || s.lines.some((l) => l.includes(s.text))))) found = now;
        if (found && now - found > 200) return { t, wrong, blank, sizes: seen.map((s) => s.size) };
        return now > end ? { t: null, wrong, blank, seen: seen.map((s) => ({ shown: s.shown, size: s.size })) } : null;
      });
    },
    /** Until the size each target prints has changed and then stayed for 500 ms. t is the frame of the last change. */
    settle(targets, ms = 6000) {
      const end = performance.now() + ms, first = targets.map((x) => look(x).size), previous = [...first], steps = [];
      let changed = null, t = null, wrong = false;
      return frames((now) => {
        const seen = targets.map(look), sizes = seen.map((s) => s.size);
        wrong ||= seen.some((s) => s.wrong);
        if (changed !== null && t === null) t = epoch(now);
        if (sizes.some((s, i) => s && s !== previous[i])) { sizes.forEach((s, i) => { if (s) previous[i] = s; }); changed = now; t = null; steps.push([Math.round(epoch(now)), ...sizes]); }
        if (changed !== null && now - changed > 500 && sizes.every((s, i) => s && s !== first[i])) return { t, wrong, sizes, steps, stopped: at.resize };
        return now > end ? { t: null, wrong, first, sizes } : null;
      });
    },
    /** Until the last line of the finished screen names the new size as well, and stays for 500 ms. t: the first new line, final: the last. */
    finish(target, ms = 8000) {
      const end = performance.now() + ms, before = look(target).size ?? null;
      let first = null, t = null, size = null, done = null, final = null, wrong = false;
      return frames((now) => {
        const s = look(target);
        wrong ||= !!s.wrong;
        if (first !== null && t === null) t = epoch(now);
        if (done !== null && final === null) final = epoch(now);
        if (s.size && s.size !== before) first ??= now;
        const whole = s.size && s.size !== before && s.lines.includes('end ' + s.size) ? s.size : null;
        if (whole !== size) { size = whole; done = whole ? now : null; final = null; }
        if (done !== null && now - done > 500) return { t, final, wrong, size };
        return now > end ? { t: null, wrong, before, size: s.size } : null;
      });
    },
    /** A bad sample: every click is answered late. */
    slow(ms) { addEventListener('click', () => { const end = performance.now() + ms; while (performance.now() < end); }, true); },
  };
  return true;
})()

/*
 * When this page asked for what, and what came back: times, sizes and tmux's own pane
 * numbers. Never text, names, tokens or paths. Put in before the page opens its
 * connection; only for runs that are not scored.
 */
(() => {
  if (window.__trace) return true;
  const epoch = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10;
  const T = window.__trace = { events: [] }, asked = new Map();
  const pane = (ref) => ref?.split('\x1f')[1] ?? null, note = (what, more) => { T.events.push({ t: epoch(), what, ...more }); };
  let waiting = null; // the pane whose first change after typing is wanted
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        if (typeof data === 'string') {
          if (!data.includes('"input_ack"')) return;
          const { type, payload } = JSON.parse(data);
          if (type === 'input_ack') note('receipt', { pane: asked.get(payload.req_id), req: payload.req_id, ok: payload.ok });
        } else if (data instanceof ArrayBuffer) {
          const b = new Uint8Array(data), from = pane(new TextDecoder().decode(b.subarray(5, 5 + b[4])));
          if (b[3] === 1) note('picture', { pane: from });
          if (from === waiting) { waiting = null; note('change', { pane: from }); }
        }
      });
    }
    send(data) {
      if (typeof data === 'string') {
        const { type, payload = {} } = JSON.parse(data);
        if (type === 'auth') note('connected');
        else if (type === 'subscribe' || type === 'resize') note(type, { pane: pane(payload.ref), grid: payload.rows + 'x' + payload.cols });
        else if (type === 'input') { asked.set(payload.req_id, pane(payload.ref)); waiting = pane(payload.ref); note('input', { pane: waiting, req: payload.req_id }); }
      }
      return super.send(data);
    }
  };
  note('fonts ' + document.fonts.status);
  document.fonts.addEventListener('loading', () => note('fonts loading'));
  document.fonts.addEventListener('loadingdone', () => note('fonts loaded'));
  addEventListener('resize', () => note('window'));
  return true;
})()

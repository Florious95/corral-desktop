/**
 * Happy-eyeballs over one host's routes: the first runs alone for `staggerMs`, then the next
 * joins; a failure hands over at once. The first success wins and every other signal is aborted
 * (an attempt that still succeeds afterwards closes its own connection).
 *
 * @param {Object} opts
 * @param {string[]} opts.routes in dial order
 * @param {(route:string, signal:AbortSignal)=>Promise<any>} opts.attempt
 * @param {AbortSignal} [opts.signal] gives the whole race up
 * @returns {Promise<{route:string,value:any}>} rejects with code `auth` only when every route
 *   refused the token, otherwise with the first other error
 */
export function raceRoutes({ routes, attempt, staggerMs = 1000, timeoutMs = 8000, signal }) {
  return new Promise((resolve, reject) => {
    const running = new Set();
    const errors = [];
    let next = 0;
    let stagger = null;
    let over = false;

    const finish = (settle, result, winner) => {
      over = true;
      clearTimeout(stagger);
      signal?.removeEventListener('abort', giveUp);
      for (const run of running) {
        clearTimeout(run.timer);
        if (run !== winner) run.controller.abort();
      }
      settle(result);
    };
    const giveUp = () => finish(reject, Object.assign(new Error('aborted'), { code: 'aborted' }));

    const fail = (run, error) => {
      if (over || !running.delete(run)) return;
      clearTimeout(run.timer);
      errors.push(error?.code === 'proof_rejected' ? Object.assign(new Error('auth'), { code: 'auth' }) : error);
      if (next < routes.length) launch();
      else if (running.size === 0) finish(reject, errors.find((e) => e?.code !== 'auth') ?? errors[0]);
    };

    const launch = () => {
      clearTimeout(stagger);
      const route = routes[next++];
      const run = { controller: new AbortController() };
      running.add(run);
      run.timer = setTimeout(() => {
        run.controller.abort();
        fail(run, Object.assign(new Error('timeout'), { code: 'timeout' }));
      }, timeoutMs);
      if (next < routes.length) stagger = setTimeout(launch, staggerMs);
      (async () => attempt(route, run.controller.signal))().then(
        (value) => { if (!over && running.has(run)) finish(resolve, { route, value }, run); },
        (error) => fail(run, error),
      );
    };

    if (signal?.aborted) { giveUp(); return; }
    signal?.addEventListener('abort', giveUp);
    if (routes.length > 0) launch();
    else finish(reject, Object.assign(new Error('no route'), { code: 'unsupported_route' }));
  });
}

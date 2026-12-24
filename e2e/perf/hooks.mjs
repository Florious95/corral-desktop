export async function resolve(specifier, context, next) {
  const own = context.parentURL?.endsWith('/e2e/perf/chrome.mjs');
  return next(!own && specifier === './harness.mjs' ? new URL('./chrome.mjs', import.meta.url).href : specifier, context);
}

const clean = (value) => (typeof value === 'string' ? value.trim() : '');

/** Title of a Tab without a custom one: session name, its saved name, its directory, then "Terminal". */
export function automaticTabTitle({ name, savedName, cwd } = {}) {
  const directory = clean(cwd);
  return clean(name) || clean(savedName)
    || directory.split('/').filter(Boolean).at(-1) || (directory && '/') || 'Terminal';
}

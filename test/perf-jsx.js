// The real JSX runtime; perf-dom.js is told about every element a component creates.
import * as runtime from 'react/jsx-runtime';

export const Fragment = runtime.Fragment;
const told = (make) => (type, props, key) => {
  globalThis.__perfElement?.(type, props);
  return make(type, props, key);
};
export const jsx = told(runtime.jsx);
export const jsxs = told(runtime.jsxs);

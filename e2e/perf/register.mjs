// node --import ./e2e/perf/register.mjs e2e/<spec>.mjs: runs a real-window spec against headless Chrome.
import { register } from 'node:module';
register(new URL('./hooks.mjs', import.meta.url));

import { readFileSync } from 'node:fs';

/**
 * `package.json`'s own `version`, read once at import time rather than
 * hand-duplicated: a second copy of the version string is one more place a
 * release could forget to bump. Resolved from this file's own location, not
 * `process.cwd()`, which a Docker `WORKDIR` or a systemd unit can move.
 * Falls back to `'unknown'` rather than throwing: a missing or unreadable
 * `package.json` should degrade the version badge, not the whole server.
 */
export const APP_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

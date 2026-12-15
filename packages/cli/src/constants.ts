import pkgJson from '../package.json' with { type: 'json' };

export { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';

export const CONFIG_FILENAME = 'config.yml';

export const START_OWNER_BUSY_EXIT_CODE = 75;

export const START_BRAIN_CONVERTED_EXIT_CODE = 76;

export const BRAIN_KEEPALIVE_TTL_MS = 10 * 60_000;

export const PACKAGE_VERSION = pkgJson.version;

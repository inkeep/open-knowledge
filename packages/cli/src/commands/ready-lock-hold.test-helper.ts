import fs from 'node:fs';
import { join } from 'node:path';

export interface ServerStartHold {
  readonly env: { readonly OK_TEST_SERVER_START_HOLD_DIR: string };
  readonly nodeArgs: readonly string[];
  isHeld(): boolean;
}

export function createServerStartHold(directory: string): ServerStartHold {
  fs.mkdirSync(directory, { recursive: true });
  return {
    env: { OK_TEST_SERVER_START_HOLD_DIR: directory },
    nodeArgs: [
      '--import',
      new URL('./server-start-hold-preload.test-helper.ts', import.meta.url).href,
    ],
    isHeld: () => fs.existsSync(join(directory, 'held')),
  };
}

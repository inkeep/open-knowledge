import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';

export function createIgnoreRepository(root: string): void {
  for (const name of Object.keys(process.env)) {
    if (/^GIT_/i.test(name)) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, '.git/empty-config'));
  vi.stubEnv('XDG_CONFIG_HOME', join(root, '.git/xdg'));
  for (const dir of ['objects', 'refs', 'info'])
    mkdirSync(join(root, '.git', dir), { recursive: true });
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
}

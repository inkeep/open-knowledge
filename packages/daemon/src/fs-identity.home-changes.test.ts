import type { BigIntStats } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';

const CHOSEN_HOME = '/home/chosen';
const JUST_CREATED_HOME = '/home/just-created';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('node:fs');
  vi.resetModules();
});

test('directory identities keep birth times when HOME later names a folder created in the same clock tick', async () => {
  vi.resetModules();
  vi.doMock('node:fs', async (importOriginal) => {
    const real = await importOriginal<typeof import('node:fs')>();
    const folders = new Map<unknown, Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>>([
      [CHOSEN_HOME, { dev: 1n, ino: 1n, birthtimeNs: 10n, ctimeNs: 20n }],
      [JUST_CREATED_HOME, { dev: 1n, ino: 2n, birthtimeNs: 40n, ctimeNs: 40n }],
    ]);
    const statSync = ((path: string, options?: object) =>
      folders.get(path) ?? real.statSync(path, options)) as typeof real.statSync;
    return { ...real, default: { ...real, statSync }, statSync };
  });
  const { fsIdentityOf } = await import('./fs-identity.ts');
  const created = { dev: 7n, ino: 9n, birthtimeNs: 1_000n, ctimeNs: 1_000n };

  vi.stubEnv('HOME', CHOSEN_HOME);
  expect(fsIdentityOf(created, 'linux').birth).toBe('1000');
  vi.stubEnv('HOME', JUST_CREATED_HOME);

  expect(fsIdentityOf(created, 'linux').birth).toBe('1000');
});

import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { fsIdentityOf, sameFsIdentity, statKeepsBirthTimesNow } from './fs-identity.ts';
import { statx } from './statx-refusal.test-helper.ts';

vi.mock('node:fs', async (importOriginal) => {
  const { statsAsLibuvAfterStatxRefusal } = await import('./statx-refusal.test-helper.ts');
  return statsAsLibuvAfterStatxRefusal(await importOriginal<typeof import('node:fs')>());
});

const linuxIdentityAt = (path: string) => fsIdentityOf(statSync(path, { bigint: true }), 'linux');

test('once this process stops reading real creation times, a folder keeps its identity, and a folder made at its path is still another folder', async (ctx) => {
  const base = mkdtempSync(join(tmpdir(), 'ok-creation-times-lost-'));
  const folder = join(base, 'folder');
  mkdirSync(folder);
  onTestFinished(() => {
    statx.refused = false;
    rmSync(base, { recursive: true, force: true });
  });
  ctx.skip(
    !statKeepsBirthTimesNow() || statSync(folder, { bigint: true }).birthtimeNs <= 0n,
    'needs stat to report creation times for a new folder under the temp directory',
  );
  await changeAfterBirth(folder);
  const accepted = linuxIdentityAt(folder);
  expect(accepted.birth).toMatch(/^[1-9][0-9]*$/);

  statx.refused = true;
  expect(statKeepsBirthTimesNow()).toBe(false);
  const substituted = statSync(folder, { bigint: true });
  expect(substituted.birthtimeNs).toBe(substituted.ctimeNs);
  const unchanged = fsIdentityOf(substituted, 'linux');
  writeFileSync(join(folder, 'new.md'), '');
  const changed = statSync(folder, { bigint: true });
  expect(changed.birthtimeNs).toBe(changed.ctimeNs);
  const afterChange = fsIdentityOf(changed, 'linux');

  expect(unchanged).toEqual({ dev: accepted.dev, ino: accepted.ino });
  expect(afterChange).toEqual({ dev: accepted.dev, ino: accepted.ino });
  expect(sameFsIdentity(accepted, unchanged)).toBe(true);
  expect(sameFsIdentity(accepted, afterChange)).toBe(true);

  renameSync(folder, join(base, 'away'));
  mkdirSync(folder);
  expect(sameFsIdentity(accepted, linuxIdentityAt(folder))).toBe(false);

  expect(fsIdentityOf({ dev: 7n, ino: 9n, birthtimeNs: 10n, ctimeNs: 30n }, 'linux')).toEqual({
    dev: '7',
    ino: '9',
    birth: '10',
  });
});

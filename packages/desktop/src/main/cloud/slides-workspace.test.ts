import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { initializeSlidesWorkspace } from './slides-workspace.ts';

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'an undeletable stale entry does not block cleanup of the other decks',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ok-slides-workspace-permissions-'));
    const root = join(directory, 'cache');
    const blocked = join(root, 'ok-cloud-slidev-blocked');
    const removable = join(root, 'ok-cloud-slidev-removable');
    try {
      await mkdir(blocked, { recursive: true });
      await writeFile(join(blocked, 'deck.md'), 'old snapshot');
      await mkdir(removable);
      await chmod(blocked, 0o500);
      await initializeSlidesWorkspace(root);
      expect(await readFile(join(blocked, 'deck.md'), 'utf8')).toBe('old snapshot');
      await expect(lstat(removable)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await lstat(root)).isDirectory()).toBe(true);
    } finally {
      await chmod(blocked, 0o700).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('reclaims only projected decks in the exclusive app cache without following symlinks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-slides-workspace-test-'));
  const root = join(directory, 'private-cache');
  try {
    await mkdir(join(root, 'ok-cloud-slidev-old'), { recursive: true });
    await writeFile(join(root, 'ok-cloud-slidev-old/deck.md'), 'private snapshot');
    await mkdir(join(root, 'other'));
    await writeFile(join(root, 'other/keep'), 'preserved');
    await mkdir(join(directory, 'outside'));
    await writeFile(join(directory, 'outside/keep'), 'preserved');
    await symlink(join(directory, 'outside'), join(root, 'ok-cloud-slidev-link'), 'junction');
    await initializeSlidesWorkspace(root);
    await expect(lstat(join(root, 'ok-cloud-slidev-old'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(join(root, 'other/keep'), 'utf8')).toBe('preserved');
    expect(await readFile(join(directory, 'outside/keep'), 'utf8')).toBe('preserved');
    expect((await lstat(join(root, 'ok-cloud-slidev-link'))).isSymbolicLink()).toBe(true);
    await symlink(root, join(directory, 'alias'), 'junction');
    await expect(initializeSlidesWorkspace(join(directory, 'alias'))).rejects.toThrow(
      'Invalid private slides workspace',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

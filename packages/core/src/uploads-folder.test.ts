import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectOwnedFolder } from './uploads-folder.ts';

it('classifies a folder without blocking, and the usable one names the folder it checked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-owned-folder-'));
  try {
    const folder = join(home, 'folder');
    mkdirSync(folder);
    const file = join(home, 'file');
    writeFileSync(file, '');
    const link = join(home, 'link');
    symlinkSync(folder, link, 'junction');
    for (const [path, kind] of [
      [folder, 'usable'],
      [join(home, 'missing'), 'missing'],
      [file, 'not-owned-folder'],
      [link, 'link'],
    ] as const) {
      const inspected = await inspectOwnedFolder(path);
      expect(inspected.kind).toBe(kind);
      if (inspected.kind === 'usable')
        expect(inspected.stats.ino).toBe(statSync(path, { bigint: true }).ino);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

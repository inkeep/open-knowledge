import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fnv1aDigest } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { backUpDisplacedVersion } from './edit-backups.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-edit-backups-'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

function discarded(...segments: string[]): string {
  return join(home, '.openknowledge', 'edit-backups', 'discarded', ...segments);
}

function contentsOf(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map((name) => readFileSync(join(dir, name), 'utf-8'));
}

describe('backUpDisplacedVersion', () => {
  test('a project document keeps its five newest copies in a folder of its own project, apart from another project with the same file', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let n = 1; n <= 6; n++) {
      vi.setSystemTime(Date.UTC(2026, 9, 21, 10, 0, n));
      await backUpDisplacedVersion(home, '/work/alpha', 'flow.mmd', `alpha ${n}\n`, 'flow.mmd');
    }
    const beta = await backUpDisplacedVersion(home, '/work/beta', 'flow.mmd', 'beta\n', 'flow.mmd');

    expect(contentsOf(discarded('projects', fnv1aDigest('/work/alpha'), 'flow.mmd'))).toEqual([
      'alpha 2\n',
      'alpha 3\n',
      'alpha 4\n',
      'alpha 5\n',
      'alpha 6\n',
    ]);
    expect(contentsOf(discarded('projects', fnv1aDigest('/work/beta'), 'flow.mmd'))).toEqual([
      'beta\n',
    ]);
    const betaFolder = discarded('projects', fnv1aDigest('/work/beta'), 'flow.mmd');
    const [betaCopy] = readdirSync(betaFolder);
    expect(beta?.abs).toBe(join(betaFolder, betaCopy ?? ''));
    expect(beta?.display).toBe(
      `~/.openknowledge/edit-backups/discarded/projects/${fnv1aDigest('/work/beta')}/flow.mmd/${betaCopy}`,
    );
  });

  test('a document with no project keeps the folder it had before', async () => {
    await backUpDisplacedVersion(home, null, '__skill__/global/demo', 'outside\n', 'SKILL.md');

    expect(readdirSync(discarded())).toEqual(['__skill____global__demo']);
    expect(contentsOf(discarded('__skill____global__demo'))).toEqual(['outside\n']);
  });

  test('two copies made in the same millisecond both stay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 9, 21, 10, 0, 0));
    const first = await backUpDisplacedVersion(home, null, 'notes', 'first\n', 'notes.md');
    const second = await backUpDisplacedVersion(home, null, 'notes', 'second\n', 'notes.md');

    expect(first?.abs).not.toBe(second?.abs);
    expect(readFileSync(first?.abs ?? '', 'utf-8')).toBe('first\n');
    expect(readFileSync(second?.abs ?? '', 'utf-8')).toBe('second\n');
  });

  test('a copy made while the clock is behind five newer copies is the one that survives pruning, with those four newest', async () => {
    const dir = discarded('notes');
    mkdirSync(dir, { recursive: true });
    for (let n = 1; n <= 5; n++)
      writeFileSync(join(dir, `2099-01-01T00-00-0${n}-000Z.md`), `newer ${n}\n`);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 9, 21, 10, 0, 0));

    const copy = await backUpDisplacedVersion(home, null, 'notes', 'displaced\n', 'notes.md');

    expect(readFileSync(copy?.abs ?? '', 'utf-8')).toBe('displaced\n');
    expect(contentsOf(dir)).toEqual([
      'displaced\n',
      'newer 2\n',
      'newer 3\n',
      'newer 4\n',
      'newer 5\n',
    ]);
  });

  test.skipIf(process.platform === 'win32')(
    'a copy and the folders made for it are readable by their owner only',
    async () => {
      const copy = await backUpDisplacedVersion(home, null, 'notes', 'private\n', 'notes.md');

      expect(statSync(copy?.abs ?? '').mode & 0o777).toBe(0o600);
      expect(statSync(discarded('notes')).mode & 0o777).toBe(0o700);
    },
  );
});

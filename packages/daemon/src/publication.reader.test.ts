import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  lstatSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PublicationFileError, readPublicationFile } from './publication.ts';

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as (() => void) | undefined,
  opened: undefined as ((handle: FileHandle) => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      hooks.beforeOpen?.();
      const handle = await actual.open(...args);
      hooks.opened?.(handle);
      return handle;
    },
  };
});

describe('publication file admission', () => {
  let root: string;
  let path: string;
  let operation: Promise<unknown> | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-publication-read-'));
    path = join(root, 'note.md');
    operation = undefined;
    hooks.beforeOpen = undefined;
    hooks.opened = undefined;
  });

  afterEach(async () => {
    if (lstatSync(path, { throwIfNoEntry: false })?.isFIFO()) {
      closeSync(openSync(path, constants.O_RDWR | constants.O_NONBLOCK));
    }
    if (operation !== undefined) await Promise.allSettled([operation]);
    vi.restoreAllMocks();
    hooks.beforeOpen = undefined;
    hooks.opened = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  test.each(['', '# Stable\n'])('reads a stable regular file exactly: %j', async (text) => {
    writeFileSync(path, text);
    operation = readPublicationFile(path);
    await expect(operation).resolves.toMatchObject({ bytes: new TextEncoder().encode(text) });
  });

  test('reports a file deleted before it is opened as absent', async () => {
    writeFileSync(path, '# Gone\n');
    hooks.beforeOpen = () => rmSync(path);
    operation = readPublicationFile(path);
    await expect(operation).resolves.toBeNull();
  });

  test('reports a file deleted while it is read as absent', async () => {
    writeFileSync(path, '# Gone\n');
    operation = readPublicationFile(path, () => rmSync(path));
    await expect(operation).resolves.toBeNull();
  });

  test('refuses a replacement descriptor before reading its bytes', async () => {
    writeFileSync(path, 'old bytes');
    hooks.beforeOpen = () => {
      writeFileSync(join(root, 'replacement'), 'new bytes');
      renameSync(join(root, 'replacement'), path);
    };
    let reads = 0;
    hooks.opened = (handle) => {
      vi.spyOn(handle, 'readFile').mockImplementation(async () => {
        reads++;
        throw new Error('A replacement descriptor reached byte reading');
      });
    };
    operation = readPublicationFile(path);
    await expect(operation).rejects.toBeInstanceOf(PublicationFileError);
    await expect(operation).rejects.toMatchObject({ kind: 'changed-during-read' });
    expect(reads).toBe(0);
  });

  test.skipIf(process.platform === 'win32')(
    'refuses an opened FIFO before reading its bytes',
    async () => {
      writeFileSync(path, 'old bytes');
      execFileSync('mkfifo', [join(root, 'pipe')]);
      let writer: number | undefined;
      let reads = 0;
      hooks.beforeOpen = () => {
        renameSync(join(root, 'pipe'), path);
        writer = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
      };
      hooks.opened = (handle) => {
        vi.spyOn(handle, 'readFile').mockImplementation(async () => {
          reads++;
          throw new Error('A FIFO descriptor reached byte reading');
        });
      };
      try {
        operation = readPublicationFile(path);
        await expect(operation).rejects.toBeInstanceOf(PublicationFileError);
        expect(reads).toBe(0);
      } finally {
        if (writer !== undefined) closeSync(writer);
      }
    },
  );

  test.skipIf(process.platform === 'win32')('refuses a FIFO that has no writer', async () => {
    writeFileSync(path, 'old bytes');
    execFileSync('mkfifo', [join(root, 'pipe')]);
    hooks.beforeOpen = () => renameSync(join(root, 'pipe'), path);
    operation = readPublicationFile(path);
    await expect(operation).rejects.toBeInstanceOf(PublicationFileError);
    await expect(operation).rejects.toMatchObject({ kind: 'not-regular-file' });
  });
});

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { SafetyRefusedError } from './binding-safety/safety-model.ts';
import { CustodyStore } from './custody-store.ts';
import { downloadDocument } from './document-download.ts';
import { fileIdOf } from './file-id.ts';
import { createDaemonLogger } from './logger.ts';
import { StagingCopies } from './staging-copies.ts';

interface WriteFailure {
  readonly error: Error;
  readonly afterPartialWrite: (path: string) => void;
}

const disk = vi.hoisted(
  (): {
    folder: string;
    failure: WriteFailure | null;
    afterWrite: ((path: string) => void) | null;
    afterClose: ((path: string) => void) | null;
    cleanupFailure: 'lstat' | 'unlink' | null;
    failedPath: string;
  } => ({
    folder: '',
    failure: null,
    afterWrite: null,
    afterClose: null,
    cleanupFailure: null,
    failedPath: '',
  }),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const failedWrite = async (
    path: string,
    bytes: Uint8Array,
    write: (partial: Uint8Array) => Promise<void>,
    failure: WriteFailure,
  ) => {
    await write(bytes.subarray(0, 12));
    failure.afterPartialWrite(path);
    disk.failedPath = path;
    throw failure.error;
  };
  const writeFile: typeof actual.writeFile = async (path, bytes, options) => {
    const failure = disk.failure;
    if (failure !== null && typeof path === 'string' && path.startsWith(disk.folder)) {
      if (!(bytes instanceof Uint8Array)) throw new Error('expected document bytes');
      await failedWrite(
        path,
        bytes,
        (partial) => actual.writeFile(path, partial, options),
        failure,
      );
      return;
    }
    await actual.writeFile(path, bytes, options);
  };
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    const path = String(args[0]);
    if (disk.folder !== '' && path.startsWith(disk.folder)) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        disk.afterClose?.(path);
      });
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async (bytes, options) => {
        const failure = disk.failure;
        if (failure !== null) {
          if (!(bytes instanceof Uint8Array)) throw new Error('expected document bytes');
          await failedWrite(path, bytes, (partial) => write(partial, options), failure);
          return;
        }
        await write(bytes, options);
        disk.afterWrite?.(path);
      });
    }
    return handle;
  };
  const lstat = vi.fn(actual.lstat).mockImplementation(async (...args) => {
    if (disk.cleanupFailure === 'lstat' && String(args[0]) === disk.failedPath) {
      throw Object.assign(new Error('synthetic cleanup inspection failure'), { code: 'EIO' });
    }
    return actual.lstat(...args);
  });
  const unlink: typeof actual.unlink = async (path) => {
    if (disk.cleanupFailure === 'unlink' && String(path) === disk.failedPath) {
      throw Object.assign(new Error('synthetic cleanup removal failure'), { code: 'EACCES' });
    }
    await actual.unlink(path);
  };
  const patched = { ...actual, writeFile, open, lstat, unlink };
  return { ...patched, default: patched };
});

const workspaceId = 'stage-cleanup-workspace';
const cloudBytes = new TextEncoder().encode('SYNTHETIC-CLOUD-DOCUMENT-CONTENT\n');
const logger = createDaemonLogger('document-download-staging-test', { level: 'silent' });

describe('document download staging lifecycle', () => {
  let root: string;
  let folder: string;
  let destination: string;
  let custody: CustodyStore;
  let gate: BindingSafetyGate;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-document-staging-')));
    folder = join(root, 'folder');
    mkdirSync(folder);
    destination = join(folder, 'ignored.md');
    custody = CustodyStore.open(join(root, 'custody.db'));
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(workspaceId),
      folder,
      identity: {
        workspaceId,
        serverUrl: 'https://cloud.test/projects/staging',
        principalId: null,
      },
      logger,
    });
    gate.finishChecking();
    disk.folder = `${folder}${sep}`;
    disk.failure = null;
    disk.afterWrite = null;
    disk.afterClose = null;
    disk.cleanupFailure = null;
    disk.failedPath = '';
  });

  afterEach(() => {
    disk.failure = null;
    disk.afterWrite = null;
    disk.afterClose = null;
    disk.cleanupFailure = null;
    disk.failedPath = '';
    vi.restoreAllMocks();
    try {
      gate.dispose();
      custody.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function nextRun(): StagingCopies {
    return new StagingCopies({ custody, workspaceId, boundFolder: folder, logger });
  }

  function failPartialWrite(afterPartialWrite: (path: string) => void): Error {
    const error = Object.assign(new Error('synthetic volume full during document write'), {
      code: 'ENOSPC',
    });
    disk.failure = { error, afterPartialWrite };
    return error;
  }

  test('removes a partially written owned stage and settles its record before rejecting', async () => {
    let witnessedPath = '';
    const unrelated = join(folder, 'unrelated.txt');
    writeFileSync(unrelated, 'SYNTHETIC-OTHER-ACTOR');
    const error = failPartialWrite((path) => {
      witnessedPath = path;
      expect(readFileSync(path)).toEqual(Buffer.from(cloudBytes.subarray(0, 12)));
      if (process.platform !== 'win32') expect(lstatSync(path).mode & 0o777).toBe(0o600);
    });

    await expect(
      downloadDocument(destination, cloudBytes, nextRun(), folder, gate.require('local-landing')),
    ).rejects.toBe(error);

    expect(witnessedPath).not.toBe('');
    expect(existsSync(destination)).toBe(false);
    expect(readFileSync(unrelated, 'utf8')).toBe('SYNTHETIC-OTHER-ACTOR');
    expect(readdirSync(folder)).toEqual(['unrelated.txt']);
    expect(custody.stagingCopies(workspaceId)).toEqual([]);
  });

  test.each(['lstat', 'unlink'] as const)(
    'keeps a partial stage recoverable when cleanup %s fails and preserves the write error',
    async (cleanupFailure) => {
      let witnessedPath = '';
      const error = failPartialWrite((path) => {
        witnessedPath = path;
        expect(readFileSync(path)).toEqual(Buffer.from(cloudBytes.subarray(0, 12)));
      });
      disk.cleanupFailure = cleanupFailure;

      await expect(
        downloadDocument(destination, cloudBytes, nextRun(), folder, gate.require('local-landing')),
      ).rejects.toBe(error);

      expect(witnessedPath).not.toBe('');
      expect(existsSync(destination)).toBe(false);
      expect(readFileSync(witnessedPath)).toEqual(Buffer.from(cloudBytes.subarray(0, 12)));
      expect(custody.stagingCopies(workspaceId).map((copy) => copy.relPath)).toEqual([
        basename(witnessedPath),
      ]);
      disk.failure = null;
      disk.cleanupFailure = null;

      await nextRun().recoverLeftBehind();

      expect(readdirSync(folder)).toEqual([]);
      expect(custody.stagingCopies(workspaceId)).toEqual([]);
    },
  );

  test('preserves a replacement at the stage path and settles the displaced operation record', async () => {
    let witnessedPath = '';
    const error = failPartialWrite((path) => {
      witnessedPath = path;
      const originalInode = lstatSync(path).ino;
      const replacement = join(folder, 'replacement.txt');
      writeFileSync(replacement, 'SYNTHETIC-OTHER-ACTOR');
      renameSync(replacement, path);
      expect(lstatSync(path).ino).not.toBe(originalInode);
    });

    await expect(
      downloadDocument(destination, cloudBytes, nextRun(), folder, gate.require('local-landing')),
    ).rejects.toBe(error);

    expect(witnessedPath).not.toBe('');
    expect(existsSync(destination)).toBe(false);
    expect(readFileSync(witnessedPath, 'utf8')).toBe('SYNTHETIC-OTHER-ACTOR');
    expect(readdirSync(folder)).toEqual([basename(witnessedPath)]);
    expect(custody.stagingCopies(workspaceId)).toEqual([]);
  });

  test('removes the stage and its record when the destination appears during staging', async () => {
    let witnessedPath = '';
    const occupantBytes = 'SYNTHETIC-LATE-OCCUPANT\n';
    expect(existsSync(destination)).toBe(false);
    disk.afterWrite = (path) => {
      expect(existsSync(destination)).toBe(false);
      expect(readFileSync(path)).toEqual(Buffer.from(cloudBytes));
      expect(readdirSync(folder)).toEqual([basename(path)]);
      expect(custody.stagingCopies(workspaceId)).toEqual([
        expect.objectContaining({
          relPath: basename(path),
          ino: fileIdOf(lstatSync(path, { bigint: true })),
        }),
      ]);
      witnessedPath = path;
      writeFileSync(destination, occupantBytes, { flag: 'wx' });
    };

    const result = await downloadDocument(
      destination,
      cloudBytes,
      nextRun(),
      folder,
      gate.require('local-landing'),
    );

    expect(witnessedPath).not.toBe('');
    expect.soft(readdirSync(folder)).toEqual(['ignored.md']);
    expect.soft(custody.stagingCopies(workspaceId)).toEqual([]);
    expect(result).toEqual({ kind: 'occupied' });
    expect(readFileSync(destination, 'utf8')).toBe(occupantBytes);
  });

  test.each(['write', 'close'] as const)(
    'a hold during stage %s prevents publication, cleans its owned stage, and succeeds after release',
    async (boundary) => {
      const pause = () => {
        gate.raise('branch-mismatch', { cause: 'changed' });
      };
      if (boundary === 'write') disk.afterWrite = pause;
      else disk.afterClose = pause;
      const permit = gate.require('local-landing');
      await expect(
        downloadDocument(destination, cloudBytes, nextRun(), folder, permit),
      ).rejects.toBeInstanceOf(SafetyRefusedError);
      expect(existsSync(destination)).toBe(false);
      expect(readdirSync(folder)).toEqual([]);
      expect(custody.stagingCopies(workspaceId)).toEqual([]);
      disk.afterWrite = null;
      disk.afterClose = null;
      expect(gate.clear('branch-mismatch')).toBe(true);
      await expect(
        downloadDocument(destination, cloudBytes, nextRun(), folder, gate.require('local-landing')),
      ).resolves.toMatchObject({ kind: 'created' });
      expect(readFileSync(destination)).toEqual(Buffer.from(cloudBytes));
    },
  );

  test('publishes restrictive bytes once and leaves an occupied destination unchanged', async () => {
    const published = await downloadDocument(
      destination,
      cloudBytes,
      nextRun(),
      folder,
      gate.require('local-landing'),
    );

    expect(published.kind).toBe('created');
    expect(readFileSync(destination)).toEqual(Buffer.from(cloudBytes));
    if (process.platform !== 'win32') expect(lstatSync(destination).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(['ignored.md']);
    expect(custody.stagingCopies(workspaceId)).toEqual([]);

    await expect(
      downloadDocument(
        destination,
        new TextEncoder().encode('SYNTHETIC-LATER-CONTENT'),
        nextRun(),
        folder,
        gate.require('local-landing'),
      ),
    ).resolves.toEqual({ kind: 'occupied' });

    expect(readFileSync(destination)).toEqual(Buffer.from(cloudBytes));
    expect(readdirSync(folder)).toEqual(['ignored.md']);
    expect(custody.stagingCopies(workspaceId)).toEqual([]);
  });
});

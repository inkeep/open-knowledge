import * as fs from 'node:fs';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { isSafetyRefusal } from './binding-safety/safety-model.ts';
import { CustodyStore } from './custody-store.ts';
import { createDaemonLogger } from './logger.ts';
import { type FileObservation, readPublicationFile } from './publication.ts';
import { retainLocalText } from './retain-local-text.ts';
import { StagingCopies } from './staging-copies.ts';

function stagingFor(custody: CustodyStore, base: string): StagingCopies {
  return new StagingCopies({
    custody,
    workspaceId: 'ws',
    boundFolder: base,
    logger: createDaemonLogger('retained-test', { level: 'silent' }),
  });
}

test('a retained copy announces its final identity before becoming visible and refuses to overwrite another file', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retain-local-')));
  const custody = CustodyStore.open(join(base, 'custody.db'));
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor('ws'),
    folder: base,
    identity: { workspaceId: 'ws', serverUrl: 'https://cloud.test/projects/ws', principalId: null },
    logger: createDaemonLogger('retained-test', { level: 'silent' }),
  });
  try {
    gate.finishChecking();
    const target = join(base, 'copy.md');
    const text = new TextEncoder().encode('kept local bytes');
    const staged = vi.fn((file: FileObservation) => {
      expect(existsSync(target)).toBe(false);
      expect(file.size).toBe(text.length);
    });
    await retainLocalText(
      target,
      text,
      gate.require('local-landing'),
      staged,
      stagingFor(custody, base),
    );
    expect(staged).toHaveBeenCalledOnce();
    const announced = staged.mock.calls[0]?.[0];
    expect(await readPublicationFile(target)).toMatchObject({
      fileIdentity: announced?.fileIdentity,
      mtimeNs: announced?.mtimeNs,
      size: text.length,
    });
    expect(readFileSync(target, 'utf8')).toBe('kept local bytes');
    writeFileSync(target, 'a concurrent user copy');
    await expect(
      retainLocalText(
        target,
        text,
        gate.require('local-landing'),
        () => {},
        stagingFor(custody, base),
      ),
    ).rejects.toThrow();
    expect(readFileSync(target, 'utf8')).toBe('a concurrent user copy');
  } finally {
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test.each([false, true])(
  'a replaced retained staging file is preserved when callback fails: %s',
  async (failCallback) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retain-replaced-')));
    const custody = CustodyStore.open(join(base, 'custody.db'));
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws'),
      folder: base,
      identity: {
        workspaceId: 'ws',
        serverUrl: 'https://cloud.test/projects/ws',
        principalId: null,
      },
      logger: createDaemonLogger('retained-test', { level: 'silent' }),
    });
    try {
      gate.finishChecking();
      const target = join(base, 'copy.md');
      let replacement: string | undefined;
      await expect(
        retainLocalText(
          target,
          new TextEncoder().encode('intended bytes'),
          gate.require('local-landing'),
          () => {
            const name = readdirSync(base).find((entry) => entry.startsWith('copy.md.tmp.'));
            expect(name).toBeDefined();
            replacement = join(base, name ?? 'missing');
            renameSync(replacement, join(base, 'original-stage'));
            writeFileSync(replacement, 'concurrent user bytes');
            if (failCallback) throw new Error('callback failed');
          },
          stagingFor(custody, base),
        ),
      ).rejects.toThrow();
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(replacement ?? '', 'utf8')).toBe('concurrent user bytes');
    } finally {
      gate.dispose();
      custody.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});

test.each([
  'write',
  'sync',
  'permit',
  'write-replaced',
  'write-and-close',
  'write-and-cleanup',
  'write-and-stat',
  'unidentified',
] as const)(
  'a retained staging %s failure preserves the primary error and safely recovers its temporary file',
  async (fault) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retain-failure-')));
    const custody = CustodyStore.open(join(base, 'custody.db'));
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws'),
      folder: base,
      identity: {
        workspaceId: 'ws',
        serverUrl: 'https://cloud.test/projects/ws',
        principalId: null,
      },
      logger: createDaemonLogger('retained-test', { level: 'silent' }),
    });
    gate.finishChecking();
    const primary = new Error('ENOSPC primary failure');
    let temporary = '';
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      temporary = String(path);
      const handle = await actual.open(path, flags, mode);
      const write = handle.writeFile.bind(handle);
      if (fault === 'unidentified') vi.spyOn(handle, 'stat').mockRejectedValue(primary);
      if (fault.startsWith('write')) {
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          await write('partial');
          if (fault === 'write-and-stat')
            vi.spyOn(handle, 'stat').mockRejectedValue(new Error('secondary stat failure'));
          if (fault === 'write-replaced') {
            renameSync(temporary, join(base, 'moved-stage'));
            writeFileSync(temporary, 'foreign replacement');
          }
          throw primary;
        });
      } else if (fault === 'sync') vi.spyOn(handle, 'sync').mockRejectedValueOnce(primary);
      else
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async (content, options) => {
          await write(content, options);
          gate.raise('branch-mismatch', { repository: '.' });
        });
      if (fault === 'write-and-close') {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await close();
          throw new Error('secondary close failure');
        });
      }
      return handle;
    });
    if (fault === 'write-and-cleanup')
      vi.mocked(fs.rmSync).mockImplementationOnce(() => {
        throw new Error('secondary cleanup failure');
      });
    try {
      const failure = await retainLocalText(
        join(base, 'copy.md'),
        new TextEncoder().encode('intended text'),
        gate.require('local-landing'),
        () => {},
        stagingFor(custody, base),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      if (fault === 'permit') expect(isSafetyRefusal(failure)).toBe(true);
      else expect(failure).toBe(primary);
      expect(existsSync(join(base, 'copy.md'))).toBe(false);
      if (fault === 'write-replaced') {
        expect(readFileSync(temporary, 'utf8')).toBe('foreign replacement');
      } else if (fault === 'unidentified') {
        expect(custody.stagingCopies('ws')).toMatchObject([{ ino: null }]);
        const replacement = join(base, 'foreign-empty');
        writeFileSync(replacement, '');
        renameSync(replacement, temporary);
        await stagingFor(custody, base).recoverLeftBehind();
        expect(existsSync(temporary)).toBe(true);
        expect(custody.stagingCopies('ws')).toMatchObject([{ ino: null }]);
      } else if (fault === 'write-and-cleanup' || fault === 'write-and-stat') {
        expect(custody.stagingCopies('ws')).toHaveLength(1);
        await stagingFor(custody, base).recoverLeftBehind();
        expect(existsSync(temporary)).toBe(false);
      } else expect(existsSync(temporary)).toBe(false);
      if (fault !== 'unidentified') expect(custody.stagingCopies('ws')).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      gate.dispose();
      custody.close();
      (await vi.importActual<typeof import('node:fs')>('node:fs')).rmSync(base, {
        recursive: true,
        force: true,
      });
    }
  },
);

test.each([false, true])(
  'a recovered staging identity survives failed cleanup and a custody restart after the first stat fails, recording failure: %s',
  async (recordingFails) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retain-recovered-')));
    const database = join(base, 'custody.db');
    let custody = CustodyStore.open(database);
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws'),
      folder: base,
      identity: {
        workspaceId: 'ws',
        serverUrl: 'https://cloud.test/projects/ws',
        principalId: null,
      },
      logger: createDaemonLogger('retained-test', { level: 'silent' }),
    });
    const staging = stagingFor(custody, base);
    if (recordingFails)
      vi.spyOn(staging, 'created').mockImplementationOnce(() => {
        throw new Error('secondary identity recording failure');
      });
    const primary = new Error('initial stat failed');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let temporary = '';
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      temporary = String(path);
      const handle = await actual.open(path, flags, mode);
      vi.spyOn(handle, 'stat').mockRejectedValueOnce(primary);
      return handle;
    });
    vi.mocked(fs.rmSync).mockImplementationOnce(() => {
      throw new Error('cleanup failed');
    });
    try {
      gate.finishChecking();
      await expect(
        retainLocalText(
          join(base, 'copy.md'),
          new TextEncoder().encode('retained bytes'),
          gate.require('local-landing'),
          () => {},
          staging,
        ),
      ).rejects.toBe(primary);
      expect(existsSync(temporary)).toBe(true);
      expect(custody.stagingCopies('ws')).toHaveLength(1);
      expect(custody.stagingCopies('ws')[0]?.ino).toEqual(
        recordingFails ? null : expect.stringMatching(/^-?\d+$/),
      );
      gate.dispose();
      custody.close();
      custody = CustodyStore.open(database);
      await stagingFor(custody, base).recoverLeftBehind();
      expect(existsSync(temporary)).toBe(recordingFails);
      expect(custody.stagingCopies('ws')).toHaveLength(recordingFails ? 1 : 0);
      expect(existsSync(join(base, 'copy.md'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      gate.dispose();
      custody.close();
      (await vi.importActual<typeof import('node:fs')>('node:fs')).rmSync(base, {
        recursive: true,
        force: true,
      });
    }
  },
);

test.each(['EACCES', 'ENOSPC', 'EMFILE', 'EEXIST', 'permit'] as const)(
  'a failed staging open leaves no current-run custody row: %s',
  async (failure) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retain-open-')));
    const custody = CustodyStore.open(join(base, 'custody.db'));
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws'),
      folder: base,
      identity: {
        workspaceId: 'ws',
        serverUrl: 'https://cloud.test/projects/ws',
        principalId: null,
      },
      logger: createDaemonLogger('retained-test', { level: 'silent' }),
    });
    let temporary = '';
    const primary = Object.assign(new Error(failure), { code: failure });
    try {
      gate.finishChecking();
      const permit = gate.require('local-landing');
      const opened = vi.mocked(open);
      const calls = opened.mock.calls.length;
      if (failure === 'permit') gate.raise('branch-mismatch', { repository: '.' });
      else
        opened.mockImplementationOnce(async (path) => {
          temporary = String(path);
          if (failure === 'EEXIST') writeFileSync(temporary, 'foreign bytes');
          throw primary;
        });
      const error = await retainLocalText(
        join(base, 'copy.md'),
        new TextEncoder().encode('retained'),
        permit,
        () => {},
        stagingFor(custody, base),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      if (failure === 'permit') {
        expect(isSafetyRefusal(error)).toBe(true);
        expect(opened.mock.calls).toHaveLength(calls);
      } else expect(error).toBe(primary);
      expect(custody.stagingCopies('ws')).toEqual([]);
      expect(existsSync(join(base, 'copy.md'))).toBe(false);
      if (failure === 'EEXIST') expect(readFileSync(temporary, 'utf8')).toBe('foreign bytes');
    } finally {
      vi.restoreAllMocks();
      gate.dispose();
      custody.close();
      (await vi.importActual<typeof import('node:fs')>('node:fs')).rmSync(base, {
        recursive: true,
        force: true,
      });
    }
  },
);

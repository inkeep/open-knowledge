import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import type { ChatAttachmentResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { ensureUploadsFolder, uploadsRoot } from '@inkeep/openknowledge-core/server';
import pino from 'pino';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { attachmentSourcesHere } from './chat-attachment-source.ts';
import { createChatAttachments as createAttachmentStore } from './chat-attachments.ts';

function createChatAttachments(opts: Omit<Parameters<typeof createAttachmentStore>[0], 'sources'>) {
  return createAttachmentStore({ ...opts, sources: attachmentSourcesHere });
}

const fsHolds = vi.hoisted(() => ({
  exec: undefined as
    | undefined
    | ((file: string) => { readonly stdout?: string; readonly stderr?: string } | undefined),
  copy: undefined as undefined | ((source: string) => Promise<void>),
  copyBytes: undefined as undefined | ((source: string, destination: string) => Promise<void>),
  beforeCopy: undefined as undefined | ((source: string) => void),
  beforeRealpath: undefined as undefined | ((path: string) => void),
  afterRealpath: undefined as undefined | ((path: string) => void),
  open: undefined as undefined | ((path: string) => Promise<void>),
  beforeOpen: undefined as undefined | ((path: string) => void),
  readdir: undefined as undefined | ((path: string) => Promise<void>),
  beforeRmdir: undefined as undefined | ((path: string) => void),
  beforeRename: undefined as undefined | ((from: string, to: string) => void),
  afterLstat: undefined as undefined | ((path: string) => void),
  lstat: undefined as undefined | ((path: string) => Promise<void>),
  lstatResult: undefined as
    | undefined
    | (<T extends import('node:fs').Stats | import('node:fs').BigIntStats>(
        path: string,
        stats: T,
      ) => T),
  realpath: undefined as undefined | ((path: string) => Promise<void>),
  onHandle: undefined as undefined | ((path: string, handle: FileHandle) => void),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (
      file: string,
      args: readonly string[],
      options: import('node:child_process').ExecFileOptions,
      done: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const faked = fsHolds.exec?.(file);
      if (faked?.stderr !== undefined) {
        const failure = Object.assign(new Error(`Command failed: ${file}`), {
          code: 1,
          stderr: faked.stderr,
        });
        queueMicrotask(() => done(failure, '', faked.stderr ?? ''));
        return;
      }
      if (faked?.stdout !== undefined) {
        queueMicrotask(() => done(null, faked.stdout ?? '', ''));
        return;
      }
      if (file === '/bin/cp') fsHolds.beforeCopy?.(String(args.at(-2)));
      const copyBytes = fsHolds.copyBytes;
      if (file === '/bin/cp' && copyBytes !== undefined) {
        void copyBytes(String(args.at(-2)), String(args.at(-1))).then(
          () => done(null, '', ''),
          (error: Error) => done(error, '', ''),
        );
        return;
      }
      return actual.execFile(file, args, options, (error, stdout, stderr) => {
        if (error || file !== '/bin/cp') return done(error, String(stdout), String(stderr));
        void (fsHolds.copy?.(String(args.at(-2))) ?? Promise.resolve()).then(() =>
          done(null, String(stdout), String(stderr)),
        );
      });
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      fsHolds.beforeCopy?.(String(args[0]));
      const copyBytes = fsHolds.copyBytes;
      if (copyBytes === undefined) await actual.copyFile(...args);
      else await copyBytes(String(args[0]), String(args[1]));
      await fsHolds.copy?.(String(args[0]));
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      fsHolds.beforeOpen?.(String(args[0]));
      const handle = await actual.open(...args);
      fsHolds.onHandle?.(String(args[0]), handle);
      await fsHolds.open?.(String(args[0]));
      return handle;
    },
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      await fsHolds.lstat?.(String(args[0]));
      try {
        const stats = await actual.lstat(...args);
        return fsHolds.lstatResult?.(String(args[0]), stats) ?? stats;
      } finally {
        fsHolds.afterLstat?.(String(args[0]));
      }
    }) as typeof actual.lstat,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      fsHolds.beforeRealpath?.(String(args[0]));
      await fsHolds.realpath?.(String(args[0]));
      try {
        return await actual.realpath(...args);
      } finally {
        fsHolds.afterRealpath?.(String(args[0]));
      }
    }) as typeof actual.realpath,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const entries = await actual.readdir(...args);
      await fsHolds.readdir?.(String(args[0]));
      return entries;
    },
    rmdir: async (...args: Parameters<typeof actual.rmdir>) => {
      fsHolds.beforeRmdir?.(String(args[0]));
      return actual.rmdir(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      fsHolds.beforeRename?.(String(args[0]), String(args[1]));
      return actual.rename(...args);
    },
  };
});

const otherWorkBoundMs = 5_000;

function oversizeRecord(valid: string): string {
  return `${valid}${' '.repeat(16 * 1024 * 1024)}`;
}

function holdFs(operation: keyof typeof fsHolds, path: string | ((target: string) => boolean)) {
  const released = Promise.withResolvers<void>();
  const engaged = Promise.withResolvers<void>();
  const matches = typeof path === 'string' ? (target: string) => target === path : path;
  fsHolds[operation] = async (target) => {
    if (!matches(target)) return;
    engaged.resolve();
    await released.promise;
  };
  return { engaged: engaged.promise, release: () => released.resolve() };
}

async function settlesWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ settled: false }>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), ms);
  });
  try {
    return await Promise.race([
      work.then((value) => ({ settled: true as const, value })),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function stagingOf(draftDirectory: string): string {
  return join(dirname(dirname(draftDirectory)), 'attachment-staging');
}

function stagingCopies(draftDirectory: string): string[] {
  const staging = stagingOf(draftDirectory);
  return readdirSync(staging).flatMap((folder) =>
    readdirSync(join(staging, folder)).map((entry) => join(staging, folder, entry)),
  );
}

let home: string;
const beforeRemovingHome: (() => void | Promise<void>)[] = [];
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-chat-attachments-')));
});
afterEach(async () => {
  fsHolds.exec = undefined;
  fsHolds.copy = undefined;
  fsHolds.copyBytes = undefined;
  fsHolds.beforeCopy = undefined;
  fsHolds.beforeRealpath = undefined;
  fsHolds.afterRealpath = undefined;
  fsHolds.open = undefined;
  fsHolds.beforeOpen = undefined;
  fsHolds.readdir = undefined;
  fsHolds.beforeRmdir = undefined;
  fsHolds.beforeRename = undefined;
  fsHolds.afterLstat = undefined;
  fsHolds.lstat = undefined;
  fsHolds.lstatResult = undefined;
  fsHolds.realpath = undefined;
  fsHolds.onHandle = undefined;
  const failures: unknown[] = [];
  for (const cleanup of beforeRemovingHome.splice(0)) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    rmSync(home, { recursive: true, force: true });
  } catch (error) {
    failures.push(error);
  } finally {
    vi.unstubAllEnvs();
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'cleanups after the test failed');
});

test('pathless bytes have a durable owner-only path outside the brain, under a record an earlier desktop still reads', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  expect(draft.ok).toBe(true);
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const bytes = new Uint8Array([0, 255, 17, 0, 128]);
  const staged = await store.dispatch('project-a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'screen.png',
    bytes,
  });
  expect(staged.ok).toBe(true);
  if (!staged.ok || staged.kind !== 'stage') throw new Error('bytes not staged');
  expect(isAbsolute(staged.path)).toBe(true);
  expect(staged.path.startsWith(join(home, '.openknowledge', 'uploads') + sep)).toBe(true);
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
  const record = JSON.parse(readFileSync(join(draft.directory, '.record.json'), 'utf8'));
  expect(record.brain).toMatch(/^[a-f0-9]{64}$/);
  expect(record.project).toBe(record.brain);
  if (process.platform !== 'win32') {
    expect(statSync(draft.directory).mode & 0o777).toBe(0o700);
    expect(statSync(staged.path).mode & 0o777).toBe(0o600);
  }
});

test('a file staged by its path is copied owner-only into the draft and reused when staged again', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const downloads = join(home, 'Downloads');
  mkdirSync(downloads);
  const source = join(downloads, 'receipt.pdf');
  const bytes = new Uint8Array([37, 80, 68, 70, 0, 255]);
  writeFileSync(source, bytes, { mode: 0o644 });
  const staged = await store.dispatch('project-a', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });
  expect(staged).toMatchObject({
    ok: true,
    kind: 'stage',
    sizeBytes: bytes.byteLength,
    reused: false,
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
  expect(dirname(dirname(staged.path))).toBe(draft.directory);
  expect(basename(dirname(staged.path))).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(basename(staged.path)).toBe('receipt.pdf');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
  expect(new Uint8Array(readFileSync(source))).toEqual(bytes);
  if (process.platform !== 'win32') expect(statSync(staged.path).mode & 0o777).toBe(0o600);
  expect(
    await store.dispatch('project-a', { kind: 'stage-path', draftId: draft.draftId, path: source }),
  ).toEqual({ ...staged, reused: true });
  expect(
    await store.dispatch('project-a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'pasted.pdf',
      bytes,
    }),
  ).toEqual({ ...staged, reused: true });
  expect(readdirSync(draft.directory).sort()).toEqual(
    ['.record.json', basename(dirname(staged.path))].sort(),
  );
  expect(
    await store.dispatch('project-b', { kind: 'stage-path', draftId: draft.draftId, path: source }),
  ).toEqual({ ok: false, reason: 'not-allowed' });
});

test('a read-only source is staged as an owner-only copy that its draft can still remove', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const source = join(home, 'read-only.pdf');
  const bytes = new Uint8Array([37, 80, 68, 70, 1, 2]);
  writeFileSync(source, bytes);
  chmodSync(source, 0o444);
  const staged = await store.dispatch('project-a', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });
  expect(staged).toMatchObject({
    ok: true,
    kind: 'stage',
    sizeBytes: bytes.byteLength,
    reused: false,
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
  if (process.platform !== 'win32') expect(statSync(staged.path).mode & 0o777).toBe(0o600);
  expect(await store.dispatch('project-a', { kind: 'discard', draftId: draft.draftId })).toEqual({
    ok: true,
    kind: 'discard',
  });
  expect(existsSync(draft.directory)).toBe(false);
});

test.runIf(process.platform !== 'win32')(
  'a staging copy swapped for a link before it is made owner-only changes no file the link leads to',
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'notes.pdf');
    writeFileSync(source, new Uint8Array([37, 80, 68, 70]));
    const victim = join(home, 'deploy.sh');
    writeFileSync(victim, '#!/bin/sh\n');
    chmodSync(victim, 0o755);
    const swapped: string[] = [];
    fsHolds.copy = async (from) => {
      if (from !== source) return;
      for (const temporary of stagingCopies(draft.directory)) {
        renameSync(temporary, join(home, `${basename(temporary)}.moved`));
        symlinkSync(victim, temporary);
        swapped.push(temporary);
      }
    };

    const staged = await store.dispatch('project-a', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });

    expect(swapped).toHaveLength(1);
    expect(staged).toEqual({ ok: false, reason: 'storage-failed' });
    expect(statSync(victim).mode & 0o777).toBe(0o755);
  },
);

test.runIf(process.platform === 'darwin')(
  'a Finder-locked source is staged as a copy its draft can still remove',
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'locked.pdf');
    const bytes = new Uint8Array([37, 80, 68, 70, 9]);
    writeFileSync(source, bytes);
    execFileSync('/usr/bin/chflags', ['uchg', source]);
    try {
      expect(execFileSync('/bin/ls', ['-lO', source], { encoding: 'utf8' })).toContain('uchg');
      const staged = await store.dispatch('project-a', {
        kind: 'stage-path',
        draftId: draft.draftId,
        path: source,
      });
      expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: bytes.byteLength });
      if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
      expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
      expect(
        await store.dispatch('project-a', { kind: 'discard', draftId: draft.draftId }),
      ).toEqual({ ok: true, kind: 'discard' });
      expect(existsSync(draft.directory)).toBe(false);
    } finally {
      execFileSync('/usr/bin/chflags', ['-R', 'nouchg', home]);
    }
  },
);

function swapStagingCopy(draftDirectory: string, source: string, put: (temporary: string) => void) {
  const swapped: string[] = [];
  fsHolds.copy = async (from) => {
    if (from !== source) return;
    for (const temporary of stagingCopies(draftDirectory)) {
      renameSync(temporary, join(home, `${basename(temporary)}.moved`));
      put(temporary);
      swapped.push(temporary);
    }
  };
  return swapped;
}

test.runIf(process.platform !== 'win32')(
  'a staging copy swapped for a hard link to a user file is refused without changing that file',
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'notes.pdf');
    writeFileSync(source, new Uint8Array([37, 80, 68, 70]));
    const victim = join(home, 'deploy.sh');
    writeFileSync(victim, '#!/bin/sh\n');
    chmodSync(victim, 0o755);
    const swapped = swapStagingCopy(draft.directory, source, (temporary) =>
      linkSync(victim, temporary),
    );

    const staged = await store.dispatch('project-a', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });

    expect(swapped).toHaveLength(1);
    expect(staged).toEqual({ ok: false, reason: 'unsafe-path' });
    expect(statSync(victim).mode & 0o777).toBe(0o755);
  },
);

test.runIf(process.platform !== 'win32')(
  'a staging copy swapped for a named pipe is refused at once rather than waiting on the pipe',
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'notes.pdf');
    writeFileSync(source, new Uint8Array([37, 80, 68, 70]));
    const swapped = swapStagingCopy(draft.directory, source, (temporary) =>
      execFileSync('mkfifo', [temporary]),
    );

    const staging = store.dispatch('project-a', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });
    const outcome = await settlesWithin(staging, otherWorkBoundMs);
    if (!outcome.settled)
      for (const pipe of swapped)
        closeSync(openSync(pipe, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
    await staging.catch(() => undefined);

    expect(swapped).toHaveLength(1);
    expect(outcome).toEqual({ settled: true, value: { ok: false, reason: 'unsafe-path' } });
  },
);

test.runIf(process.platform === 'darwin')(
  'a link that replaced the staging copy keeps the flags of the file it leads to',
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'notes.pdf');
    writeFileSync(source, new Uint8Array([37, 80, 68, 70]));
    const victim = join(home, 'contract.pdf');
    writeFileSync(victim, 'signed');
    execFileSync('/usr/bin/chflags', ['uchg', victim]);
    try {
      const swapped = swapStagingCopy(draft.directory, source, (temporary) =>
        symlinkSync(victim, temporary),
      );

      const staged = await store.dispatch('project-a', {
        kind: 'stage-path',
        draftId: draft.draftId,
        path: source,
      });

      expect(swapped).toHaveLength(1);
      expect(staged).toEqual({ ok: false, reason: 'storage-failed' });
      expect(execFileSync('/bin/ls', ['-lO', victim], { encoding: 'utf8' })).toContain('uchg');
    } finally {
      execFileSync('/usr/bin/chflags', ['-R', 'nouchg', home]);
    }
  },
);

test.runIf(process.platform === 'darwin')(
  'a clone whose flags could not be cleared is logged with the errno chflags reported, and the draft can still be removed',
  async () => {
    const logPath = join(home, 'capture.log');
    const sink = pino.destination({ dest: logPath, sync: true });
    const store = createChatAttachments({ home, log: pino({ level: 'warn' }, sink) });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'notes.pdf');
    writeFileSync(source, new Uint8Array([37, 80, 68, 70]));
    fsHolds.exec = (file) =>
      file === '/usr/bin/chflags'
        ? { stderr: `chflags: ${draft.directory}/.stage-x: No such file or directory\n` }
        : undefined;

    const staged = await store.dispatch('project-a', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });

    expect(staged).toEqual({ ok: false, reason: 'storage-failed' });
    sink.flushSync();
    const logged = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind?: string; code?: string });
    expect(logged).toContainEqual(
      expect.objectContaining({ kind: 'storage-failed', code: 'ENOENT' }),
    );
    expect(logged.map(({ code }) => code)).not.toContain('1');
    sink.end();
    expect(readdirSync(draft.directory)).toEqual(['.record.json']);
    expect(await store.dispatch('project-a', { kind: 'discard', draftId: draft.draftId })).toEqual({
      ok: true,
      kind: 'discard',
    });
  },
);

test.runIf(process.platform === 'darwin').each([
  ['schg', 0x00020000],
  ['sappnd', 0x00040000],
  ['sunlnk', 0x00100000],
])(
  'a source locked by flags only the superuser can clear is refused before a clone is made (%s)',
  async (_, flag) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'system-locked.pdf');
    writeFileSync(source, new Uint8Array([37, 80, 68, 70]));
    const cloned: string[] = [];
    fsHolds.exec = (file) => (file === '/usr/bin/stat' ? { stdout: `${flag}\n` } : undefined);
    fsHolds.copy = async (from) => {
      cloned.push(from);
    };

    const staged = await store.dispatch('project-a', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });

    expect(staged).toEqual({ ok: false, reason: 'unreadable' });
    expect(cloned).toEqual([]);
    expect(readdirSync(draft.directory)).toEqual(['.record.json']);
  },
);

test('a staged file keeps the name the user gave it, made safe only where the name could not be a file name', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const source = join(home, 'résumé 2026 (final).pdf');
  writeFileSync(source, 'cv');
  const dropped = await store.dispatch('project-a', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });
  if (!dropped.ok || dropped.kind !== 'stage') throw new Error('file not staged');
  expect(basename(dropped.path)).toBe('résumé 2026 (final).pdf');
  const longStem = 'é'.repeat(150);
  for (const [name, expected] of [
    ['a/b\\c.png', 'a_b_c.png'],
    ['line\nbreak.txt', 'linebreak.txt'],
    ['..', 'attachment'],
    [`${longStem}.png`, `${'é'.repeat(98)}.png`],
    ['CON.txt', process.platform === 'win32' ? '_CON.txt' : 'CON.txt'],
  ] as const) {
    const pasted = await store.dispatch('project-a', {
      kind: 'stage',
      draftId: draft.draftId,
      name,
      bytes: new TextEncoder().encode(name),
    });
    if (!pasted.ok || pasted.kind !== 'stage') throw new Error(`${expected} not staged`);
    expect(basename(pasted.path)).toBe(expected);
    expect(dirname(dirname(pasted.path))).toBe(draft.directory);
  }
});

test('a missing, unreadable or non-regular source is refused without staging or logging its path', async () => {
  const logPath = join(home, 'capture.log');
  const sink = pino.destination({ dest: logPath, sync: true });
  const store = createChatAttachments({ home, log: pino({ level: 'warn' }, sink) });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const folder = join(home, 'nonce-source-folder-5531');
  mkdirSync(folder);
  const regular = join(folder, 'regular.txt');
  writeFileSync(regular, 'kept');
  const link = join(folder, 'link.txt');
  symlinkSync(regular, link);
  const sources = [join(folder, 'missing.txt'), folder, link];
  if (process.platform !== 'win32') {
    const pipe = join(folder, 'pipe');
    execFileSync('mkfifo', [pipe]);
    sources.push(pipe);
    if (process.getuid?.() !== 0) {
      const locked = join(folder, 'locked.txt');
      writeFileSync(locked, 'locked', { mode: 0o000 });
      sources.push(locked);
    }
  }
  for (const source of sources)
    expect(
      await store.dispatch('project', { kind: 'stage-path', draftId: draft.draftId, path: source }),
    ).toEqual({ ok: false, reason: 'unreadable' });
  expect(
    await store.dispatch('project', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: 'nonce-source-folder-5531/regular.txt',
    }),
  ).toEqual({ ok: false, reason: 'invalid-request' });
  expect(readdirSync(draft.directory)).toEqual(['.record.json']);
  sink.flushSync();
  const capture = readFileSync(logPath, 'utf8');
  expect(capture).toContain('unreadable');
  expect(capture).not.toContain('nonce-source-folder');
  sink.end();
  expect(
    await store.dispatch('project', { kind: 'stage-path', draftId: draft.draftId, path: regular }),
  ).toMatchObject({ ok: true, kind: 'stage' });
});

test('a protected file is refused before staging whether dragged, behind a linked folder or pasted', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const downloads = join(home, 'Downloads');
  const ssh = join(home, '.ssh');
  mkdirSync(downloads);
  mkdirSync(ssh);
  writeFileSync(join(downloads, '.env'), 'TOKEN=secret');
  writeFileSync(join(downloads, 'id_rsa'), 'private key');
  writeFileSync(join(downloads, 'signing.key'), 'private key');
  writeFileSync(join(ssh, 'config'), 'Host example');
  symlinkSync(ssh, join(home, 'keys'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const source of [
    join(downloads, '.env'),
    join(downloads, 'id_rsa'),
    join(downloads, 'signing.key'),
    join(ssh, 'config'),
    join(home, 'keys', 'config'),
  ])
    expect(
      await store.dispatch('project', { kind: 'stage-path', draftId: draft.draftId, path: source }),
    ).toEqual({ ok: false, reason: 'protected' });
  expect(
    await store.dispatch('project', {
      kind: 'stage',
      draftId: draft.draftId,
      name: '.env',
      bytes: new TextEncoder().encode('TOKEN=secret'),
    }),
  ).toEqual({ ok: false, reason: 'protected' });
  expect(readdirSync(draft.directory)).toEqual(['.record.json']);
  writeFileSync(join(downloads, '.env.example'), 'TOKEN=');
  writeFileSync(join(downloads, 'slides.key'), new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]));
  for (const source of [join(downloads, '.env.example'), join(downloads, 'slides.key')])
    expect(
      await store.dispatch('project', { kind: 'stage-path', draftId: draft.draftId, path: source }),
    ).toMatchObject({ ok: true, kind: 'stage' });
});

function justBeforeTheCopy(source: string, act: () => void): () => boolean {
  let done = false;
  fsHolds.beforeCopy = (from) => {
    if (from !== source || done) return;
    done = true;
    act();
  };
  return () => done;
}

test.runIf(process.platform !== 'win32')(
  'a path-staged file replaced by a link to another file of the same size just before its copy is refused as changed and nothing is staged',
  async () => {
    const logged: { kind: string; code?: string; cause?: string }[] = [];
    const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
    const draft = await store.dispatch('project', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const elsewhere = join(home, 'elsewhere');
    const shared = join(home, 'Shared');
    mkdirSync(elsewhere);
    mkdirSync(shared);
    const other = join(elsewhere, 'notes.txt');
    writeFileSync(other, 'review agenda');
    const source = join(shared, 'notes.txt');
    writeFileSync(source, 'meeting notes');
    expect(statSync(other).size).toBe(statSync(source).size);
    const replaced = justBeforeTheCopy(source, () => {
      renameSync(source, join(shared, 'notes.old'));
      symlinkSync(other, source);
    });

    const staged = await store.dispatch('project', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });

    expect(replaced()).toBe(true);
    expect(staged).toEqual({ ok: false, reason: 'unreadable' });
    expect(logged).toContainEqual({ kind: 'unreadable', cause: 'source-changed' });
    expect(readdirSync(draft.directory)).toEqual(['.record.json']);
  },
);

function linkedInbox(target: string): { inbox: string; pointAt: (folder: string) => void } {
  const shared = join(home, 'Shared');
  mkdirSync(shared);
  const inbox = join(shared, 'inbox');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(target, inbox, linkType);
  return {
    inbox,
    pointAt: (folder) => {
      if (process.platform === 'win32') {
        rmSync(inbox);
        symlinkSync(folder, inbox, linkType);
        return;
      }
      symlinkSync(folder, `${inbox}.next`, linkType);
      renameSync(`${inbox}.next`, inbox);
    },
  };
}

test('a path-staged file whose linked folder is repointed to an identical copy after its opening is refused as moved and nothing is staged', async () => {
  const logged: { kind: string; code?: string; cause?: string }[] = [];
  const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const first = join(home, 'first');
  const second = join(home, 'second');
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(join(first, 'notes.txt'), 'meeting notes');
  writeFileSync(join(second, 'notes.txt'), 'meeting notes');
  const { inbox, pointAt } = linkedInbox(first);
  const source = join(inbox, 'notes.txt');
  let repointed = false;
  fsHolds.open = async (path) => {
    if (path !== source || repointed) return;
    repointed = true;
    pointAt(second);
  };

  const staged = await store.dispatch('project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });

  expect(repointed).toBe(true);
  expect(staged).toEqual({ ok: false, reason: 'unreadable' });
  expect(logged).toContainEqual({ kind: 'unreadable', cause: 'source-path-changed' });
  expect(readdirSync(draft.directory)).toEqual(['.record.json']);
});

test('a path-staged file whose linked folder is a plain folder only while its real path is resolved is refused as moved and nothing is staged', async () => {
  const logged: { kind: string; code?: string; cause?: string }[] = [];
  const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const kept = join(home, 'kept');
  mkdirSync(kept);
  writeFileSync(join(kept, 'notes.txt'), 'meeting notes');
  const { inbox } = linkedInbox(kept);
  const source = join(inbox, 'notes.txt');
  let resolvedThroughPlainFolder = 0;
  fsHolds.beforeRealpath = (path) => {
    if (path !== source) return;
    renameSync(inbox, `${inbox}.link`);
    mkdirSync(inbox);
    writeFileSync(join(inbox, 'notes.txt'), 'other notes');
  };
  fsHolds.afterRealpath = (path) => {
    if (path !== source) return;
    renameSync(inbox, `${inbox}.plain`);
    renameSync(`${inbox}.link`, inbox);
    resolvedThroughPlainFolder += 1;
  };

  const staged = await store.dispatch('project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });

  expect(resolvedThroughPlainFolder).toBe(1);
  expect(staged).toEqual({ ok: false, reason: 'unreadable' });
  expect(logged).toContainEqual({ kind: 'unreadable', cause: 'source-path-changed' });
  expect(readdirSync(draft.directory)).toEqual(['.record.json']);
});

test('a path-staged file moved away right after its real path is resolved is refused as moved and nothing is staged', async () => {
  const logged: { kind: string; code?: string; cause?: string }[] = [];
  const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const source = join(home, 'notes.txt');
  writeFileSync(source, 'meeting notes');
  let moved = false;
  fsHolds.afterRealpath = (path) => {
    if (path !== source || moved) return;
    moved = true;
    renameSync(source, join(home, 'notes.moved'));
  };

  const staged = await store.dispatch('project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });

  expect(moved).toBe(true);
  expect(staged).toEqual({ ok: false, reason: 'unreadable' });
  expect(logged).toContainEqual({ kind: 'unreadable', cause: 'source-path-changed' });
  expect(readdirSync(draft.directory)).toEqual(['.record.json']);
});

test.each([
  { where: '', otherVolume: false },
  { where: ' from another volume', otherVolume: true },
])(
  'a path-staged file$where that can no longer be read after its copy is refused as unreadable and nothing is staged',
  async ({ otherVolume }) => {
    const logged: { kind: string; code?: string; cause?: string }[] = [];
    const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
    const draft = await store.dispatch('project', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const volume = otherVolume ? shareOnAnotherVolume(draft.directory) : undefined;
    const source = join(home, 'notes.txt');
    writeFileSync(source, 'meeting notes');
    let opened: FileHandle | undefined;
    fsHolds.onHandle = (path, handle) => {
      if (path === source && opened === undefined) opened = handle;
    };
    let failed = false;
    whenCopied(draft.directory, 'notes.txt', async () => {
      if (opened === undefined || failed) return;
      failed = true;
      await opened.close();
    });

    const staged = await store.dispatch('project', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });

    if (volume !== undefined) expect(volume.copiedByPath()).toBe(false);
    expect(failed).toBe(true);
    expect(staged).toEqual({ ok: false, reason: 'unreadable' });
    expect(logged).toContainEqual({ kind: 'unreadable', code: expect.any(String) });
    expect(readdirSync(draft.directory)).toEqual(['.record.json']);
  },
);

test('a file reached through a linked folder that stays in place is staged with its bytes', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const reports = join(home, 'reports');
  mkdirSync(reports);
  writeFileSync(join(reports, 'summary.txt'), 'quarterly summary');
  const linked = join(home, 'linked-reports');
  symlinkSync(reports, linked, process.platform === 'win32' ? 'junction' : 'dir');

  const staged = await store.dispatch('project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: join(linked, 'summary.txt'),
  });

  expect(staged).toMatchObject({ ok: true, kind: 'stage', reused: false });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
  expect(basename(staged.path)).toBe('summary.txt');
  expect(readFileSync(staged.path, 'utf8')).toBe('quarterly summary');
});

test('duplicate bytes reuse one file in a draft while independent drafts stay separate', async () => {
  const store = createChatAttachments({ home });
  const first = await store.dispatch('project-a', { kind: 'create' });
  const second = await store.dispatch('project-a', { kind: 'create' });
  if (!first.ok || first.kind !== 'create' || !second.ok || second.kind !== 'create')
    throw new Error('drafts not created');
  const bytes = new Uint8Array([9, 8, 7]);
  const one = await store.dispatch('project-a', {
    kind: 'stage',
    draftId: first.draftId,
    name: 'one.png',
    bytes,
  });
  const repeat = await store.dispatch('project-a', {
    kind: 'stage',
    draftId: first.draftId,
    name: 'two.png',
    bytes,
  });
  const independent = await store.dispatch('project-a', {
    kind: 'stage',
    draftId: second.draftId,
    name: 'one.png',
    bytes,
  });
  expect(one).toMatchObject({ ok: true, reused: false });
  expect(repeat).toEqual({ ...one, reused: true });
  expect(independent).toMatchObject({ ok: true, reused: false });
  if (!one.ok || one.kind !== 'stage' || !independent.ok || independent.kind !== 'stage')
    throw new Error('stage failed');
  expect(independent.path).not.toBe(one.path);
});

test("a file a new chat copies from a failed chat's folder keeps its bytes once the failed chat is deleted", async () => {
  const store = createChatAttachments({ home });
  const failed = await store.dispatch('project-a', { kind: 'create' });
  const replacement = await store.dispatch('project-a', { kind: 'create' });
  if (!failed.ok || failed.kind !== 'create' || !replacement.ok || replacement.kind !== 'create')
    throw new Error('drafts not created');
  const downloads = join(home, 'Downloads');
  mkdirSync(downloads);
  const source = join(downloads, 'receipt.pdf');
  const bytes = new Uint8Array([37, 80, 68, 70, 0, 255]);
  writeFileSync(source, bytes);
  const attached = await store.dispatch('project-a', {
    kind: 'stage-path',
    draftId: failed.draftId,
    path: source,
  });
  if (!attached.ok || attached.kind !== 'stage') throw new Error('file not staged');
  expect(
    await store.dispatch('project-a', {
      kind: 'associate',
      draftId: failed.draftId,
      threadId: 'failed-chat',
    }),
  ).toMatchObject({ ok: true });
  rmSync(source);

  const copied = await store.dispatch('project-a', {
    kind: 'stage-path',
    draftId: replacement.draftId,
    path: attached.path,
  });
  if (!copied.ok || copied.kind !== 'stage') throw new Error('copy not staged');
  expect(dirname(dirname(copied.path))).toBe(replacement.directory);
  expect(
    await store.dispatch('project-a', { kind: 'delete-thread', threadId: 'failed-chat' }),
  ).toEqual({ ok: true, kind: 'delete-thread' });

  expect(existsSync(attached.path)).toBe(false);
  expect(new Uint8Array(readFileSync(copied.path))).toEqual(bytes);
});

const REPORT = new Uint8Array([37, 80, 68, 70, 7, 7]);

test.each([
  ['appended to', () => new Uint8Array([...REPORT, 32, 101, 100, 105, 116])],
  ['overwritten at the same length', () => new Uint8Array([37, 80, 68, 70, 7, 8])],
] as const)(
  "a file attached again after the agent wrote beside its copy and %s it gets a copy holding the file's bytes, and the agent's files stay",
  async (_edit, edited) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'report.pdf');
    writeFileSync(source, REPORT);
    const attach = () =>
      store.dispatch('project-a', { kind: 'stage-path', draftId: draft.draftId, path: source });
    const first = await attach();
    if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
    const beside = join(dirname(first.path), 'report.md');
    writeFileSync(beside, 'notes from the agent');

    expect(await attach()).toEqual({ ...first, reused: true });

    writeFileSync(first.path, edited());
    const again = await attach();

    expect(again).toMatchObject({
      ok: true,
      kind: 'stage',
      sizeBytes: REPORT.byteLength,
      reused: false,
    });
    if (!again.ok || again.kind !== 'stage') throw new Error('file not staged again');
    expect(again.path).not.toBe(first.path);
    expect(dirname(dirname(again.path))).toBe(draft.directory);
    expect(basename(again.path)).toBe('report.pdf');
    expect(new Uint8Array(readFileSync(again.path))).toEqual(REPORT);
    expect(await attach()).toEqual({ ...again, reused: true });
    expect(
      await store.dispatch('project-a', {
        kind: 'stage',
        draftId: draft.draftId,
        name: 'pasted.pdf',
        bytes: REPORT,
      }),
    ).toEqual({ ...again, reused: true });
    expect(new Uint8Array(readFileSync(first.path))).toEqual(edited());
    expect(readFileSync(beside, 'utf8')).toBe('notes from the agent');
  },
);

const unverifiableEntries: readonly (readonly [string, (copy: string) => void, boolean])[] = [
  ['hard-linked elsewhere', (copy) => linkSync(copy, join(home, 'elsewhere.pdf')), false],
  [
    'beside a link the agent left',
    (copy) =>
      symlinkSync(
        join(home, 'outside'),
        join(dirname(copy), 'notes'),
        process.platform === 'win32' ? 'junction' : 'dir',
      ),
    true,
  ],
  ...(process.platform === 'win32' || process.getuid?.() === 0
    ? []
    : [
        [
          'made unreadable',
          (copy: string) => {
            chmodSync(copy, 0);
            beforeRemovingHome.push(() => chmodSync(copy, 0o600));
          },
          false,
        ] as const,
      ]),
];

test.each(unverifiableEntries)(
  'a file attached again after the agent left its copy %s still gets a copy holding its bytes',
  async (_state, leave, reused) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    mkdirSync(join(home, 'outside'));
    writeFileSync(join(home, 'outside', 'secret'), 'unchanged');
    const source = join(home, 'report.pdf');
    writeFileSync(source, REPORT);
    const attach = () =>
      store.dispatch('project-a', { kind: 'stage-path', draftId: draft.draftId, path: source });
    const first = await attach();
    if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
    leave(first.path);

    const again = await attach();

    expect(again).toMatchObject({ ok: true, kind: 'stage', reused });
    if (!again.ok || again.kind !== 'stage') throw new Error('file not staged again');
    expect(again.path === first.path).toBe(reused);
    expect(new Uint8Array(readFileSync(again.path))).toEqual(REPORT);
    expect(readFileSync(join(home, 'outside', 'secret'), 'utf8')).toBe('unchanged');
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  ['by path', 'stage-path'],
  ['as pasted bytes', 'stage'],
] as const)(
  "a file attached again %s after the agent locked its copy's folder gets a copy in the next numbered folder",
  async (_route, kind) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'report.pdf');
    writeFileSync(source, REPORT);
    const attach = () =>
      kind === 'stage-path'
        ? store.dispatch('project-a', { kind, draftId: draft.draftId, path: source })
        : store.dispatch('project-a', {
            kind,
            draftId: draft.draftId,
            name: 'report.pdf',
            bytes: REPORT,
          });
    const first = await attach();
    if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
    const folder = dirname(first.path);
    chmodSync(folder, 0);
    beforeRemovingHome.push(() => chmodSync(folder, 0o700));

    const again = await attach();

    expect(again).toEqual({
      ok: true,
      kind: 'stage',
      path: join(draft.directory, `${basename(folder)}-1`, 'report.pdf'),
      sizeBytes: REPORT.byteLength,
      reused: false,
    });
    if (!again.ok || again.kind !== 'stage') throw new Error('file not staged again');
    expect(new Uint8Array(readFileSync(again.path))).toEqual(REPORT);
    expect(await attach()).toEqual({ ...again, reused: true });
  },
);

test('a file attached again while Desktop is denied a look at its earlier copy, as Windows reports it, gets a copy in the next numbered folder', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const attach = () =>
    store.dispatch('project-a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'report.pdf',
      bytes: REPORT,
    });
  const first = await attach();
  if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
  fsHolds.afterLstat = (path) => {
    if (path === first.path) throw Object.assign(new Error('denied'), { code: 'EPERM' });
  };

  const again = await attach();

  expect(again).toEqual({
    ok: true,
    kind: 'stage',
    path: join(draft.directory, `${basename(dirname(first.path))}-1`, 'report.pdf'),
    sizeBytes: REPORT.byteLength,
    reused: false,
  });
  expect(await attach()).toEqual({ ...again, reused: true });
});

test("a file attached again while an I/O error stops Desktop reading its earlier copy's file entry is refused with that error logged, not copied again", async () => {
  const logged: { kind: string; code?: string; cause?: string }[] = [];
  const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
  const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const attach = () =>
    store.dispatch('project-a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'report.pdf',
      bytes: REPORT,
    });
  const first = await attach();
  if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
  fsHolds.afterLstat = (path) => {
    if (path === first.path) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
  };

  expect(await attach()).toEqual({ ok: false, reason: 'storage-failed' });
  expect(logged).toEqual([{ kind: 'storage-failed', code: 'EIO' }]);
});

test("re-attaching opens a bounded number of the agent's files however many folders it plants beside the copy", async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const bytes = new Uint8Array(4096).fill(7);
  const source = join(home, 'photo.png');
  writeFileSync(source, bytes);
  const attach = () =>
    store.dispatch('project-a', { kind: 'stage-path', draftId: draft.draftId, path: source });
  const first = await attach();
  if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
  const hash = basename(dirname(first.path));
  writeFileSync(first.path, new Uint8Array(4096).fill(8));
  const planted = 40;
  for (let copy = 1; copy <= planted; copy += 1) {
    mkdirSync(join(draft.directory, `${hash}-${copy}`));
    writeFileSync(
      join(draft.directory, `${hash}-${copy}`, 'photo.png'),
      new Uint8Array(4096).fill(9),
    );
  }
  const opened: string[] = [];
  fsHolds.beforeOpen = (path) => {
    if (dirname(dirname(path)) === draft.directory && basename(dirname(path)).startsWith(hash))
      opened.push(path);
  };

  const again = await attach();

  expect(again).toMatchObject({ ok: true, kind: 'stage', reused: false });
  if (!again.ok || again.kind !== 'stage') throw new Error('file not staged again');
  expect(new Uint8Array(readFileSync(again.path))).toEqual(bytes);
  expect(opened).toContain(first.path);
  expect(opened.length).toBeLessThan(planted);
});

test('a copy that grows while it is checked is read no further than the attached size', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const bytes = new Uint8Array(4096).fill(7);
  const source = join(home, 'photo.png');
  writeFileSync(source, bytes);
  const attach = () =>
    store.dispatch('project-a', { kind: 'stage-path', draftId: draft.draftId, path: source });
  const first = await attach();
  if (!first.ok || first.kind !== 'stage') throw new Error('file not staged');
  let read = 0;
  fsHolds.onHandle = (path, handle) => {
    if (path !== first.path) return;
    writeFileSync(first.path, new Uint8Array(8 * 1024 * 1024).fill(9), { flag: 'a' });
    const original = handle.read.bind(handle) as (
      ...args: unknown[]
    ) => Promise<{ bytesRead: number }>;
    handle.read = (async (...args: unknown[]) => {
      const result = await original(...args);
      read += result.bytesRead;
      return result;
    }) as typeof handle.read;
  };

  const again = await attach();

  expect(again).toMatchObject({ ok: true, kind: 'stage', reused: false });
  if (!again.ok || again.kind !== 'stage') throw new Error('file not staged again');
  expect(new Uint8Array(readFileSync(again.path))).toEqual(bytes);
  expect(read).toBeGreaterThan(0);
  expect(read).toBeLessThanOrEqual(bytes.byteLength + 1);
});

test('association and restart preserve a sent path until its thread is deleted', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const staged = await store.dispatch('project-a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'empty.txt',
    bytes: new Uint8Array(),
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('bytes not staged');
  expect(
    await store.dispatch('project-a', {
      kind: 'associate',
      draftId: draft.draftId,
      threadId: 'thread-a',
    }),
  ).toEqual({ ok: true, kind: 'associate', directory: draft.directory });
  const restarted = createChatAttachments({ home });
  expect(await restarted.dispatch('project-a', { kind: 'create', threadId: 'thread-a' })).toEqual(
    draft,
  );
  expect(readFileSync(staged.path).byteLength).toBe(0);
  expect(
    await restarted.dispatch('project-a', { kind: 'discard', draftId: draft.draftId }),
  ).toEqual({
    ok: false,
    reason: 'not-allowed',
  });
  expect(
    await restarted.dispatch('project-a', { kind: 'delete-thread', threadId: 'thread-a' }),
  ).toEqual({
    ok: true,
    kind: 'delete-thread',
  });
  expect(() => readFileSync(staged.path)).toThrow();
});

test.each(['renamed', 'swept', 'unbound'] as const)(
  'a reopened thread stages into the draft its agent session was granted when Desktop holds no folder bound to it (%s)',
  async (origin) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    let clock = Date.UTC(2026, 0, 1);
    const store = createChatAttachments({ home, now: () => clock });
    const channelHome = join(home, '.openknowledge-cloud');
    let grantedDraftId: string;
    let legacyFolder: string | undefined;
    if (origin === 'renamed') {
      grantedDraftId = randomUUID();
      legacyFolder = join(channelHome, 'chat-attachments', grantedDraftId);
      mkdirSync(legacyFolder, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(legacyFolder, '.record.json'),
        JSON.stringify({
          version: 1,
          project: createHash('sha256').update('project-a').digest('hex'),
          createdAt: clock,
          touchedAt: clock,
          threadId: 'thread-a',
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(legacyFolder, `${'a'.repeat(64)}-image.png`),
        new Uint8Array([137, 80, 78, 71]),
        { mode: 0o600 },
      );
    } else {
      const draft = await store.dispatch('project-a', { kind: 'create' });
      if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
      grantedDraftId = draft.draftId;
      if (origin === 'swept') {
        expect(
          await store.dispatch('project-a', {
            kind: 'associate',
            draftId: grantedDraftId,
            threadId: 'thread-a',
          }),
        ).toMatchObject({ ok: true });
        clock += 30 * 24 * 60 * 60 * 1000;
        await store.sweep();
        expect(existsSync(draft.directory)).toBe(false);
      }
    }
    const legacyBefore = legacyFolder === undefined ? undefined : readdirSync(legacyFolder).sort();

    const reopened = await store.dispatch('project-a', {
      kind: 'create',
      threadId: 'thread-a',
      draftId: grantedDraftId,
    });

    const grantedFolder = join(channelHome, 'uploads', grantedDraftId);
    expect(reopened).toEqual({
      ok: true,
      kind: 'create',
      draftId: grantedDraftId,
      directory: grantedFolder,
    });
    const source = join(home, 'second.pdf');
    writeFileSync(source, '%PDF-1.4\nsecond\n%%EOF\n');
    const staged = await store.dispatch('project-a', {
      kind: 'stage-path',
      draftId: grantedDraftId,
      path: source,
    });
    if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
    expect(dirname(dirname(staged.path))).toBe(grantedFolder);
    if (legacyFolder !== undefined) expect(readdirSync(legacyFolder).sort()).toEqual(legacyBefore);
  },
);

test('a reopened thread cannot take over a draft folder bound to another thread or brain', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  expect(
    await store.dispatch('project-a', {
      kind: 'associate',
      draftId: draft.draftId,
      threadId: 'thread-a',
    }),
  ).toMatchObject({ ok: true });
  for (const [brain, threadId] of [
    ['project-a', 'thread-b'],
    ['project-b', 'thread-a'],
  ] as const) {
    const attempt = await store.dispatch(brain, {
      kind: 'create',
      threadId,
      draftId: draft.draftId,
    });
    expect(attempt.ok && attempt.kind === 'create' ? attempt.draftId : undefined).not.toBe(
      draft.draftId,
    );
  }
  expect(await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' })).toEqual(
    draft,
  );
});

test.each(['missing', 'unbound'] as const)(
  'a draft folder a reopened thread takes by its granted id belongs to that thread (%s)',
  async (state) => {
    let clock = Date.UTC(2026, 0, 1);
    const store = createChatAttachments({ home, now: () => clock });
    let draftId = randomUUID();
    if (state === 'unbound') {
      const draft = await store.dispatch('project-a', { kind: 'create' });
      if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
      draftId = draft.draftId;
    }
    const reopened = await store.dispatch('project-a', {
      kind: 'create',
      threadId: 'thread-a',
      draftId,
    });
    if (!reopened.ok || reopened.kind !== 'create') throw new Error('draft not reopened');
    clock += 24 * 60 * 60 * 1000;
    await store.sweep();
    expect(existsSync(reopened.directory)).toBe(true);
    expect(
      await store.dispatch('project-a', { kind: 'delete-thread', threadId: 'thread-a' }),
    ).toEqual({ ok: true, kind: 'delete-thread' });
    expect(existsSync(reopened.directory)).toBe(false);
  },
);

test.each([
  ['gone', { code: 'ENOENT' }, (record: string) => rmSync(record)],
  ['empty', { cause: 'record-damaged' }, (record: string) => writeFileSync(record, '')],
  [
    'cut short',
    { cause: 'record-damaged' },
    (record: string) => writeFileSync(record, '{"version":1,"pro'),
  ],
  [
    'from another schema',
    { cause: 'record-damaged' },
    (record: string) => writeFileSync(record, JSON.stringify({ version: 2 })),
  ],
  [
    'larger than the read limit',
    { cause: 'record-damaged' },
    (record: string) => writeFileSync(record, oversizeRecord(readFileSync(record, 'utf8'))),
  ],
] as const)(
  "a thread draft whose record is %s is claimed again by the next create for that thread, and stays its project's",
  async (_state, detail, damage) => {
    const logged: { kind: string; code?: string; cause?: string; message: string }[] = [];
    const store = createChatAttachments({
      home,
      log: { warn: (fields, message) => logged.push({ ...fields, message }) },
    });
    const draftId = randomUUID();
    const first = await store.dispatch('project-a', {
      kind: 'create',
      threadId: 'thread-a',
      draftId,
    });
    if (!first.ok || first.kind !== 'create') throw new Error('draft not created');
    damage(join(first.directory, '.record.json'));
    expect(
      await store.dispatch('project-a', {
        kind: 'stage',
        draftId,
        name: 'notes.txt',
        bytes: new Uint8Array([1]),
      }),
    ).toEqual({ ok: false, reason: 'storage-failed' });
    expect(logged).toEqual([
      { kind: 'storage-failed', ...detail, message: 'chat attachment refused' },
    ]);

    expect(
      await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a', draftId }),
    ).toEqual(first);
    expect(logged.slice(1)).toEqual([
      { kind: 'storage-failed', ...detail, message: 'chat attachment draft claimed again' },
    ]);
    expect(
      await store.dispatch('project-a', {
        kind: 'stage',
        draftId,
        name: 'notes.txt',
        bytes: new Uint8Array([1]),
      }),
    ).toMatchObject({ ok: true, kind: 'stage' });
    expect(
      await store.dispatch('project-b', { kind: 'create', threadId: 'thread-a', draftId }),
    ).toEqual({ ok: false, reason: 'not-allowed' });
  },
);

test.runIf(process.platform !== 'win32')(
  'a named pipe swapped in for a draft record as it is opened is refused without stalling other attachment work',
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const record = join(draft.directory, '.record.json');
    const pipe = join(home, 'pipe');
    execFileSync('mkfifo', [pipe]);
    let swapped = false;
    fsHolds.beforeOpen = (path) => {
      if (path !== record || swapped) return;
      swapped = true;
      renameSync(pipe, record);
    };
    const staging = store.dispatch('project-a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'notes.txt',
      bytes: new Uint8Array([1]),
    });
    const staged = await settlesWithin(staging, otherWorkBoundMs);
    if (!staged.settled) closeSync(openSync(record, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
    await staging;

    expect(swapped).toBe(true);
    expect(staged).toEqual({ settled: true, value: { ok: false, reason: 'unsafe-path' } });
    expect(
      await settlesWithin(store.dispatch('project-b', { kind: 'create' }), otherWorkBoundMs),
    ).toMatchObject({ settled: true, value: { ok: true, kind: 'create' } });
  },
);

test('a draft id without a thread is refused', async () => {
  const store = createChatAttachments({ home });
  expect(await store.dispatch('project-a', { kind: 'create', draftId: randomUUID() })).toEqual({
    ok: false,
    reason: 'invalid-request',
  });
});

test('retention expires unsent drafts at 24 hours and sent folders at 30 untouched days', async () => {
  let clock = 0;
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  const sent = await store.dispatch('project-a', { kind: 'create', threadId: 'sent' });
  const active = await store.dispatch('project-a', { kind: 'create', threadId: 'active' });
  if (
    !draft.ok ||
    draft.kind !== 'create' ||
    !sent.ok ||
    sent.kind !== 'create' ||
    !active.ok ||
    active.kind !== 'create'
  )
    throw new Error('folders not created');
  clock = 24 * 60 * 60 * 1000 - 1;
  await store.sweep();
  expect(statSync(draft.directory).isDirectory()).toBe(true);
  clock += 1;
  await store.sweep();
  expect(() => statSync(draft.directory)).toThrow();
  expect(statSync(sent.directory).isDirectory()).toBe(true);
  clock = 30 * 24 * 60 * 60 * 1000 - 1;
  await store.sweep();
  expect(statSync(sent.directory).isDirectory()).toBe(true);
  expect(await store.dispatch('project-a', { kind: 'touch', threadId: 'active' })).toEqual({
    ok: true,
    kind: 'touch',
  });
  clock += 1;
  await createChatAttachments({ home, now: () => clock }).sweep();
  expect(() => statSync(sent.directory)).toThrow();
  expect(statSync(active.directory).isDirectory()).toBe(true);
});

test('discard cancels a late stage and brain ownership fences every draft operation', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  expect(
    await store.dispatch('project-b', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'a',
      bytes: new Uint8Array([1]),
    }),
  ).toEqual({ ok: false, reason: 'not-allowed' });
  expect(await store.dispatch('project-b', { kind: 'discard', draftId: draft.draftId })).toEqual({
    ok: false,
    reason: 'not-allowed',
  });
  expect(await store.dispatch('project-a', { kind: 'discard', draftId: draft.draftId })).toEqual({
    ok: true,
    kind: 'discard',
  });
  expect(
    await store.dispatch('project-a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'a',
      bytes: new Uint8Array([1]),
    }),
  ).toEqual({ ok: false, reason: 'cancelled' });
});

test('untrusted names and draft IDs cannot select a path outside their generated folder', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const staged = await store.dispatch('a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: '../../escaped\\name.pdf',
    bytes: new Uint8Array([4]),
  });
  expect(staged.ok).toBe(true);
  if (!staged.ok || staged.kind !== 'stage') throw new Error('stage failed');
  expect(staged.path.startsWith(draft.directory + sep)).toBe(true);
  expect(readFileSync(staged.path)).toEqual(Buffer.from([4]));
  expect(
    await store.dispatch('a', {
      kind: 'stage',
      draftId: '../escape',
      name: 'a',
      bytes: new Uint8Array(),
    }),
  ).toEqual({ ok: false, reason: 'invalid-request' });
});

test('a replaced staging directory refuses writes and sweep never follows it', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), 'unchanged');
  renameSync(draft.directory, `${draft.directory}-old`);
  symlinkSync(outside, draft.directory, process.platform === 'win32' ? 'junction' : 'dir');
  expect(
    await store.dispatch('a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'a',
      bytes: new Uint8Array([4]),
    }),
  ).toEqual({ ok: false, reason: 'unsafe-path' });
  await store.sweep();
  expect(readdirSync(outside)).toEqual(['keep']);
  expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('unchanged');
});

test.each([
  ['stage', 'before its empty-folder check'],
  ['stage', 'just before the copy moves in'],
  ['stage-path', 'before its empty-folder check'],
  ['stage-path', 'just before the copy moves in'],
] as const)(
  'a %s request whose draft content folder is replaced by a link %s is refused, and nothing lands where the link leads',
  async (kind, moment) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const bytes = new Uint8Array([37, 80, 68, 70, 1, 2, 3]);
    const source = join(home, 'config');
    writeFileSync(source, bytes);
    const contentFolder = join(draft.directory, createHash('sha256').update(bytes).digest('hex'));
    const outside = join(home, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'unchanged');
    let planted = 0;
    const plant = () => {
      if (planted > 0) return;
      if (existsSync(contentFolder)) renameSync(contentFolder, `${contentFolder}-moved`);
      symlinkSync(outside, contentFolder, process.platform === 'win32' ? 'junction' : 'dir');
      planted += 1;
    };
    if (moment === 'before its empty-folder check') {
      fsHolds.beforeRmdir = (path) => {
        if (path === contentFolder) plant();
      };
      fsHolds.beforeRename = (from) => {
        if (from === contentFolder) plant();
      };
    } else
      fsHolds.beforeRename = (_from, to) => {
        if (to === contentFolder || to.startsWith(`${contentFolder}${sep}`)) plant();
      };

    const staged = await store.dispatch(
      'project-a',
      kind === 'stage'
        ? { kind, draftId: draft.draftId, name: 'config', bytes }
        : { kind, draftId: draft.draftId, path: source },
    );

    expect(planted).toBe(1);
    expect(staged).toEqual({ ok: false, reason: 'unsafe-path' });
    expect(lstatSync(contentFolder).isSymbolicLink()).toBe(true);
    expect(realpathSync(contentFolder)).toBe(realpathSync(outside));
    expect(readdirSync(outside)).toEqual(['keep']);
    expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('unchanged');
  },
);

test.each(['stage', 'stage-path'] as const)(
  'a %s request whose draft content folder gains a file before its empty-folder check is refused, and the file stays where it was written',
  async (kind) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const bytes = new Uint8Array([37, 80, 68, 70, 4, 5, 6]);
    const source = join(home, 'notes');
    writeFileSync(source, bytes);
    const contentFolder = join(draft.directory, createHash('sha256').update(bytes).digest('hex'));
    const written = join(contentFolder, 'written');
    let populated = 0;
    const populate = (path: string) => {
      if (path !== contentFolder || populated > 0) return;
      mkdirSync(contentFolder, { recursive: true });
      writeFileSync(written, 'saved');
      populated += 1;
    };
    fsHolds.beforeRmdir = populate;
    fsHolds.beforeRename = populate;

    const staged = await store.dispatch(
      'project-a',
      kind === 'stage'
        ? { kind, draftId: draft.draftId, name: 'notes', bytes }
        : { kind, draftId: draft.draftId, path: source },
    );

    expect(populated).toBe(1);
    expect(staged).toEqual({ ok: false, reason: 'unsafe-path' });
    expect(readdirSync(contentFolder)).toEqual(['written']);
    expect(readFileSync(written, 'utf8')).toBe('saved');
  },
);

test.each([
  ['stable', '.openknowledge'],
  ['beta', '.openknowledge-beta'],
  ['cloud', '.openknowledge-cloud'],
] as const)('staging follows the %s channel home', async (channel, directory) => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  const draft = await createChatAttachments({ home }).dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  expect(draft.directory.startsWith(join(home, directory, 'uploads') + sep)).toBe(true);
  expect(dirname(draft.directory)).toBe(uploadsRoot(DESKTOP_PRODUCTS[channel], home));
  if (process.platform !== 'win32') {
    expect(statSync(join(home, directory, 'uploads')).mode & 0o777).toBe(0o700);
    expect(statSync(join(draft.directory, '.record.json')).mode & 0o777).toBe(0o600);
  }
});

test('staging works in a cloud uploads folder that the path upload door created before Desktop', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const root = uploadsRoot(DESKTOP_PRODUCTS.cloud, home);
  expect(await ensureUploadsFolder(root)).toMatchObject({ kind: 'usable' });
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const bytes = new Uint8Array([7, 7, 7]);
  const staged = await store.dispatch('project', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'shot.png',
    bytes,
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('bytes not staged');
  expect(dirname(dirname(dirname(staged.path)))).toBe(root);
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
  if (process.platform !== 'win32') expect(statSync(root).mode & 0o777).toBe(0o700);
});

test('filesystem refusal and sweep logs carry only bounded reasons, never attachment names', async () => {
  const nonce = 'nonce-secret-file-7829.pdf';
  const logPath = join(home, 'capture.log');
  const sink = pino.destination({ dest: logPath, sync: true });
  const log = pino({ level: 'warn' }, sink);
  const store = createChatAttachments({ home, log });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const metadata = join(draft.directory, '.record.json');
  const saved = readFileSync(metadata);
  rmSync(metadata);
  expect(
    await store.dispatch('a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: nonce,
      bytes: new Uint8Array([1]),
    }),
  ).toEqual({ ok: false, reason: 'storage-failed' });
  await store.sweep();
  log.flush();
  const capture = readFileSync(logPath, 'utf8');
  expect(capture).toContain('storage-failed');
  expect(capture).not.toContain(nonce);
  expect(capture).not.toContain(draft.directory);
  writeFileSync(metadata, saved);
  expect(
    await store.dispatch('a', {
      kind: 'stage',
      draftId: draft.draftId,
      name: nonce,
      bytes: new Uint8Array([1]),
    }),
  ).toMatchObject({ ok: true, kind: 'stage' });
  sink.end();
});

test('a replaced staged file is refused without following a symlink to outside bytes', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const input = {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'file.bin',
    bytes: new Uint8Array([5]),
  } as const;
  const staged = await store.dispatch('a', input);
  if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'unchanged');
  rmSync(staged.path);
  symlinkSync(outside, staged.path, process.platform === 'win32' ? 'junction' : 'dir');
  expect(await store.dispatch('a', input)).toEqual({ ok: false, reason: 'unsafe-path' });
  expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('unchanged');
});

test('one damaged draft does not block independent thread folders', async () => {
  const store = createChatAttachments({ home });
  const damaged = await store.dispatch('a', { kind: 'create' });
  if (!damaged.ok || damaged.kind !== 'create') throw new Error('draft not created');
  rmSync(join(damaged.directory, '.record.json'));
  const thread = await store.dispatch('b', { kind: 'create', threadId: 'healthy' });
  expect(thread).toMatchObject({ ok: true, kind: 'create' });
});

test('the sweep removes copies a crash left in the assembly folder and record leftovers in a live draft, but not a copy still in flight or a file an agent added', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const leftover = `.record-${randomUUID()}`;
  writeFileSync(join(draft.directory, leftover), '{"partial"');
  const agentFiles = ['.record-notes.txt', '.stage-notes.txt'].map((name) =>
    join(draft.directory, name),
  );
  for (const file of agentFiles) writeFileSync(file, 'from the agent');
  const staging = stagingOf(draft.directory);
  const orphan = join(staging, randomUUID());
  mkdirSync(orphan);
  writeFileSync(join(orphan, 'report.pdf'), 'partial');
  const source = join(home, 'large.pdf');
  writeFileSync(source, new Uint8Array([37, 80, 68, 70, 5]));
  const copy = holdFs(
    'open',
    (target) => dirname(dirname(target)) === staging && basename(target) === 'large.pdf',
  );
  const staged = store.dispatch('project-a', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });
  let inFlight: string[] = [];
  let swept = { draft: [] as string[], staging: [] as string[] };
  try {
    await copy.engaged;
    inFlight = readdirSync(staging).filter((entry) => join(staging, entry) !== orphan);

    await store.sweep();

    swept = { draft: readdirSync(draft.directory), staging: readdirSync(staging) };
  } finally {
    copy.release();
    await Promise.allSettled([staged]);
  }

  expect(inFlight).toHaveLength(1);
  expect(swept.staging).toEqual(inFlight);
  expect(swept.draft).not.toContain(leftover);
  expect(swept.draft).toContain('.record.json');
  for (const file of agentFiles) expect(readFileSync(file, 'utf8')).toBe('from the agent');
  expect(await staged).toMatchObject({ ok: true, kind: 'stage', reused: false });
});

test('a folder an agent put at a Desktop record name is not removed by the sweep', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const victim = join(home, 'victim');
  mkdirSync(victim);
  writeFileSync(join(victim, 'precious.txt'), 'keep');
  const planted = join(draft.directory, `.record-${randomUUID()}`);
  mkdirSync(planted);
  writeFileSync(join(planted, 'inside.txt'), 'from the agent');
  symlinkSync(victim, join(planted, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  await store.sweep();

  expect(readFileSync(join(victim, 'precious.txt'), 'utf8')).toBe('keep');
  expect(readFileSync(join(planted, 'inside.txt'), 'utf8')).toBe('from the agent');
  expect(existsSync(join(draft.directory, '.record.json'))).toBe(true);
});

test('a crash orphan without readable metadata still expires at the 30-day backstop', async () => {
  let clock = Date.now();
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  rmSync(join(draft.directory, '.record.json'));
  utimesSync(draft.directory, clock / 1000, clock / 1000);
  clock += 30 * 24 * 60 * 60 * 1000 - 1;
  await store.sweep();
  expect(statSync(draft.directory).isDirectory()).toBe(true);
  clock += 2;
  await store.sweep();
  expect(() => statSync(draft.directory)).toThrow();
});

test('a folder an agent made in the uploads folder under a draft-shaped name keeps its files past the 30-day backstop, and is not logged as a refused attachment', async () => {
  let clock = Date.now();
  const logged: string[] = [];
  const store = createChatAttachments({
    home,
    now: () => clock,
    log: { warn: (_fields, message) => logged.push(message) },
  });
  const live = await store.dispatch('a', { kind: 'create' });
  if (!live.ok || live.kind !== 'create') throw new Error('draft not created');
  const agentFolder = join(dirname(live.directory), randomUUID());
  mkdirSync(join(agentFolder, 'sub'), { recursive: true });
  writeFileSync(join(agentFolder, 'report.pdf'), 'copied by the agent');
  writeFileSync(join(agentFolder, 'sub', 'notes.txt'), 'nested');
  utimesSync(agentFolder, clock / 1000, clock / 1000);
  clock += 30 * 24 * 60 * 60 * 1000 + 1;

  await store.sweep();

  expect(readFileSync(join(agentFolder, 'report.pdf'), 'utf8')).toBe('copied by the agent');
  expect(readFileSync(join(agentFolder, 'sub', 'notes.txt'), 'utf8')).toBe('nested');
  expect(() => statSync(live.directory)).toThrow();
  expect(logged).not.toContain('chat attachment refused');
});

test('a crash orphan holding only a half-written record still expires at the 30-day backstop', async () => {
  let clock = Date.now();
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  rmSync(join(draft.directory, '.record.json'));
  writeFileSync(join(draft.directory, `.record-${randomUUID()}`), '{"version":1,"pro');
  utimesSync(draft.directory, clock / 1000, clock / 1000);
  clock += 30 * 24 * 60 * 60 * 1000 + 1;

  await store.sweep();

  expect(existsSync(draft.directory)).toBe(false);
});

test('the sweep counts a draft whose record is larger than the read limit as damaged and keeps the folder', async () => {
  const logged: { kind: string; cause?: string; message: string }[] = [];
  const store = createChatAttachments({
    home,
    log: { warn: (fields, message) => logged.push({ ...fields, message }) },
  });
  const draft = await store.dispatch('a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const record = join(draft.directory, '.record.json');
  writeFileSync(record, oversizeRecord(readFileSync(record, 'utf8')));

  await store.sweep();

  expect(logged).toEqual([
    {
      kind: 'storage-failed',
      cause: 'record-damaged',
      message: 'chat attachment draft record unreadable',
    },
  ]);
  expect(existsSync(draft.directory)).toBe(true);
});

test('a draft whose record grows past the read limit while it is read counts as damaged', async () => {
  const logged: { kind: string; cause?: string; message: string }[] = [];
  const store = createChatAttachments({
    home,
    log: { warn: (fields, message) => logged.push({ ...fields, message }) },
  });
  const draft = await store.dispatch('project-a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const record = join(draft.directory, '.record.json');
  let grown = false;
  fsHolds.onHandle = (path, handle) => {
    if (path !== record || grown) return;
    const read = handle.read.bind(handle);
    handle.read = ((...args: Parameters<typeof read>) => {
      if (!grown) {
        grown = true;
        writeFileSync(record, oversizeRecord(readFileSync(record, 'utf8')));
      }
      return read(...args);
    }) as typeof handle.read;
  };

  const staged = await store.dispatch('project-a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'notes.txt',
    bytes: new Uint8Array([1]),
  });

  expect(grown).toBe(true);
  expect(staged).toEqual({ ok: false, reason: 'storage-failed' });
  expect(logged).toEqual([
    { kind: 'storage-failed', cause: 'record-damaged', message: 'chat attachment refused' },
  ]);
});

test('a chat folder whose record became unreadable is removed whole once untouched for 30 days', async () => {
  let clock = Date.now();
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('a', { kind: 'create', threadId: 'thread-a' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const staged = await store.dispatch('a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'kept.png',
    bytes: new Uint8Array([3, 1, 4]),
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('bytes not staged');
  writeFileSync(join(draft.directory, '.record.json'), JSON.stringify({ version: 2 }));
  utimesSync(draft.directory, clock / 1000, clock / 1000);
  clock += 30 * 24 * 60 * 60 * 1000 - 1;

  await store.sweep();
  expect(readFileSync(staged.path)).toHaveLength(3);
  clock += 2;
  await store.sweep();

  expect(existsSync(draft.directory)).toBe(false);
});

test('a partial staging write can be retried without publishing incomplete bytes', async () => {
  const { spawnSync } = await import('node:child_process');
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('partial-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const script = `import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    let written=0;
    const fault=async (write,data)=>{await write(data.subarray(0,1024));written=1024;throw Object.assign(new Error('full'),{code:'ENOSPC'});};
    const writeSync=fs.writeFileSync;
    fs.writeFileSync=(path,data,...args)=>{
      if(ArrayBuffer.isView(data)&&data.byteLength===16384){writeSync(path,data.subarray(0,1024),...args);written=1024;throw Object.assign(new Error('full'),{code:'ENOSPC'});}
      return writeSync(path,data,...args);
    };
    const open=fs.promises.open;
    fs.promises.open=async (...args)=>{
      const handle=await open(...args);
      const write=handle.writeFile.bind(handle);
      handle.writeFile=(data,...rest)=>ArrayBuffer.isView(data)&&data.byteLength===16384?fault(bytes=>write(bytes,...rest),data):write(data,...rest);
      return handle;
    };
    syncBuiltinESMExports();
    const {createChatAttachments}=await import(${JSON.stringify(new URL('./chat-attachments.ts', import.meta.url).href)});
    const {attachmentSourcesHere}=await import(${JSON.stringify(new URL('./chat-attachment-source.ts', import.meta.url).href)});
    const store=createChatAttachments({home:${JSON.stringify(home)},sources:attachmentSourcesHere});
    const result=await store.dispatch('partial-project', {kind:'stage',draftId:${JSON.stringify(draft.draftId)},name:'retry.bin',bytes:new Uint8Array(16384).fill(37)});
    console.log(JSON.stringify({result,written}));`;
  const limited = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  expect(limited.status, limited.stderr).toBe(0);
  expect(JSON.parse(limited.stdout)).toEqual({
    result: { ok: false, reason: 'storage-failed' },
    written: 1024,
  });
  expect(readdirSync(draft.directory).filter((name) => /^[a-f0-9]{64}/.test(name))).toEqual([]);
  const staged = await store.dispatch('partial-project', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'retry.bin',
    bytes: new Uint8Array(16384).fill(37),
  });
  expect(staged).toMatchObject({ ok: true, kind: 'stage', reused: false });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('retry did not stage');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(new Uint8Array(16384).fill(37));
  expect(
    await store.dispatch('partial-project', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'retry.bin',
      bytes: new Uint8Array(16384).fill(37),
    }),
  ).toEqual({ ...staged, reused: true });
});

test.runIf(process.platform !== 'win32')(
  'a platform copy that fails partway publishes nothing and a retry stages the whole file',
  async () => {
    const { spawnSync } = await import('node:child_process');
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('partial-project', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const source = join(home, 'large.bin');
    writeFileSync(source, new Uint8Array(16384).fill(41));
    const script = `import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import childProcess from 'node:child_process';
    let written=0;
    childProcess.execFile=(file,args,options,done)=>{
      if(file!=='/bin/cp')return done(null,'0','');
      fs.writeFileSync(args.at(-1),new Uint8Array(1024).fill(41),{flag:'wx',mode:0o600});
      written=fs.statSync(args.at(-1)).size;
      done(Object.assign(new Error('clone failed'),{code:1}),'','');
    };
    fs.promises.copyFile=async (from,to)=>{
      const handle=await fs.promises.open(to,'wx',0o600);
      try{await handle.write(new Uint8Array(1024).fill(41));}finally{await handle.close();}
      written=(await fs.promises.stat(to)).size;
      throw Object.assign(new Error('full'),{code:'ENOSPC'});
    };
    syncBuiltinESMExports();
    const {createChatAttachments}=await import(${JSON.stringify(new URL('./chat-attachments.ts', import.meta.url).href)});
    const {attachmentSourcesHere}=await import(${JSON.stringify(new URL('./chat-attachment-source.ts', import.meta.url).href)});
    const store=createChatAttachments({home:${JSON.stringify(home)},sources:attachmentSourcesHere});
    const result=await store.dispatch('partial-project',{kind:'stage-path',draftId:${JSON.stringify(draft.draftId)},path:${JSON.stringify(source)}});
    console.log(JSON.stringify({result,written}));`;
    const limited = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    expect(limited.status, limited.stderr).toBe(0);
    expect(JSON.parse(limited.stdout)).toEqual({
      result: { ok: false, reason: 'storage-failed' },
      written: 1024,
    });
    expect(readdirSync(draft.directory)).toEqual(['.record.json']);
    const staged = await store.dispatch('partial-project', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });
    expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: 16384, reused: false });
    if (!staged.ok || staged.kind !== 'stage') throw new Error('retry did not stage');
    expect(new Uint8Array(readFileSync(staged.path))).toEqual(new Uint8Array(16384).fill(41));
  },
);

const CONTROL_HEARTBEAT_SLOTS = 1 << 16;

function startControlHeartbeat(): { readonly beats: () => number[]; stop(): Promise<number> } {
  const ticks = new Float64Array(
    new SharedArrayBuffer(Float64Array.BYTES_PER_ELEMENT * (CONTROL_HEARTBEAT_SLOTS + 1)),
  );
  const worker = new Worker(
    `const ticks = new Float64Array(require('node:worker_threads').workerData);
const beat = () => {
  const count = ticks[0];
  if (count < ticks.length - 1) {
    ticks[count + 1] = performance.timeOrigin + performance.now();
    ticks[0] = count + 1;
  }
  setTimeout(beat, 1);
};
beat();`,
    { eval: true, workerData: ticks.buffer },
  );
  return {
    beats: () => Array.from(ticks.subarray(1, ticks[0] + 1)),
    stop: () => worker.terminate(),
  };
}

test('staging a large file by path does not block heartbeats', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('heartbeat-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('No draft');
  const source = join(home, 'large-video.mov');
  writeFileSync(source, new Uint8Array([1, 2, 3]));
  truncateSync(source, 256 * 1024 * 1024);
  const control = startControlHeartbeat();
  onTestFinished(() => control.stop());
  while (control.beats().length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  const now = () => performance.timeOrigin + performance.now();
  let previous = now();
  let firstHeartbeat = Number.NaN;
  let beatCount = 1;
  const intervals: { from: number; to: number }[] = [];
  const recordHeartbeat = () => {
    const at = now();
    if (at - previous >= 100) intervals.push({ from: previous, to: at });
    previous = at;
    beatCount += 1;
    return at;
  };
  let active = true;
  let handle: ReturnType<typeof setImmediate>;
  const tick = () => {
    const at = recordHeartbeat();
    if (beatCount === 2) firstHeartbeat = at;
    if (active) handle = setImmediate(tick);
  };
  handle = setImmediate(tick);
  try {
    const staged = await store.dispatch('heartbeat-project', {
      kind: 'stage-path',
      draftId: draft.draftId,
      path: source,
    });
    active = false;
    clearImmediate(handle);
    recordHeartbeat();
    await control.stop();
    const controlBeats = control.beats();
    const stalls: { wallMs: number; controlGapMs: number }[] = [];
    for (const { from, to } of intervals) {
      let last = from;
      let controlGapMs = 0;
      for (const at of controlBeats) {
        if (at <= from) continue;
        if (at >= to) break;
        controlGapMs = Math.max(controlGapMs, at - last);
        last = at;
      }
      stalls.push({ wallMs: to - from, controlGapMs: Math.max(controlGapMs, to - last) });
    }
    expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: 256 * 1024 * 1024 });
    expect(beatCount).toBeGreaterThan(3);
    expect(controlBeats.at(-1)).toBeGreaterThan(firstHeartbeat);
    expect(
      stalls,
      'main-thread gaps of 100 ms or more, each with the longest gap a worker thread in this process saw inside it',
    ).toEqual([]);
  } finally {
    active = false;
    clearImmediate(handle);
  }
});

test('staging yields the event loop while durable attachment work is pending', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('responsive-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  let settled = false;
  let responsive = false;
  const tick = new Promise<void>((resolve) =>
    setImmediate(() => {
      responsive = !settled;
      resolve();
    }),
  );
  const staged = await Promise.resolve(
    await store.dispatch('responsive-project', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'large.bin',
      bytes: new Uint8Array(1024 * 1024).fill(71),
    }),
  ).then((result) => {
    settled = true;
    return result;
  });
  await tick;
  expect(staged).toMatchObject({ ok: true, kind: 'stage' });
  expect(responsive).toBe(true);
});

test('a file still copying in one brain does not hold up attachment work in another brain', async () => {
  const store = createChatAttachments({ home });
  const copying = await store.dispatch('copying-project', { kind: 'create' });
  if (!copying.ok || copying.kind !== 'create') throw new Error('draft not created');
  const large = join(home, 'large.bin');
  writeFileSync(large, new Uint8Array(65536).fill(23));
  const note = join(home, 'note.txt');
  writeFileSync(note, 'quick note');
  const hold = holdFs(
    'open',
    (target) =>
      dirname(dirname(target)) === stagingOf(copying.directory) && basename(target) === 'large.bin',
  );
  const staging = store.dispatch('copying-project', {
    kind: 'stage-path',
    draftId: copying.draftId,
    path: large,
  });
  const started: Promise<unknown>[] = [staging];
  let other: { settled: true; value: ChatAttachmentResult[] } | { settled: false } = {
    settled: false,
  };
  try {
    expect(await settlesWithin(hold.engaged, otherWorkBoundMs)).toEqual({
      settled: true,
      value: undefined,
    });
    const otherWork = (async (): Promise<ChatAttachmentResult[]> => {
      const draft = await store.dispatch('other-project', { kind: 'create' });
      if (!draft.ok || draft.kind !== 'create') return [draft];
      return [
        draft,
        await store.dispatch('other-project', {
          kind: 'stage-path',
          draftId: draft.draftId,
          path: note,
        }),
        await store.dispatch('other-project', {
          kind: 'stage',
          draftId: draft.draftId,
          name: 'pasted.txt',
          bytes: new TextEncoder().encode('pasted'),
        }),
      ];
    })();
    started.push(otherWork);
    other = await settlesWithin(otherWork, otherWorkBoundMs);
  } finally {
    hold.release();
    await Promise.allSettled(started);
  }
  expect(other).toMatchObject({
    settled: true,
    value: [
      { ok: true, kind: 'create' },
      { ok: true, kind: 'stage', sizeBytes: 10, reused: false },
      { ok: true, kind: 'stage', sizeBytes: 6, reused: false },
    ],
  });
  if (!other.settled) throw new Error('other project work did not settle');
  const stagedNote = other.value[1];
  if (!stagedNote?.ok || stagedNote.kind !== 'stage') throw new Error('note not staged');
  expect(readFileSync(stagedNote.path, 'utf8')).toBe('quick note');
  const staged = await staging;
  expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: 65536, reused: false });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('large file not staged');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(new Uint8Array(65536).fill(23));
});

test('re-staging a file a draft already holds does not hold up attachment work in another brain', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('copying-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const large = join(home, 'large.bin');
  writeFileSync(large, new Uint8Array(65536).fill(37));
  const first = await store.dispatch('copying-project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: large,
  });
  if (!first.ok || first.kind !== 'stage') throw new Error('large file not staged');
  const hold = holdFs('open', first.path);
  const restaging = store.dispatch('copying-project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: large,
  });
  const started: Promise<unknown>[] = [restaging];
  let other: { settled: true; value: ChatAttachmentResult } | { settled: false } = {
    settled: false,
  };
  try {
    expect(await settlesWithin(hold.engaged, otherWorkBoundMs)).toEqual({
      settled: true,
      value: undefined,
    });
    const otherWork = store.dispatch('other-project', { kind: 'create' });
    started.push(otherWork);
    other = await settlesWithin(otherWork, otherWorkBoundMs);
  } finally {
    hold.release();
    await Promise.allSettled(started);
  }
  expect(other).toMatchObject({ settled: true, value: { ok: true, kind: 'create' } });
  expect(await restaging).toEqual({ ...first, reused: true });
});

test("a delivery retained while its draft's file is still copying is kept once the copy lands", async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('copying-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const large = join(home, 'large.bin');
  writeFileSync(large, new Uint8Array(65536).fill(29));
  const hold = holdFs(
    'open',
    (target) =>
      dirname(dirname(target)) === stagingOf(draft.directory) && basename(target) === 'large.bin',
  );
  const staging = store.dispatch('copying-project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: large,
  });
  const started: Promise<unknown>[] = [staging];
  let retaining: Promise<unknown> = Promise.resolve();
  try {
    expect(await settlesWithin(hold.engaged, otherWorkBoundMs)).toEqual({
      settled: true,
      value: undefined,
    });
    retaining = store.dispatch('copying-project', {
      kind: 'retain',
      draftId: draft.draftId,
      deliveryId: randomUUID(),
    });
    started.push(retaining);
    await settlesWithin(retaining, otherWorkBoundMs);
  } finally {
    hold.release();
    await Promise.allSettled(started);
  }
  expect(await staging).toMatchObject({ ok: true, kind: 'stage', reused: false });
  expect(await retaining).toEqual({ ok: true, kind: 'retain' });
  expect(
    await store.dispatch('copying-project', { kind: 'discard', draftId: draft.draftId }),
  ).toEqual({ ok: false, reason: 'not-allowed' });
});

test('discarding a draft while its file is still being staged leaves nothing behind', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('copying-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const large = join(home, 'large.bin');
  writeFileSync(large, new Uint8Array(65536).fill(31));
  const assembly = stagingOf(draft.directory);
  const hold = holdFs('open', (target) => dirname(dirname(target)) === assembly);
  const staging = store.dispatch('copying-project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: large,
  });
  const started: Promise<unknown>[] = [staging];
  let discarding: Promise<unknown> = Promise.resolve();
  try {
    expect(await settlesWithin(hold.engaged, otherWorkBoundMs)).toEqual({
      settled: true,
      value: undefined,
    });
    discarding = store.dispatch('copying-project', { kind: 'discard', draftId: draft.draftId });
    started.push(discarding);
    await settlesWithin(discarding, otherWorkBoundMs);
  } finally {
    hold.release();
    await Promise.allSettled(started);
  }
  expect(await discarding).toEqual({ ok: true, kind: 'discard' });
  expect(existsSync(draft.directory)).toBe(false);
  expect(readdirSync(assembly)).toEqual([]);
});

test('on Windows, discarding a draft retries the move a briefly held file blocks', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  await store.dispatch('a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'scanned.pdf',
    bytes: new Uint8Array([4, 2]),
  });
  let blocked = 0;
  fsHolds.beforeRename = (from) => {
    if (from !== draft.directory || blocked >= 2) return;
    blocked += 1;
    throw heldByScanner();
  };
  const restore = asWindows();

  const discarded = await store.dispatch('a', { kind: 'discard', draftId: draft.draftId });

  restore();
  expect(blocked).toBe(2);
  expect(discarded).toEqual({ ok: true, kind: 'discard' });
  expect(existsSync(draft.directory)).toBe(false);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  "a draft whose files cannot all be deleted is first moved out of the agent's folder",
  async () => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const locked = join(draft.directory, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'kept.txt'), 'from the agent');
    chmodSync(locked, 0o500);
    const assembly = stagingOf(draft.directory);
    beforeRemovingHome.push(() => {
      for (const folder of readdirSync(assembly))
        if (existsSync(join(assembly, folder, 'locked')))
          chmodSync(join(assembly, folder, 'locked'), 0o700);
      if (existsSync(locked)) chmodSync(locked, 0o700);
    });

    const discarded = await store.dispatch('a', { kind: 'discard', draftId: draft.draftId });

    expect(discarded).toEqual({ ok: false, reason: 'storage-failed' });
    expect(existsSync(draft.directory)).toBe(false);
    expect(
      readdirSync(assembly).map((folder) =>
        readFileSync(join(assembly, folder, 'locked', 'kept.txt'), 'utf8'),
      ),
    ).toEqual(['from the agent']);
  },
);

function asWindows(): () => void {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platform === undefined) throw new Error('process.platform has no descriptor');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const restore = () => Object.defineProperty(process, 'platform', platform);
  onTestFinished(restore);
  return restore;
}

const heldByScanner = () =>
  Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });

test('on Windows, staging retries the move of a finished copy into its draft that a briefly held file blocks', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const bytes = new Uint8Array([2, 7, 1, 8]);
  let blocked = 0;
  fsHolds.beforeRename = (_from, to) => {
    if (dirname(to) !== draft.directory || !/^[0-9a-f]{64}$/.test(basename(to))) return;
    if (blocked >= 2) return;
    blocked += 1;
    throw heldByScanner();
  };
  const restore = asWindows();

  const staged = await store.dispatch('a', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'scan.png',
    bytes,
  });

  restore();
  expect(blocked).toBe(2);
  expect(staged).toMatchObject({ ok: true, kind: 'stage', reused: false });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('bytes not staged');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
});

test.each(['stage', 'stage-path'] as const)(
  'on Windows, a refused %s request keeps a file the draft already had where it was, even while that file is briefly held',
  async (kind) => {
    const store = createChatAttachments({ home });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const bytes = new Uint8Array([37, 80, 68, 70, 9, 1, 4]);
    const source = join(home, 'notes');
    writeFileSync(source, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const contentFolder = join(draft.directory, hash);
    const written = join(contentFolder, 'written');
    let restore: (() => void) | undefined;
    fsHolds.afterLstat = (path) => {
      if (restore === undefined && path === contentFolder) restore = asWindows();
    };
    let populated = 0;
    let blocked = 0;
    fsHolds.beforeRename = (from, to) => {
      if (from === contentFolder && populated === 0) {
        mkdirSync(contentFolder, { recursive: true });
        writeFileSync(written, 'saved');
        populated += 1;
        return;
      }
      if (to !== contentFolder || !basename(from).startsWith(`.${hash}-`) || blocked >= 2) return;
      blocked += 1;
      throw heldByScanner();
    };

    const staged = await store.dispatch(
      'project-a',
      kind === 'stage'
        ? { kind, draftId: draft.draftId, name: 'notes', bytes }
        : { kind, draftId: draft.draftId, path: source },
    );

    restore?.();
    expect(restore).toBeDefined();
    expect(populated).toBe(1);
    expect({
      blocked,
      staged,
      kept: existsSync(contentFolder) ? readdirSync(contentFolder) : [],
      setAside: readdirSync(draft.directory).filter((name) => name.startsWith(`.${hash}-`)),
    }).toEqual({
      blocked: 2,
      staged: { ok: false, reason: 'unsafe-path' },
      kept: ['written'],
      setAside: [],
    });
    expect(readFileSync(written, 'utf8')).toBe('saved');
  },
);

test.each(['stage', 'stage-path'] as const)(
  'on Windows, the warning for a refused %s request says when a file the draft already had could not be put back',
  async (kind) => {
    const logged: { kind: string; code?: string; cause?: string; message: string }[] = [];
    const store = createChatAttachments({
      home,
      log: { warn: (fields, message) => logged.push({ ...fields, message }) },
    });
    const draft = await store.dispatch('project-a', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const bytes = new Uint8Array([37, 80, 68, 70, 9, 1, 5]);
    const source = join(home, 'notes');
    writeFileSync(source, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const contentFolder = join(draft.directory, hash);
    let restore: (() => void) | undefined;
    fsHolds.afterLstat = (path) => {
      if (restore === undefined && path === contentFolder) restore = asWindows();
    };
    let populated = 0;
    let blocked = 0;
    fsHolds.beforeRename = (from, to) => {
      if (from === contentFolder && populated === 0) {
        mkdirSync(contentFolder, { recursive: true });
        writeFileSync(join(contentFolder, 'written'), 'saved');
        populated += 1;
        return;
      }
      if (to !== contentFolder || !basename(from).startsWith(`.${hash}-`)) return;
      blocked += 1;
      throw heldByScanner();
    };

    const staged = await store.dispatch(
      'project-a',
      kind === 'stage'
        ? { kind, draftId: draft.draftId, name: 'notes', bytes }
        : { kind, draftId: draft.draftId, path: source },
    );

    restore?.();
    fsHolds.beforeRename = undefined;
    expect(restore).toBeDefined();
    expect(populated).toBe(1);
    expect(blocked).toBeGreaterThan(0);
    const setAside = readdirSync(draft.directory).filter((name) => name.startsWith(`.${hash}-`));
    expect(
      setAside.map((name) => readFileSync(join(draft.directory, name, 'written'), 'utf8')),
    ).toEqual(['saved']);
    expect({
      staged,
      refused: logged.filter((entry) => entry.message === 'chat attachment refused'),
    }).toEqual({
      staged: { ok: false, reason: 'storage-failed' },
      refused: [
        {
          kind: 'storage-failed',
          cause: 'staged-entry-not-restored',
          code: 'EPERM',
          message: 'chat attachment refused',
        },
      ],
    });
  },
);

test('on Windows, the sweep tries a held expired draft once and removes it on a later sweep', async () => {
  let clock = Date.now();
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  let blocked = 0;
  fsHolds.beforeRename = (from) => {
    if (from !== draft.directory) return;
    blocked += 1;
    throw heldByScanner();
  };
  const restore = asWindows();
  clock += 24 * 60 * 60 * 1000 + 1;

  await store.sweep();
  const afterHeldSweep = { blocked, kept: existsSync(draft.directory) };
  fsHolds.beforeRename = undefined;
  await store.sweep();

  restore();
  expect(afterHeldSweep).toEqual({ blocked: 1, kept: true });
  expect(existsSync(draft.directory)).toBe(false);
});

test('two attaches of the same file at once both get a copy holding its bytes', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('project-a', { kind: 'create' });
  const other = await store.dispatch('project-b', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create' || !other.ok || other.kind !== 'create')
    throw new Error('drafts not created');
  const bytes = new Uint8Array([6, 6, 6, 1]);
  const source = join(home, 'twice.pdf');
  writeFileSync(source, bytes);
  const slot = join(draft.directory, createHash('sha256').update(bytes).digest('hex'));
  const bothCopying = Promise.withResolvers<void>();
  const copiesReleased = Promise.withResolvers<void>();
  let copying = 0;
  whenCopied(draft.directory, 'twice.pdf', async () => {
    copying += 1;
    if (copying === 2) bothCopying.resolve();
    await copiesReleased.promise;
  });
  const bothPlanned = Promise.withResolvers<void>();
  let slotChecks = 0;
  fsHolds.afterLstat = (path) => {
    if (path === slot) {
      slotChecks += 1;
      if (slotChecks === 2) bothPlanned.resolve();
    }
  };
  const queueHeld = holdFs('open', (target) => basename(target) === 'blocker.png');
  const attach = () =>
    store.dispatch('project-a', { kind: 'stage-path', draftId: draft.draftId, path: source });
  const attaches = [attach(), attach()];
  const started: Promise<unknown>[] = [...attaches];
  const reached: { settled: boolean }[] = [];
  try {
    reached.push(await settlesWithin(bothCopying.promise, otherWorkBoundMs));
    started.push(
      store.dispatch('project-b', {
        kind: 'stage',
        draftId: other.draftId,
        name: 'blocker.png',
        bytes: new Uint8Array([1]),
      }),
    );
    reached.push(await settlesWithin(queueHeld.engaged, otherWorkBoundMs));
    copiesReleased.resolve();
    reached.push(await settlesWithin(bothPlanned.promise, otherWorkBoundMs));
  } finally {
    copiesReleased.resolve();
    queueHeld.release();
    await Promise.allSettled(started);
  }

  expect(reached.map(({ settled }) => settled)).toEqual([true, true, true]);
  for (const result of await Promise.all(attaches)) {
    expect(result).toMatchObject({ ok: true, kind: 'stage' });
    if (!result.ok || result.kind !== 'stage') throw new Error('file not staged');
    expect(new Uint8Array(readFileSync(result.path))).toEqual(bytes);
  }
});

test('reconciling an already-associated folder does not restart its retention lifetime', async () => {
  let clock = Date.UTC(2026, 0, 1);
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('No draft');
  expect(
    await store.dispatch('project', {
      kind: 'associate',
      draftId: draft.draftId,
      threadId: 'thread',
    }),
  ).toMatchObject({ ok: true });
  clock += 29 * 24 * 60 * 60 * 1000;
  expect(
    await store.dispatch('project', {
      kind: 'associate',
      draftId: draft.draftId,
      threadId: 'thread',
    }),
  ).toMatchObject({ ok: true });
  clock += 2 * 24 * 60 * 60 * 1000;
  await store.sweep();
  expect(existsSync(draft.directory)).toBe(false);
});

test('unresolved delivery survives the draft cutoff across restart while an abandoned draft expires', async () => {
  let clock = Date.UTC(2026, 0, 1);
  const store = createChatAttachments({ home, now: () => clock });
  const draft = await store.dispatch('project', { kind: 'create' });
  const abandoned = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create' || !abandoned.ok || abandoned.kind !== 'create')
    throw new Error('No draft');
  const staged = await store.dispatch('project', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'accepted.txt',
    bytes: new Uint8Array([71]),
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('No file');
  expect(await store.dispatch('project', { kind: 'retain', draftId: draft.draftId })).toMatchObject(
    { ok: true },
  );
  clock += 25 * 60 * 60 * 1000;
  const restarted = createChatAttachments({ home, now: () => clock });
  await restarted.sweep();
  expect(readFileSync(staged.path)).toEqual(Buffer.from([71]));
  expect(existsSync(abandoned.directory)).toBe(false);
  expect(
    await restarted.dispatch('project', {
      kind: 'associate',
      draftId: draft.draftId,
      threadId: 'accepted-thread',
    }),
  ).toMatchObject({ ok: true });
  expect(
    await restarted.dispatch('project', { kind: 'delete-thread', threadId: 'accepted-thread' }),
  ).toMatchObject({ ok: true });
  expect(existsSync(staged.path)).toBe(false);
});

test('attachment-sized work does not block heartbeats after asynchronous directory setup', async () => {
  const store = createChatAttachments({ home });
  const draft = await store.dispatch('heartbeat-project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('No draft');
  const bytes = new Uint8Array(1024 * 1024).fill(83);
  let previous = performance.now();
  let longestGap = 0;
  let ticks = 0;
  let active = true;
  let handle: ReturnType<typeof setImmediate>;
  const tick = () => {
    const current = performance.now();
    longestGap = Math.max(longestGap, current - previous);
    previous = current;
    ticks += 1;
    if (active) handle = setImmediate(tick);
  };
  handle = setImmediate(tick);
  try {
    const staged = await store.dispatch('heartbeat-project', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'large.bin',
      bytes,
    });
    active = false;
    clearImmediate(handle);
    longestGap = Math.max(longestGap, performance.now() - previous);
    expect(staged).toMatchObject({ ok: true, kind: 'stage' });
    if (!staged.ok || staged.kind !== 'stage') throw new Error('No staged file');
    expect(readFileSync(staged.path)).toEqual(Buffer.from(bytes));
    expect(ticks).toBeGreaterThan(1);
    expect(longestGap).toBeLessThan(100);
  } finally {
    active = false;
    clearImmediate(handle);
  }
});

test('a chat attachment saved for a Cloud brain at its /projects/ address is still its own after the window moves to the /brains/ address', async () => {
  const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const earlier = createChatAttachments({ home });
  const draft = await earlier.dispatch(`https://cloud.example.com/projects/${brainId}`, {
    kind: 'create',
    threadId: 'thread-a',
  });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');

  const upgraded = createChatAttachments({ home });
  expect(
    await upgraded.dispatch(`https://cloud.example.com/brains/${brainId}`, {
      kind: 'create',
      threadId: 'thread-a',
    }),
  ).toEqual(draft);
  expect(
    await upgraded.dispatch(`https://cloud.example.com/brains/${brainId.replace('3f', '4f')}`, {
      kind: 'discard',
      draftId: draft.draftId,
    }),
  ).toEqual({ ok: false, reason: 'not-allowed' });
});

const shortStagingLimits = { inspectMs: 1_000, idleMs: 1_000 };
const roomyStagingLimits = { inspectMs: 2_000, idleMs: 2_000 };
const stalledSettleGuardMs = 5_000;

function stallClock() {
  let now = 0;
  const pending = new Set<{
    readonly ms: number;
    readonly due: number;
    readonly fire: () => void;
  }>();
  return {
    schedule: (fire: () => void, ms: number) => {
      const timer = { ms, due: now + ms, fire };
      pending.add(timer);
      return () => {
        pending.delete(timer);
      };
    },
    pendingMs: () => [...pending].map((timer) => timer.ms),
    armedFor: () => [...pending].map((timer) => timer.due - now),
    advance(ms: number) {
      now += ms;
      for (const timer of pending) {
        if (timer.due > now) continue;
        pending.delete(timer);
        timer.fire();
      }
    },
  };
}

function stallingStore(
  stagingLimits: Parameters<typeof createChatAttachments>[0]['stagingLimits'],
  clock?: ReturnType<typeof stallClock>,
) {
  const ended = Promise.withResolvers<void>();
  const store = createChatAttachments({
    home,
    stagingLimits,
    ...(clock === undefined ? {} : { scheduleTimer: clock.schedule }),
    log: {
      warn: (_fields, message) => {
        if (message === 'chat attachment staging ended after it was refused') ended.resolve();
      },
    },
  });
  return { store, ended: ended.promise };
}

async function tickCopyPolls(
  clock: ReturnType<typeof stallClock>,
  idleMs: number,
  forMs: number,
): Promise<void> {
  for (let elapsed = 0; elapsed < forMs && clock.pendingMs().includes(idleMs); ) {
    await vi.waitFor(
      () =>
        expect(
          clock.pendingMs().some((ms) => ms !== idleMs) || !clock.pendingMs().includes(idleMs),
        ).toBe(true),
      { timeout: stalledSettleGuardMs },
    );
    if (!clock.pendingMs().includes(idleMs)) return;
    const step = Math.min(forMs - elapsed, ...clock.armedFor());
    clock.advance(step);
    elapsed += step;
  }
}

function releaseBeforeRemovingHome(stalled: { release(): void }, ended: Promise<void>): void {
  beforeRemovingHome.push(async () => {
    stalled.release();
    if (!(await settlesWithin(ended, stalledSettleGuardMs)).settled)
      throw new Error('the refused staging attempt did not end after its source answered');
  });
}

function whenCopied(directory: string, name: string, then: () => void | Promise<void>): void {
  const staging = stagingOf(directory);
  const previous = fsHolds.onHandle;
  fsHolds.onHandle = (path, handle) => {
    previous?.(path, handle);
    if (dirname(dirname(path)) !== staging || basename(path) !== name) return;
    const stat = handle.stat.bind(handle);
    let first = true;
    handle.stat = (async (...args: Parameters<typeof stat>) => {
      if (first) {
        first = false;
        await then();
      }
      return stat(...args);
    }) as typeof handle.stat;
  };
}

function holdSourceReadAfterCopy(
  source: string,
  directory: string,
  holds: (position: number) => boolean = () => true,
) {
  const released = Promise.withResolvers<void>();
  const engaged = Promise.withResolvers<void>();
  let copied = false;
  fsHolds.onHandle = (path, handle) => {
    if (path !== source) return;
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      if (copied && holds(typeof args[3] === 'number' ? args[3] : -1)) {
        engaged.resolve();
        await released.promise;
      }
      return read(...args);
    }) as typeof handle.read;
  };
  whenCopied(directory, basename(source), () => {
    copied = true;
  });
  return { engaged: engaged.promise, release: () => released.resolve() };
}

async function shareSource(
  store: ReturnType<typeof createChatAttachments>,
  bytes: string | Uint8Array = 'bytes on a share that stops answering',
): Promise<{ draftId: string; directory: string; source: string }> {
  const draft = await store.dispatch('project-a', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const share = join(home, 'share');
  mkdirSync(share);
  const source = join(share, 'hung-drop.txt');
  writeFileSync(source, bytes);
  return { draftId: draft.draftId, directory: draft.directory, source };
}

test.each([
  {
    site: 'its first look',
    hold: (source: string) => holdFs('lstat', source),
    throughCopyPolls: false,
  },
  {
    site: 'resolving its real path',
    hold: (source: string) => holdFs('realpath', source),
    throughCopyPolls: false,
  },
  ...(process.platform === 'win32'
    ? []
    : [
        {
          site: 'the copy',
          hold: (source: string) => holdFs('copy', source),
          throughCopyPolls: true,
        },
      ]),
  {
    site: 'the check read after the copy',
    hold: (source: string, directory: string) => holdSourceReadAfterCopy(source, directory),
    throughCopyPolls: false,
  },
])(
  'a stage-path whose source stops answering during $site settles as unresponsive within its limit',
  async ({ hold, throughCopyPolls }) => {
    const clock = stallClock();
    const { store, ended } = stallingStore(shortStagingLimits, clock);
    const { draftId, directory, source } = await shareSource(store);
    const stalled = hold(source, directory);
    releaseBeforeRemovingHome(stalled, ended);

    const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
    await stalled.engaged;
    expect(clock.armedFor()).toContain(shortStagingLimits.idleMs);
    if (throughCopyPolls)
      await tickCopyPolls(clock, shortStagingLimits.idleMs, 4 * shortStagingLimits.idleMs);
    else clock.advance(shortStagingLimits.idleMs);

    expect(await settlesWithin(staging, stalledSettleGuardMs)).toEqual({
      settled: true,
      value: { ok: false, reason: 'unresponsive' },
    });
  },
);

test.each([
  ...(process.platform === 'win32'
    ? []
    : [
        {
          site: 'a stalled copy',
          hold: (source: string) => holdFs('copy', source),
          throughCopyPolls: true,
        },
      ]),
  {
    site: 'a stalled last check read',
    hold: (source: string, directory: string) =>
      holdSourceReadAfterCopy(source, directory, (position) => position >= statSync(source).size),
    throughCopyPolls: false,
  },
])(
  '$site that resumes after its limit fired stages nothing',
  async ({ hold, throughCopyPolls }) => {
    const clock = stallClock();
    const { store, ended } = stallingStore(shortStagingLimits, clock);
    const { draftId, directory, source } = await shareSource(store);
    const stalled = hold(source, directory);
    releaseBeforeRemovingHome(stalled, ended);
    const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
    await stalled.engaged;
    if (throughCopyPolls)
      await tickCopyPolls(clock, shortStagingLimits.idleMs, 4 * shortStagingLimits.idleMs);
    else clock.advance(shortStagingLimits.idleMs);
    expect(await settlesWithin(staging, stalledSettleGuardMs)).toEqual({
      settled: true,
      value: { ok: false, reason: 'unresponsive' },
    });
    expect(stagingCopies(directory)).not.toEqual([]);

    stalled.release();

    await vi.waitFor(() => expect(stagingCopies(directory)).toEqual([]), {
      timeout: stalledSettleGuardMs,
    });
    expect(readdirSync(directory).filter((entry) => !entry.startsWith('.record'))).toEqual([]);
    expect(await settlesWithin(ended, stalledSettleGuardMs)).toEqual({
      settled: true,
      value: undefined,
    });
  },
);

test('a stage-path whose source never answers settles within the default limits', async () => {
  const clock = stallClock();
  const { store, ended } = stallingStore(undefined, clock);
  const { draftId, source } = await shareSource(store);
  const stalled = holdFs('lstat', source);
  releaseBeforeRemovingHome(stalled, ended);

  const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
  await stalled.engaged;
  expect(clock.armedFor()).toEqual([5_000]);
  clock.advance(5_000);

  expect(await settlesWithin(staging, stalledSettleGuardMs)).toEqual({
    settled: true,
    value: { ok: false, reason: 'unresponsive' },
  });
});

test('a stage-path whose source never answers settles on the timers the app uses', async () => {
  const { store, ended } = stallingStore({ inspectMs: 50, idleMs: 50 });
  const { draftId, source } = await shareSource(store);
  const stalled = holdFs('lstat', source);
  releaseBeforeRemovingHome(stalled, ended);

  const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
  await stalled.engaged;

  expect(await settlesWithin(staging, stalledSettleGuardMs)).toEqual({
    settled: true,
    value: { ok: false, reason: 'unresponsive' },
  });
});

test('a stage-path whose source stops answering after its copy was checked still stages it', async () => {
  const clock = stallClock();
  const store = createChatAttachments({
    home,
    stagingLimits: roomyStagingLimits,
    scheduleTimer: clock.schedule,
  });
  const { draftId, source } = await shareSource(store);
  const released = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  beforeRemovingHome.push(async () => {
    released.resolve();
    await settlesWithin(closed.promise, stalledSettleGuardMs);
  });
  let inspected = false;
  fsHolds.onHandle = (path, handle) => {
    if (path !== source || inspected) return;
    inspected = true;
    const close = handle.close.bind(handle);
    handle.close = async () => {
      closing.resolve();
      await released.promise;
      try {
        return await close();
      } finally {
        closed.resolve();
      }
    };
  };

  const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
  await closing.promise;
  clock.advance(roomyStagingLimits.idleMs * 2);
  const outcome = await settlesWithin(staging, stalledSettleGuardMs);

  expect(outcome).toMatchObject({ settled: true, value: { ok: true, kind: 'stage' } });
  if (!outcome.settled || !outcome.value.ok || outcome.value.kind !== 'stage')
    throw new Error('not staged');
  expect(readFileSync(outcome.value.path, 'utf8')).toBe('bytes on a share that stops answering');
});

test.runIf(process.platform !== 'win32')(
  'a copy that keeps moving for longer than its idle limit still stages',
  async () => {
    const clock = stallClock();
    const store = createChatAttachments({
      home,
      stagingLimits: roomyStagingLimits,
      scheduleTimer: clock.schedule,
    });
    const { draftId, source } = await shareSource(store);
    const steps = 4;
    fsHolds.copyBytes = async (from, to) => {
      const bytes = readFileSync(from);
      writeFileSync(to, '', { flag: 'wx', mode: 0o600 });
      for (let step = 0; step < steps; step += 1) {
        const start = Math.floor((bytes.byteLength * step) / steps);
        const end = Math.floor((bytes.byteLength * (step + 1)) / steps);
        appendFileSync(to, bytes.subarray(start, end));
        await tickCopyPolls(clock, roomyStagingLimits.idleMs, (roomyStagingLimits.idleMs * 3) / 4);
      }
    };

    const outcome = await settlesWithin(
      store.dispatch('project-a', { kind: 'stage-path', draftId, path: source }),
      stalledSettleGuardMs,
    );

    expect(outcome).toMatchObject({ settled: true, value: { ok: true, kind: 'stage' } });
    if (!outcome.settled || !outcome.value.ok || outcome.value.kind !== 'stage')
      throw new Error('not staged');
    expect(readFileSync(outcome.value.path, 'utf8')).toBe('bytes on a share that stops answering');
  },
);

test('a check read from a slow share that keeps answering for longer than its idle limit still stages', async () => {
  const clock = stallClock();
  const store = createChatAttachments({
    home,
    stagingLimits: roomyStagingLimits,
    scheduleTimer: clock.schedule,
  });
  const bytes = new Uint8Array(320 * 1024).map((_, index) => index % 251);
  const { draftId, directory, source } = await shareSource(store, bytes);
  let copied = false;
  let slowReads = 0;
  fsHolds.onHandle = (path, handle) => {
    if (path !== source) return;
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      if (copied) {
        slowReads += 1;
        clock.advance((roomyStagingLimits.idleMs * 3) / 4);
      }
      return read(...args);
    }) as typeof handle.read;
  };
  whenCopied(directory, basename(source), () => {
    copied = true;
  });

  const outcome = await settlesWithin(
    store.dispatch('project-a', { kind: 'stage-path', draftId, path: source }),
    stalledSettleGuardMs,
  );

  expect(copied).toBe(true);
  expect(slowReads).toBeGreaterThan(2);
  expect(outcome).toMatchObject({ settled: true, value: { ok: true, kind: 'stage' } });
  if (!outcome.settled || !outcome.value.ok || outcome.value.kind !== 'stage')
    throw new Error('not staged');
  expect(new Uint8Array(readFileSync(outcome.value.path))).toEqual(bytes);
});

test('a staged copy whose local save outlasts the idle limit still stages', async () => {
  const clock = stallClock();
  const store = createChatAttachments({
    home,
    stagingLimits: roomyStagingLimits,
    scheduleTimer: clock.schedule,
  });
  const { draftId, directory, source } = await shareSource(store);
  fsHolds.onHandle = (path, handle) => {
    if (!path.startsWith(stagingOf(directory)) || basename(path) !== 'hung-drop.txt') return;
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      clock.advance(roomyStagingLimits.idleMs * 2);
      return sync();
    };
  };

  const outcome = await settlesWithin(
    store.dispatch('project-a', { kind: 'stage-path', draftId, path: source }),
    stalledSettleGuardMs,
  );

  expect(outcome).toMatchObject({ settled: true, value: { ok: true, kind: 'stage' } });
  if (!outcome.settled || !outcome.value.ok || outcome.value.kind !== 'stage')
    throw new Error('not staged');
  expect(readFileSync(outcome.value.path, 'utf8')).toBe('bytes on a share that stops answering');
});

function shareOnAnotherVolume(directory: string): { copiedByPath: () => boolean } {
  const staging = stagingOf(directory);
  let copiedByPath = false;
  fsHolds.beforeCopy = () => {
    copiedByPath = true;
  };
  fsHolds.lstatResult = (path, stats) => {
    if (dirname(path) !== staging || typeof stats.dev !== 'bigint') return stats;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
      dev: stats.dev + 1n,
    });
  };
  return { copiedByPath: () => copiedByPath };
}

function holdSourceReadAt(source: string, position: number) {
  const released = Promise.withResolvers<void>();
  const engaged = Promise.withResolvers<void>();
  let isReleased = false;
  let readsAfterRelease = 0;
  fsHolds.onHandle = (path, handle) => {
    if (path !== source) return;
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      if (isReleased) readsAfterRelease += 1;
      if (args[3] === position) {
        engaged.resolve();
        await released.promise;
      }
      return read(...args);
    }) as typeof handle.read;
  };
  return {
    engaged: engaged.promise,
    release: () => {
      isReleased = true;
      released.resolve();
    },
    readsAfterRelease: () => readsAfterRelease,
  };
}

test('a slow copy from another volume stages even when the platform copy would not show its progress', async () => {
  const clock = stallClock();
  const store = createChatAttachments({
    home,
    stagingLimits: roomyStagingLimits,
    scheduleTimer: clock.schedule,
  });
  const bytes = new Uint8Array(256 * 1024).map((_, index) => index % 251);
  const { draftId, directory, source } = await shareSource(store, bytes);
  const volume = shareOnAnotherVolume(directory);
  fsHolds.copyBytes = async (from, to) => {
    writeFileSync(to, new Uint8Array(statSync(from).size), { flag: 'wx', mode: 0o600 });
    clock.advance(roomyStagingLimits.idleMs * 2);
    writeFileSync(to, readFileSync(from));
  };
  let slowReads = 0;
  fsHolds.onHandle = (path, handle) => {
    if (path !== source) return;
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      slowReads += 1;
      clock.advance((roomyStagingLimits.idleMs * 3) / 4);
      return read(...args);
    }) as typeof handle.read;
  };

  const outcome = await settlesWithin(
    store.dispatch('project-a', { kind: 'stage-path', draftId, path: source }),
    stalledSettleGuardMs,
  );

  expect(slowReads).toBeGreaterThan(2);

  expect(volume.copiedByPath()).toBe(false);
  expect(outcome).toMatchObject({ settled: true, value: { ok: true, kind: 'stage' } });
  if (!outcome.settled || !outcome.value.ok || outcome.value.kind !== 'stage')
    throw new Error('not staged');
  expect(new Uint8Array(readFileSync(outcome.value.path))).toEqual(bytes);
  if (process.platform !== 'win32') expect(statSync(outcome.value.path).mode & 0o777).toBe(0o600);
});

test('on Windows, a copy on the staging volume stages even when the platform copy shows no progress for longer than the idle limit', async () => {
  const clock = stallClock();
  const store = createChatAttachments({
    home,
    stagingLimits: shortStagingLimits,
    scheduleTimer: clock.schedule,
  });
  const bytes = new Uint8Array(256 * 1024).map((_, index) => index % 251);
  const { draftId, directory, source } = await shareSource(store, bytes);
  const staging = stagingOf(directory);
  let restore: (() => void) | undefined;
  fsHolds.lstatResult = (path, stats) => {
    if (restore === undefined && dirname(path) === staging && typeof stats.dev === 'bigint')
      restore = asWindows();
    return stats;
  };
  let copiedByPath = false;
  fsHolds.copyBytes = async (from, to) => {
    copiedByPath = true;
    writeFileSync(to, new Uint8Array(statSync(from).size), { flag: 'wx', mode: 0o600 });
    clock.advance(shortStagingLimits.idleMs * 2);
    writeFileSync(to, readFileSync(from));
  };

  const outcome = await settlesWithin(
    store.dispatch('project-a', { kind: 'stage-path', draftId, path: source }),
    stalledSettleGuardMs,
  );

  restore?.();
  expect(restore).toBeDefined();
  expect(copiedByPath).toBe(true);
  expect(outcome).toMatchObject({ settled: true, value: { ok: true, kind: 'stage' } });
  if (!outcome.settled || !outcome.value.ok || outcome.value.kind !== 'stage')
    throw new Error('not staged');
  expect(new Uint8Array(readFileSync(outcome.value.path))).toEqual(bytes);
});

test('a copy from another volume whose source stops answering mid-copy settles as unresponsive and reads nothing more once it answers', async () => {
  const clock = stallClock();
  const { store, ended } = stallingStore(shortStagingLimits, clock);
  const bytes = new Uint8Array(320 * 1024).map((_, index) => index % 251);
  const { draftId, directory, source } = await shareSource(store, bytes);
  const volume = shareOnAnotherVolume(directory);
  const stalled = holdSourceReadAt(source, 128 * 1024);
  releaseBeforeRemovingHome(stalled, ended);

  const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
  await stalled.engaged;
  expect(clock.armedFor()).toEqual([shortStagingLimits.idleMs]);
  clock.advance(shortStagingLimits.idleMs);

  expect(volume.copiedByPath()).toBe(false);
  expect(await settlesWithin(staging, stalledSettleGuardMs)).toEqual({
    settled: true,
    value: { ok: false, reason: 'unresponsive' },
  });

  stalled.release();

  expect(await settlesWithin(ended, stalledSettleGuardMs)).toEqual({
    settled: true,
    value: undefined,
  });
  expect(stalled.readsAfterRelease()).toBe(0);
  expect(stagingCopies(directory)).toEqual([]);
  expect(readdirSync(directory).filter((entry) => !entry.startsWith('.record'))).toEqual([]);
});

test('a copy from another volume whose source fails mid-copy is refused as unreadable with the error it gave', async () => {
  const logged: { kind: string; code?: string; cause?: string }[] = [];
  const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
  const bytes = new Uint8Array(320 * 1024).map((_, index) => index % 251);
  const { draftId, directory, source } = await shareSource(store, bytes);
  const volume = shareOnAnotherVolume(directory);
  let failedAt: number | undefined;
  fsHolds.onHandle = (path, handle) => {
    if (path !== source) return;
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      if (args[3] === 128 * 1024) {
        failedAt = args[3];
        throw Object.assign(new Error('socket is not connected'), { code: 'ENOTCONN' });
      }
      return read(...args);
    }) as typeof handle.read;
  };

  const staged = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

  expect(volume.copiedByPath()).toBe(false);
  expect(failedAt).toBe(128 * 1024);
  expect(staged).toEqual({ ok: false, reason: 'unreadable' });
  expect(logged).toContainEqual({ kind: 'unreadable', code: 'ENOTCONN' });
  expect(stagingCopies(directory)).toEqual([]);
  expect(readdirSync(directory).filter((entry) => !entry.startsWith('.record'))).toEqual([]);
});

test('a chunked copy whose staged copy fails partway publishes nothing and a retry stages the whole file', async () => {
  const store = createChatAttachments({ home });
  const bytes = new Uint8Array(320 * 1024).map((_, index) => index % 251);
  const { draftId, directory, source } = await shareSource(store, bytes);
  const volume = shareOnAnotherVolume(directory);
  let written = 0;
  fsHolds.onHandle = (path, handle) => {
    if (!path.startsWith(stagingOf(directory))) return;
    const write = handle.write.bind(handle);
    handle.write = (async (
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) => {
      await write(buffer, offset, Math.min(length, 1024), position);
      written = (await handle.stat()).size;
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }) as typeof handle.write;
  };

  const refused = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

  expect(volume.copiedByPath()).toBe(false);
  expect(refused).toEqual({ ok: false, reason: 'storage-failed' });
  expect(written).toBe(1024);
  expect(stagingCopies(directory)).toEqual([]);
  expect(readdirSync(directory).filter((entry) => !entry.startsWith('.record'))).toEqual([]);

  fsHolds.onHandle = undefined;
  const staged = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

  expect(staged).toMatchObject({
    ok: true,
    kind: 'stage',
    sizeBytes: bytes.byteLength,
    reused: false,
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('retry did not stage');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
});

function quarantineOf(path: string): string | undefined {
  const names = execFileSync('/usr/bin/xattr', [path], { encoding: 'utf8' }).split('\n');
  return names.includes('com.apple.quarantine')
    ? execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], { encoding: 'utf8' })
    : undefined;
}

test.runIf(process.platform === 'darwin').each([
  { where: '', otherVolume: false },
  { where: ' from another volume', otherVolume: true },
])(
  'a downloaded file staged$where keeps the quarantine mark macOS gave it',
  async ({ otherVolume }) => {
    const store = createChatAttachments({ home });
    const { draftId, directory, source } = await shareSource(store, 'a file from the internet');
    let copiedByPath = false;
    const volume = otherVolume
      ? shareOnAnotherVolume(directory)
      : { copiedByPath: () => copiedByPath };
    if (!otherVolume)
      fsHolds.beforeCopy = () => {
        copiedByPath = true;
      };
    const mark = '0083;6a1b2c3d;Safari;ABCDEF01-2345-6789-ABCD-EF0123456789';
    execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', mark, source]);
    expect(quarantineOf(source)).toBe(`${mark}\n`);

    const staged = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

    expect(volume.copiedByPath()).toBe(!otherVolume);
    if (!staged.ok || staged.kind !== 'stage') throw new Error('not staged');
    expect(readFileSync(staged.path, 'utf8')).toBe('a file from the internet');
    expect(quarantineOf(staged.path)).toBe(`${mark}\n`);
  },
);

test.runIf(process.platform === 'darwin').each([
  { volume: 'cannot hold marks', errno: 45, staged: true },
  { volume: 'fails to list marks', errno: 5, staged: false },
])(
  'a file from another volume that $volume is staged only when the volume does not support marks',
  async ({ errno, staged }) => {
    const logged: { kind: string; code?: string; cause?: string }[] = [];
    const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
    const { draftId, directory, source } = await shareSource(store, 'a file on a foreign volume');
    const volume = shareOnAnotherVolume(directory);
    fsHolds.exec = (file) =>
      file === '/usr/bin/xattr'
        ? { stderr: `xattr: [Errno ${errno}] failed: '${source}'\n` }
        : undefined;

    const result = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

    expect(volume.copiedByPath()).toBe(false);
    if (staged) {
      expect(result).toMatchObject({ ok: true, kind: 'stage' });
      expect(logged).toContainEqual({
        kind: 'unreadable',
        code: 'ENOTSUP',
        cause: 'download-mark-unsupported',
      });
    } else {
      expect(result).toEqual({ ok: false, reason: 'unreadable' });
      expect(logged).toContainEqual({
        kind: 'unreadable',
        code: 'EIO',
        cause: 'download-mark-unreadable',
      });
      expect(stagingCopies(directory)).toEqual([]);
    }
  },
);

test.runIf(process.platform === 'darwin')(
  'a marked file replaced at its path while it is copied from another volume is refused rather than staged without its mark',
  async () => {
    const logged: { kind: string; cause?: string }[] = [];
    const store = createChatAttachments({ home, log: { warn: (fields) => logged.push(fields) } });
    const bytes = new Uint8Array(192 * 1024).map((_, index) => index % 251);
    const { draftId, directory, source } = await shareSource(store, bytes);
    shareOnAnotherVolume(directory);
    execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0083;6a1b2c3d;Safari;', source]);
    const replacement = join(dirname(source), 'replacement.txt');
    writeFileSync(replacement, 'an unmarked file put in its place');
    let replaced = false;
    fsHolds.onHandle = (path, handle) => {
      if (path !== source) return;
      const read = handle.read.bind(handle);
      handle.read = (async (...args: Parameters<typeof read>) => {
        const result = await read(...args);
        if (!replaced && args[3] === 64 * 1024) {
          replaced = true;
          renameSync(replacement, source);
        }
        return result;
      }) as typeof handle.read;
    };

    const result = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

    expect(replaced).toBe(true);
    expect(result).toEqual({ ok: false, reason: 'unreadable' });
    expect(logged).toContainEqual({ kind: 'unreadable', cause: 'source-path-changed' });
    expect(stagingCopies(directory)).toEqual([]);
  },
);

test.runIf(process.platform === 'win32').each([
  { where: '', otherVolume: false },
  { where: ' from another volume', otherVolume: true },
])(
  'a downloaded file staged$where on Windows keeps its Internet zone stream',
  async ({ otherVolume }) => {
    const store = createChatAttachments({ home });
    const { draftId, directory, source } = await shareSource(store, 'a file from the internet');
    let copiedByPath = false;
    const volume = otherVolume
      ? shareOnAnotherVolume(directory)
      : { copiedByPath: () => copiedByPath };
    if (!otherVolume)
      fsHolds.beforeCopy = () => {
        copiedByPath = true;
      };
    const zone = '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://example.com/file.txt\r\n';
    writeFileSync(`${source}:Zone.Identifier`, zone);
    expect(readFileSync(`${source}:Zone.Identifier`, 'utf8')).toBe(zone);

    const staged = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

    expect(volume.copiedByPath()).toBe(!otherVolume);
    if (!staged.ok || staged.kind !== 'stage') throw new Error('not staged');
    expect(readFileSync(staged.path, 'utf8')).toBe('a file from the internet');
    const stream = `${staged.path}:Zone.Identifier`;
    expect(existsSync(stream) ? readFileSync(stream, 'utf8') : undefined).toBe(zone);
  },
);

test.runIf(process.platform === 'win32')(
  'a read-only file on the staging volume is staged on Windows',
  async () => {
    const store = createChatAttachments({ home });
    const { draftId, source } = await shareSource(store, 'a read-only file');
    chmodSync(source, 0o444);
    beforeRemovingHome.push(() => chmodSync(source, 0o666));

    const staged = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

    if (!staged.ok || staged.kind !== 'stage') throw new Error('not staged');
    expect(readFileSync(staged.path, 'utf8')).toBe('a read-only file');
  },
);

test.runIf(process.platform === 'win32')(
  'a downloaded file staged on Windows whose zone stream is too large to copy is still marked as from the Internet',
  async () => {
    const store = createChatAttachments({ home });
    const { draftId, directory, source } = await shareSource(store, 'a file from the internet');
    const volume = shareOnAnotherVolume(directory);
    const zone = `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://example.com/${'a'.repeat(5000)}\r\n`;
    writeFileSync(`${source}:Zone.Identifier`, zone);
    expect(readFileSync(`${source}:Zone.Identifier`, 'utf8')).toBe(zone);

    const staged = await store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });

    expect(volume.copiedByPath()).toBe(false);
    if (!staged.ok || staged.kind !== 'stage') throw new Error('not staged');
    expect(readFileSync(staged.path, 'utf8')).toBe('a file from the internet');
    const stream = `${staged.path}:Zone.Identifier`;
    expect(existsSync(stream) ? readFileSync(stream, 'utf8') : undefined).toBe(
      '[ZoneTransfer]\r\nZoneId=3\r\n',
    );
  },
);

test('a refused attempt whose last check read answers late does not save its copy', async () => {
  const clock = stallClock();
  const { store, ended } = stallingStore(shortStagingLimits, clock);
  const { draftId, directory, source } = await shareSource(store);
  const stalled = holdSourceReadAfterCopy(
    source,
    directory,
    (position) => position >= statSync(source).size,
  );
  releaseBeforeRemovingHome(stalled, ended);
  const holdSource = fsHolds.onHandle;
  let saves = 0;
  fsHolds.onHandle = (path, handle) => {
    holdSource?.(path, handle);
    if (!path.startsWith(stagingOf(directory))) return;
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      saves += 1;
      return sync();
    };
  };

  const staging = store.dispatch('project-a', { kind: 'stage-path', draftId, path: source });
  await stalled.engaged;
  clock.advance(shortStagingLimits.idleMs);
  expect(await settlesWithin(staging, stalledSettleGuardMs)).toEqual({
    settled: true,
    value: { ok: false, reason: 'unresponsive' },
  });

  stalled.release();

  expect(await settlesWithin(ended, stalledSettleGuardMs)).toEqual({
    settled: true,
    value: undefined,
  });
  expect(saves).toBe(0);
});

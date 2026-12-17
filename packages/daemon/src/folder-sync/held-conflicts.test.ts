import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import { CustodyStore } from '../custody-store.ts';
import * as docTarget from '../doc-target.ts';
import { pageSizeRefusal } from '../document-size.ts';
import { buildReviewSnapshot } from '../review-snapshot.ts';
import type { FolderSyncApi } from './api.ts';
import { type HeldConflictHost, HeldConflicts } from './held-conflicts.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(
  ours = '# Local\n',
  theirs = '# Cloud\n',
  haltAfter?: 'witness' | 'landing',
  theirsPresent = true,
) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-held-read-')));
  const folder = join(base, 'folder');
  mkdirSync(folder);
  const path = join(folder, 'notes.md');
  writeFileSync(path, ours);
  const custody = CustodyStore.open(join(base, 'custody.db'));
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor('ws'),
    folder,
    identity: { serverUrl: 'https://cloud.test', workspaceId: 'ws', principalId: 'u1' },
    logger,
  });
  gate.finishChecking();
  gate.raise('bulk-review-required', { cause: 'test' });
  cleanups.push(() => {
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });
  const doc = new Y.Doc();
  doc.getText('source').insert(0, theirs);
  const cloud = { content: theirs, replicaUpdate: Y.encodeStateAsUpdate(doc) };
  doc.destroy();
  const item = { kind: 'document' as const, itemId: randomUUID() };
  const snapshot = vi.fn<FolderSyncApi['snapshot']>(async (_identity, subjects) => ({
    entries: subjects.map((subject, index) =>
      !theirsPresent
        ? { index, subject, kind: 'absent' as const, pathVersion: 'ofs1.path' }
        : {
            index,
            subject,
            kind: 'document',
            item,
            path: 'notes.md',
            version: 'ofs1.cloud',
            parent: { kind: 'root' },
            pathVersion: 'ofs1.path',
            content: {
              source: theirs,
              digest: `sha256:${digest(theirs)}`,
              length: Buffer.byteLength(theirs),
            },
          },
    ),
    dependencies: [],
  }));
  const identity = { bindingId: randomUUID(), incarnationId: randomUUID() };
  const session = {
    ready: async () => identity,
    api: { snapshot },
  };
  let seq = 0;
  const host: HeldConflictHost = {
    custody,
    workspaceId: 'ws',
    boundFolder: folder,
    gate,
    logger,
    conflictSides: async () => ({
      docId: 'notes',
      documentPath: 'notes',
      relPath: 'notes.md',
      revision: 'rev-1',
      ours,
      oursPresent: true,
      theirs,
      theirsPresent,
    }),
    conflictOpen: () => true,
    reviewCommandRunning: () => false,
    readCloudDoc: vi.fn(async () => (theirsPresent ? cloud : null)),
    freeCopyPath: async () => null,
    preserveDisplaced: vi.fn(async () => {}),
    retirePublication: async () => null,
    noteOwnLanding: vi.fn(),
    noteOwnRemoval: vi.fn(),
    noteOwnDirectory: vi.fn(),
    dropBinding: vi.fn(),
    nextSeq: () => ++seq,
    retireOutgoing: vi.fn(),
    resolved: vi.fn(),
    cloudMovedSince: () => false,
    remoteApplied: () => true,
    remoteWrote: () => true,
    ...(haltAfter === undefined ? {} : { haltAfter }),
  };
  const held = new HeldConflicts(host, session);
  const stage = (strategy: 'mine' | 'cloud' = 'cloud') =>
    held.stage({
      bindingId: gate.bindingId ?? '',
      generation: gate.generation,
      conflictId: 'notes',
      conflictRevision: 'rev-1',
      strategy,
    });
  const prepare = async (strategy: 'mine' | 'cloud' = 'cloud') => {
    expect(await stage(strategy)).toMatchObject({ ok: true });
    const content = await held.content();
    const review = buildReviewSnapshot({
      reviewId: randomUUID(),
      sequence: 1,
      bindingId: gate.bindingId ?? '',
      safetyGeneration: gate.generation,
      coveragePolicyRevision: '1',
      rootIdentity: 'root',
      createdAtMs: Date.now(),
      operations: content.operations,
      stagedChoices: content.choices,
      localEffects: content.effects,
    });
    const issue = gate.issueGrant({
      bindingId: gate.bindingId ?? '',
      generation: gate.generation,
      batchKey: review.reviewId,
      paths: ['notes.md'],
    });
    if (issue.kind !== 'granted') throw new Error('the review grant must be issued');
    expect(await held.prepare(review, issue.grant)).toBeNull();
    return { review, grant: issue.grant };
  };
  const replace = (kind: 'symlink' | 'directory', bytes = ours) => {
    unlinkSync(path);
    if (kind === 'directory') mkdirSync(path);
    else {
      const outside = join(base, 'outside.md');
      writeFileSync(outside, bytes);
      symlinkSync(outside, path, 'file');
    }
  };
  return {
    held,
    host,
    gate,
    custody,
    path,
    base,
    stage,
    prepare,
    replace,
    cloud,
    logger,
    snapshot,
    session,
  };
}

describe('held conflict file reads', () => {
  test('a grandfathered page shrinking above 512 KiB can still be staged and observed', async () => {
    const ours = 'x'.repeat(600 * 1024);
    const theirs = 'y'.repeat(700 * 1024);
    expect(pageSizeRefusal(Buffer.byteLength(ours), Buffer.byteLength(theirs))).toBeUndefined();
    const { held, stage } = fixture(ours, theirs);
    expect(await stage()).toMatchObject({ ok: true });
    expect((await held.content()).local.get('notes.md')).toEqual({
      kind: 'present',
      digest: digest(ours),
    });
  });

  test('a file growing past the hard ceiling after opening is refused before EOF', async () => {
    const { stage, path } = fixture('x'.repeat(600 * 1024), 'y'.repeat(700 * 1024));
    const read = docTarget.readContainedChunks;
    let readBytes = 0;
    let grew = false;
    vi.spyOn(docTarget, 'readContainedChunks').mockImplementation(async function* (handle, admit) {
      for await (const chunk of read(handle, admit)) {
        if (!grew) {
          appendFileSync(path, Buffer.alloc(4 * 1024 * 1024));
          grew = true;
        }
        readBytes += chunk.byteLength;
        yield chunk;
      }
    });
    expect(await stage()).toMatchObject({ ok: false, reason: 'local-unavailable' });
    expect(grew).toBe(true);
    expect(readBytes).toBeLessThan(statSync(path).size);
  });

  test('a file the opener cannot observe consistently is retryable busy', async () => {
    const { stage, logger } = fixture();
    const cause = new docTarget.DocReadUnstableError('notes.md', 'open');
    vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({ kind: 'undetermined', cause });
    expect(await stage()).toMatchObject({
      ok: false,
      reason: 'busy',
      message: 'the local file could not be read yet',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { err: cause, relPath: 'notes.md' },
      expect.any(String),
    );
  });

  for (const code of ['EACCES', 'EIO']) {
    test(`${code} while staging is a non-retry local refusal with a cause fragment`, async () => {
      const { stage, logger } = fixture();
      const cause = Object.assign(new Error('read refused'), { code });
      vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
        kind: 'undetermined',
        cause,
      });
      expect(await stage()).toMatchObject({
        ok: false,
        reason: 'local-unavailable',
        message: 'the local page could not be read',
      });
      expect(logger.warn).toHaveBeenCalledWith(
        { err: cause, relPath: 'notes.md' },
        expect.any(String),
      );
    });

    test(`${code} from the initial conflict read also gets a non-retry refusal`, async () => {
      const { stage, host } = fixture();
      vi.spyOn(host, 'conflictSides').mockRejectedValueOnce(
        Object.assign(new Error('read refused'), { code }),
      );
      expect(await stage()).toMatchObject({
        ok: false,
        reason: 'local-unavailable',
        message: 'the local page could not be read',
      });
    });

    test(`${code} before landing is unreadable rather than a local change`, async () => {
      const { held, host, prepare, path } = fixture();
      const { review, grant } = await prepare();
      const cause = Object.assign(new Error('read refused'), { code });
      vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
        kind: 'undetermined',
        cause,
      });
      expect(await held.applyLocal(review.reviewId, grant)).toEqual({
        kind: 'stopped',
        reason: 'local-unreadable',
        path: 'notes.md',
      });
      expect(readFileSync(path, 'utf8')).toBe('# Local\n');
      expect(host.preserveDisplaced).not.toHaveBeenCalled();
      expect(host.noteOwnLanding).not.toHaveBeenCalled();
    });

    for (const halt of ['witness', 'landing'] as const) {
      test(`${code} during ${halt} recovery preserves the phase and retries on the next pass`, async () => {
        const { held, host, prepare, path, custody } = fixture(undefined, undefined, halt);
        const { review, grant } = await prepare();
        await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow(halt);
        const before = held.stepsFor(review.reviewId);
        const cause = Object.assign(new Error('read refused'), { code });
        const open = vi.spyOn(docTarget, 'openContainedFile');
        open.mockResolvedValueOnce({ kind: 'undetermined', cause });
        expect(await held.recover()).toMatchObject({ interrupted: [] });
        expect(held.stepsFor(review.reviewId)).toEqual(before);
        expect(host.resolved).not.toHaveBeenCalled();
        expect(custody.readBase({ workspaceId: 'ws', docId: 'notes' })).toBeNull();
        if (halt === 'witness') writeFileSync(path, '# Cloud\n');
        expect(await held.recover()).toMatchObject({ interrupted: [] });
        expect(held.allDone(review.reviewId)).toBe(true);
        expect(host.resolved).toHaveBeenCalledOnce();
        expect(custody.readBase({ workspaceId: 'ws', docId: 'notes' })).not.toBeNull();
      });
    }

    test(`${code} during baseline recovery leaves completion pending and retries`, async () => {
      const { held, host, prepare, custody } = fixture();
      const { review } = await prepare('mine');
      const before = held.stepsFor(review.reviewId);
      const cause = Object.assign(new Error('read refused'), { code });
      vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
        kind: 'undetermined',
        cause,
      });
      expect(await held.recover()).toMatchObject({ interrupted: [] });
      expect(held.stepsFor(review.reviewId)).toEqual(before);
      expect(host.resolved).not.toHaveBeenCalled();
      expect(custody.readBase({ workspaceId: 'ws', docId: 'notes' })).toBeNull();
      expect(await held.recover()).toMatchObject({ interrupted: [] });
      expect(held.allDone(review.reviewId)).toBe(true);
      expect(host.resolved).toHaveBeenCalledOnce();
    });
  }

  test('an unstable initial conflict read is retryable', async () => {
    const { stage, host } = fixture();
    vi.spyOn(host, 'conflictSides').mockRejectedValueOnce(
      new docTarget.DocReadUnstableError('notes.md', 'open'),
    );
    expect(await stage()).toMatchObject({
      ok: false,
      reason: 'busy',
      message: 'the local file could not be read yet',
    });
  });

  for (const cause of [
    Object.assign(new Error('read refused'), { code: 'EIO' }),
    new docTarget.DocReadUnstableError('notes.md', 'open'),
  ]) {
    test(`review content omits an unobserved staged path after ${cause.name}`, async () => {
      const { stage, held } = fixture();
      expect(await stage()).toMatchObject({ ok: true });
      vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
        kind: 'undetermined',
        cause,
      });
      const content = await held.content();
      expect(content.choices).toHaveLength(1);
      expect(content.effects).toHaveLength(1);
      expect(content.local.has('notes.md')).toBe(false);
    });
  }

  test('an I/O failure while reading an opened handle is a non-retry staging refusal', async () => {
    const { stage, logger } = fixture();
    const cause = Object.assign(new Error('read failed'), { code: 'EIO' });
    const read = docTarget.readContainedChunks;
    vi.spyOn(docTarget, 'readContainedChunks').mockImplementationOnce(
      async function* (handle, admit) {
        vi.spyOn(handle, 'read').mockRejectedValueOnce(cause);
        yield* read(handle, admit);
      },
    );
    expect(await stage()).toMatchObject({
      ok: false,
      reason: 'local-unavailable',
      message: 'the local page could not be read',
    });
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  for (const code of ['EMFILE', 'ESTALE']) {
    for (const at of ['initial', 'open', 'read'] as const) {
      test(`${code} at ${at} is consistently retryable`, async () => {
        const { stage, host } = fixture();
        const cause = Object.assign(new Error('temporarily unavailable'), { code });
        if (at === 'initial') vi.spyOn(host, 'conflictSides').mockRejectedValueOnce(cause);
        else if (at === 'open')
          vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
            kind: 'undetermined',
            cause,
          });
        else {
          const read = docTarget.readContainedChunks;
          vi.spyOn(docTarget, 'readContainedChunks').mockImplementationOnce(
            async function* (handle, admit) {
              vi.spyOn(handle, 'read').mockRejectedValueOnce(cause);
              yield* read(handle, admit);
            },
          );
        }
        expect(await stage()).toMatchObject({
          ok: false,
          reason: 'busy',
          message: 'the local file could not be read yet',
        });
      });
    }
  }

  test('a local edit after landing is not committed as the approved baseline during recovery', async () => {
    const { held, prepare, path, custody } = fixture(undefined, undefined, 'landing');
    const { review, grant } = await prepare();
    await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow('landing');
    writeFileSync(path, '# Newer local edit\n');
    expect(await held.recover()).toEqual({ interrupted: [review.reviewId], deferred: [] });
    expect(custody.readBase({ workspaceId: 'ws', docId: 'notes' })).toBeNull();
    expect(readFileSync(path, 'utf8')).toBe('# Newer local edit\n');
  });

  test('an unlanded busy choice needs a fresh review after the next recovery check', async () => {
    const { held, prepare, path } = fixture();
    const { review, grant } = await prepare();
    const cause = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({ kind: 'undetermined', cause });
    expect(await held.applyLocal(review.reviewId, grant)).toEqual({
      kind: 'stopped',
      reason: 'local-busy',
      path: 'notes.md',
    });
    expect(held.stepsFor(review.reviewId).map((step) => step.phase)).toEqual([
      'witnessed',
      'pending',
    ]);
    expect(readFileSync(path, 'utf8')).toBe('# Local\n');
    expect(await held.recover()).toEqual({ interrupted: [review.reviewId], deferred: [] });
    expect(held.allDone(review.reviewId)).toBe(false);
    expect(held.stepsFor(review.reviewId).map((step) => step.phase)).toEqual([
      'interrupted',
      'interrupted',
    ]);
    expect(readFileSync(path, 'utf8')).toBe('# Local\n');
  });

  test('a recreated file after a landed delete is not purged from custody during recovery', async () => {
    const { held, prepare, path, host } = fixture(undefined, '', 'landing', false);
    const { review, grant } = await prepare();
    const purge = vi.spyOn(host.custody, 'purgeDoc');
    await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow('landing');
    writeFileSync(path, '# Recreated locally\n');
    expect(await held.recover()).toEqual({ interrupted: [review.reviewId], deferred: [] });
    expect(purge).not.toHaveBeenCalled();
    expect(host.dropBinding).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('# Recreated locally\n');
  });

  test('a cloud recovery failure is deferred without blaming local file access', async () => {
    const { held, prepare, host } = fixture(undefined, undefined, 'landing');
    const { review, grant } = await prepare();
    await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow('landing');
    vi.mocked(host.readCloudDoc).mockRejectedValueOnce(new Error('Cloud sign-in failed'));
    expect(await held.recover()).toEqual({
      interrupted: [],
      deferred: [
        {
          cause: 'recovery-pending',
          reviewId: review.reviewId,
          conflictId: 'notes',
          path: 'notes.md',
        },
      ],
    });
    expect(held.stepsFor(review.reviewId).map((step) => step.phase)).toEqual(['landed', 'pending']);
    expect(await held.recover()).toEqual({ interrupted: [], deferred: [] });
    expect(held.allDone(review.reviewId)).toBe(true);
  });

  for (const code of ['ERR_SQLITE_ERROR', 'ERR_INVALID_ARG_TYPE']) {
    for (const at of ['initial', 'open', 'read'] as const) {
      test(`${code} at ${at} propagates as a storage or programming fault`, async () => {
        const { stage, host, logger } = fixture();
        const cause = Object.assign(new Error('not a filesystem read failure'), { code });
        if (at === 'initial') vi.spyOn(host, 'conflictSides').mockRejectedValueOnce(cause);
        else if (at === 'open')
          vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
            kind: 'undetermined',
            cause,
          });
        else {
          const read = docTarget.readContainedChunks;
          vi.spyOn(docTarget, 'readContainedChunks').mockImplementationOnce(
            async function* (handle, admit) {
              vi.spyOn(handle, 'read').mockRejectedValueOnce(cause);
              yield* read(handle, admit);
            },
          );
        }
        await expect(stage()).rejects.toBe(cause);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    }
  }

  for (const code of ['EDEADLK', 'ENXIO', 'ENOTCONN', 'ECONNRESET']) {
    for (const at of ['open', 'read'] as const) {
      test(`${code} from contained ${at} leaves the staged path unobserved without aborting review`, async () => {
        const { stage, held } = fixture();
        expect(await stage()).toMatchObject({ ok: true });
        const cause = Object.assign(new Error('file is not available locally'), { code });
        if (at === 'open')
          vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
            kind: 'undetermined',
            cause,
          });
        else {
          const read = docTarget.readContainedChunks;
          vi.spyOn(docTarget, 'readContainedChunks').mockImplementationOnce(
            async function* (handle, admit) {
              vi.spyOn(handle, 'read').mockRejectedValueOnce(cause);
              yield* read(handle, admit);
            },
          );
        }
        const content = await held.content();
        expect(content.choices).toHaveLength(1);
        expect(content.local.has('notes.md')).toBe(false);
      });
    }
  }

  test('a transient contained read during recovery keeps a generic wait rather than blaming access', async () => {
    const { held, prepare } = fixture(undefined, undefined, 'landing');
    const { review, grant } = await prepare();
    await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow('landing');
    vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
      kind: 'undetermined',
      cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
    });
    expect(await held.recover()).toEqual({
      interrupted: [],
      deferred: [
        {
          cause: 'recovery-pending',
          reviewId: review.reviewId,
          conflictId: 'notes',
          path: 'notes.md',
        },
      ],
    });
    expect(await held.recover()).toEqual({ interrupted: [], deferred: [] });
    expect(held.allDone(review.reviewId)).toBe(true);
  });

  for (const kind of ['symlink', 'directory'] as const) {
    test(`a ${kind} replacing a reviewed file before landing is not captured or overwritten`, async () => {
      const { held, host, prepare, replace, cloud, base } = fixture();
      const { review, grant } = await prepare();
      vi.mocked(host.readCloudDoc).mockImplementation(async () => {
        replace(kind);
        return cloud;
      });
      expect(await held.applyLocal(review.reviewId, grant)).toEqual({
        kind: 'stopped',
        reason: 'local-changed',
        path: 'notes.md',
      });
      expect(host.preserveDisplaced).not.toHaveBeenCalled();
      expect(host.noteOwnLanding).not.toHaveBeenCalled();
      expect(host.resolved).not.toHaveBeenCalled();
      if (kind === 'symlink')
        expect(readFileSync(join(base, 'outside.md'), 'utf8')).toBe('# Local\n');
    });

    test(`recovery does not mistake a ${kind} with cloud bytes for a completed landing`, async () => {
      const { held, host, prepare, replace, cloud, custody } = fixture(
        undefined,
        undefined,
        'witness',
      );
      const { review, grant } = await prepare();
      await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow('witness');
      replace(kind, cloud.content);
      expect(await held.recover()).toEqual({ interrupted: [review.reviewId], deferred: [] });
      expect(host.resolved).not.toHaveBeenCalled();
      expect(host.noteOwnLanding).not.toHaveBeenCalled();
      expect(custody.readBase({ workspaceId: 'ws', docId: 'notes' })).toBeNull();
    });

    test(`a keep-mine baseline is not taken from a ${kind} after the remote update`, async () => {
      const { held, host, prepare, replace, custody } = fixture();
      const { review, grant } = await prepare('mine');
      replace(kind);
      expect(await held.applyLocal(review.reviewId, grant)).toEqual({
        kind: 'stopped',
        reason: 'baseline-unknown',
        path: 'notes.md',
      });
      expect(host.resolved).not.toHaveBeenCalled();
      expect(custody.readBase({ workspaceId: 'ws', docId: 'notes' })).toBeNull();
    });
  }
});

describe('held conflict preparation', () => {
  test.for(['unchanged', 'deleted', 'given a newer version'] as const)(
    'a staged Cloud version that is %s decides whether the held save is retired',
    async (cloudChange) => {
      const { held, host, gate, custody, stage, snapshot } = fixture();
      expect(await stage('cloud')).toMatchObject({ ok: true });
      const key = { workspaceId: 'ws', docId: 'notes' };
      custody.writePublication(key, {
        version: 2,
        id: randomUUID(),
        seq: 2,
        relPath: 'notes.md',
        accountedBytes: new TextEncoder().encode('# Saved\n'),
        incomingBytes: new TextEncoder().encode('# Cloud\n'),
        displacedBytes: null,
        localBytes: new TextEncoder().encode('# Saved\n'),
        stagedIdentity: 'staged-identity',
        publicationSucceeded: true,
        acknowledgedDestination: null,
        displacedIdentity: null,
        sourceRemoval: null,
        phase: 'held',
        holdReason: 'recovery-required',
      });
      const content = await held.content();
      const review = buildReviewSnapshot({
        reviewId: randomUUID(),
        sequence: 1,
        bindingId: gate.bindingId ?? '',
        safetyGeneration: gate.generation,
        coveragePolicyRevision: '1',
        rootIdentity: 'root',
        createdAtMs: Date.now(),
        operations: content.operations,
        stagedChoices: content.choices,
        localEffects: content.effects,
      });
      const issue = gate.issueGrant({
        bindingId: gate.bindingId ?? '',
        generation: gate.generation,
        batchKey: review.reviewId,
        paths: ['notes.md'],
      });
      if (issue.kind !== 'granted') throw new Error('the review grant must be issued');
      const staged = snapshot.getMockImplementation();
      if (staged === undefined) throw new Error('the cloud snapshot must be scripted');
      if (cloudChange !== 'unchanged')
        snapshot.mockImplementation(async (identity, subjects) => {
          const seen = await staged(identity, subjects);
          return {
            ...seen,
            entries: seen.entries.map((entry) =>
              entry.kind !== 'document'
                ? entry
                : cloudChange === 'given a newer version'
                  ? { ...entry, version: 'ofs1.later' }
                  : { index: entry.index, subject: entry.subject, kind: 'missing' as const },
            ),
          };
        });
      const retire = vi.spyOn(host, 'retirePublication');
      const prepared = await held.prepare(review, issue.grant);
      if (cloudChange === 'unchanged') {
        expect(prepared).toBeNull();
        expect(retire).toHaveBeenCalledTimes(1);
      } else {
        expect(prepared).toEqual({ code: 'cloud-version-changed', subject: 'notes.md' });
        expect(retire).not.toHaveBeenCalled();
        expect(held.stepsFor(review.reviewId)).toEqual([]);
      }
    },
  );

  test('a Cloud deletion the snapshot cannot observe keeps the held save as unobserved', async () => {
    const { held, host, gate, custody, stage, snapshot } = fixture(
      '# Local\n',
      '',
      undefined,
      false,
    );
    expect(await stage('cloud')).toMatchObject({ ok: true });
    custody.writePublication(
      { workspaceId: 'ws', docId: 'notes' },
      {
        version: 2,
        id: randomUUID(),
        seq: 2,
        relPath: 'notes.md',
        accountedBytes: new TextEncoder().encode('# Saved\n'),
        incomingBytes: new TextEncoder().encode(''),
        displacedBytes: null,
        localBytes: new TextEncoder().encode('# Saved\n'),
        stagedIdentity: 'staged-identity',
        publicationSucceeded: true,
        acknowledgedDestination: null,
        displacedIdentity: null,
        sourceRemoval: null,
        phase: 'held',
        holdReason: 'recovery-required',
      },
    );
    const content = await held.content();
    expect(content.choices).toEqual([
      expect.objectContaining({
        path: 'notes.md',
        cloud: expect.objectContaining({ kind: 'absent' }),
      }),
    ]);
    const review = buildReviewSnapshot({
      reviewId: randomUUID(),
      sequence: 1,
      bindingId: gate.bindingId ?? '',
      safetyGeneration: gate.generation,
      coveragePolicyRevision: '1',
      rootIdentity: 'root',
      createdAtMs: Date.now(),
      operations: content.operations,
      stagedChoices: content.choices,
      localEffects: content.effects,
    });
    const issue = gate.issueGrant({
      bindingId: gate.bindingId ?? '',
      generation: gate.generation,
      batchKey: review.reviewId,
      paths: ['notes.md'],
    });
    if (issue.kind !== 'granted') throw new Error('the review grant must be issued');
    snapshot.mockImplementation(async (_identity, subjects) => ({
      entries: subjects.map((subject, index) => ({
        index,
        subject,
        kind: 'unavailable' as const,
        reason: 'busy',
      })),
      dependencies: [],
    }));
    const retire = vi.spyOn(host, 'retirePublication');
    const prepared = await held.prepare(review, issue.grant);
    expect(snapshot).toHaveBeenLastCalledWith(expect.anything(), [
      { kind: 'path', path: 'notes.md' },
    ]);
    expect(prepared).toEqual({ code: 'cloud-unobserved', subject: 'notes.md' });
    expect(retire).not.toHaveBeenCalled();
    expect(held.stepsFor(review.reviewId)).toEqual([]);
  });
});

describe('held conflict recovery after a restart', () => {
  test('a choice replaced between recovery passes stays staged and keeps the conflict open', async () => {
    const { held, host, gate, prepare, session } = fixture(undefined, undefined, 'landing');
    const { review, grant } = await prepare('cloud');
    await expect(held.applyLocal(review.reviewId, grant)).rejects.toThrow('landing');
    const restarted = new HeldConflicts(host, session);
    vi.spyOn(docTarget, 'openContainedFile').mockResolvedValueOnce({
      kind: 'undetermined',
      cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
    });
    expect(await restarted.recover()).toEqual({
      interrupted: [],
      deferred: [
        {
          cause: 'recovery-pending',
          reviewId: review.reviewId,
          conflictId: 'notes',
          path: 'notes.md',
        },
      ],
    });
    vi.spyOn(host, 'conflictSides').mockResolvedValue({
      docId: 'notes',
      documentPath: 'notes',
      relPath: 'notes.md',
      revision: 'rev-2',
      ours: '# Cloud\n',
      oursPresent: true,
      theirs: '# Cloud\n',
      theirsPresent: true,
    });
    expect(
      await restarted.stage({
        bindingId: gate.bindingId ?? '',
        generation: gate.generation,
        conflictId: 'notes',
        conflictRevision: 'rev-2',
        strategy: 'content',
        manualContent: '# Merged\n',
      }),
    ).toMatchObject({ ok: true, staged: { strategy: 'content' } });
    await restarted.recover();
    expect(restarted.stagedChoice('notes', 'rev-2')).toMatchObject({ strategy: 'content' });
    expect(host.resolved).not.toHaveBeenCalled();
  });
});

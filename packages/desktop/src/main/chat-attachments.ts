import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { windowsSegmentHazard } from '@inkeep/openknowledge-core/asset-naming';
import { cloudBrainStorageKey } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  ChatAttachmentRefusal,
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { isProtectedUploadSource } from '@inkeep/openknowledge-core/secret-paths';
import { uploadsRoot } from '@inkeep/openknowledge-core/server';
import {
  readStoredBrainKeys,
  writeStoredBrainKeys,
} from '@inkeep/openknowledge-core/stored-brain-keys';
import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { z } from 'zod';
import {
  AttachmentRefusal,
  type AttachmentSources,
  fileDigest,
  lstatIfPresent,
  openWithoutWaiting,
  readAtMost,
  type SourceNotes,
} from './chat-attachment-source.ts';
import { errnoCode } from './errno-code.ts';
import { isPlainAbsolutePath } from './plain-absolute-path.ts';

// oxlint-disable-next-line ok/no-raw-uuid-validator -- chat attachment draft and delivery IDs are desktop-local tokens, never Cloud resources
const id = z.uuid();
const threadId = z.string().min(1).max(256);
const Request = z.union([
  z.object({
    kind: z.literal('create'),
    threadId: threadId.optional(),
    draftId: z.undefined().optional(),
  }),
  z.object({ kind: z.literal('create'), threadId, draftId: id }),
  z.object({
    kind: z.literal('stage'),
    draftId: id,
    name: z.string().max(1024),
    bytes: z.instanceof(Uint8Array),
  }),
  z.object({
    kind: z.literal('stage-path'),
    draftId: id,
    path: z.string().refine((path) => isPlainAbsolutePath(path)),
  }),
  z.object({ kind: z.literal('associate'), draftId: id, threadId }),
  z.object({ kind: z.literal('retain'), draftId: id, deliveryId: id.optional() }),
  z.object({ kind: z.literal('release'), draftId: id, deliveryId: id }),
  z.object({ kind: z.literal('discard'), draftId: id }),
  z.object({ kind: z.literal('delete-thread'), threadId }),
  z.object({ kind: z.literal('touch'), threadId }),
]) satisfies z.ZodType<ChatAttachmentRequest>;
const RecordSchema = z.object({
  version: z.literal(1),
  project: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.number(),
  touchedAt: z.number(),
  threadId: threadId.optional(),
  deliveryPending: z.literal(true).optional(),
  deliveryIds: z.array(id).optional(),
});
type FolderRecord = z.infer<typeof RecordSchema>;
const RECORD_BRAIN_KEYS = { project: 'brain' } as const;
type SweptRecord =
  | { readonly kind: 'recorded'; readonly record: FolderRecord }
  | { readonly kind: 'damaged' }
  | { readonly kind: 'unrecorded' };
type ParsedRequest = z.infer<typeof Request>;
type StagedTarget =
  | { readonly target: string; readonly reused: false }
  | {
      readonly target: string;
      readonly reused: true;
      readonly identity: { readonly dev: number; readonly ino: number };
    };
const DAY = 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_STAGED_NAME_BYTES = 200;
const MAX_KEPT_EXTENSION_BYTES = 32;
const UNSAFE_NAME_CHARACTERS = process.platform === 'win32' ? /[<>:"/\\|?*]/g : /[/\\]/g;
const RETRIABLE_MOVE_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_MOVE_ATTEMPTS = 8;
const NUMBERED_SLOTS = 4;
const SLOT_ENTRIES_EXAMINED = 8;
const SWEEP_ENTRIES_EXAMINED = 64;
const MOVE_RETRY_DELAY_MS = 25;
const COPY_POLLS_PER_IDLE_LIMIT = 4;
const MIN_COPY_POLL_MS = 25;
const MAX_COPY_POLL_MS = 250;
const isRecordLeftover = (name: string): boolean => {
  const match = /^\.record-(.+)$/.exec(name);
  return match !== null && id.safeParse(match[1]).success;
};
const digest = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

class DamagedRecordRefusal extends AttachmentRefusal {
  constructor() {
    super('storage-failed', { cause: 'record-damaged' });
  }
}

const PLANTED_ENTRY_CAUSES: ReadonlyMap<string, string> = new Map([
  ['ENOTDIR', 'staged-entry-not-a-folder'],
  ['ENOTEMPTY', 'staged-entry-occupied'],
  ['EEXIST', 'staged-entry-occupied'],
]);

async function privateDirectory(path: string, ownerOnly = true): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(path)) !== path)
    throw new AttachmentRefusal('unsafe-path', { cause: 'folder-not-canonical' });
  if (ownerOnly && process.platform !== 'win32') {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    );
    try {
      await handle.chmod(0o700);
    } finally {
      await handle.close();
    }
  }
}

async function readPrivateFile<T>(
  path: string,
  read: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
    throw new AttachmentRefusal('unsafe-path', { cause: 'private-file-not-single-link-file' });
  const { handle, stat } = await openWithoutWaiting(path);
  try {
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev)
      throw new AttachmentRefusal('unsafe-path', { cause: 'private-file-replaced' });
    return await read(handle);
  } finally {
    await handle.close();
  }
}

async function attachmentDigest(bytes: Uint8Array): Promise<string> {
  return Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
}

type StagingLimits = { readonly inspectMs: number; readonly idleMs: number };

const DEFAULT_STAGING_LIMITS: StagingLimits = { inspectMs: 5_000, idleMs: 5_000 };

type StallPhase = 'inspect' | 'copy' | 'verify';

const STALL_CAUSES = {
  inspect: 'source-stalled-inspect',
  copy: 'source-stalled-copy',
  verify: 'source-stalled-verify',
} as const satisfies Record<StallPhase, string>;

export type TimerSchedule = (fire: () => void, ms: number) => () => void;

const scheduleOnTimers: TimerSchedule = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

function stallWatch(limits: StagingLimits, schedule: TimerSchedule) {
  const abandoned = new AbortController();
  const stalled = Promise.withResolvers<StallPhase>();
  let phase: StallPhase = 'inspect';
  let cancel: (() => void) | undefined;
  let done = false;
  const arm = (ms: number): void => {
    cancel?.();
    if (done) return;
    cancel = schedule(() => {
      done = true;
      abandoned.abort(new AttachmentRefusal('unresponsive', { cause: 'abandoned' }));
      stalled.resolve(phase);
    }, ms);
  };
  return {
    signal: abandoned.signal,
    stalled: stalled.promise,
    inspect(): void {
      phase = 'inspect';
      arm(limits.inspectMs);
    },
    transfer(next: Exclude<StallPhase, 'inspect'>): void {
      abandoned.signal.throwIfAborted();
      phase = next;
      arm(limits.idleMs);
    },
    moved(): void {
      if (phase !== 'inspect') arm(limits.idleMs);
    },
    unbound(): void {
      cancel?.();
    },
    settle(): void {
      done = true;
      cancel?.();
    },
    wait: (ms: number) =>
      new Promise<void>((resume) => {
        schedule(resume, ms);
      }),
  };
}

type StallWatch = ReturnType<typeof stallWatch>;

function stagedName(name: string): string {
  let safe = stripNameForDownload(name).replace(UNSAFE_NAME_CHARACTERS, '_');
  if (process.platform === 'win32') safe = safe.replace(/[. ]+$/, '');
  if (process.platform === 'win32' && windowsSegmentHazard(safe) === 'device-name')
    safe = `_${safe}`;
  if (Buffer.byteLength(safe) > MAX_STAGED_NAME_BYTES) {
    const extension = extname(safe);
    const kept = Buffer.byteLength(extension) <= MAX_KEPT_EXTENSION_BYTES ? extension : '';
    const stem = Array.from(safe.slice(0, safe.length - kept.length));
    while (stem.length > 0 && Buffer.byteLength(stem.join('') + kept) > MAX_STAGED_NAME_BYTES)
      stem.pop();
    safe = stem.join('') + kept;
  }
  return safe === '' || safe === '.' || safe === '..' ? 'attachment' : safe;
}

type StagedSlot =
  | { readonly kind: 'free' }
  | { readonly kind: 'taken' }
  | {
      readonly kind: 'intact';
      readonly target: string;
      readonly identity: { readonly dev: number; readonly ino: number };
    };

async function verifiedCopy(
  path: string,
  hash: string,
  size: number,
): Promise<{ readonly dev: number; readonly ino: number } | undefined> {
  const stat = await lstatIfPresent(path);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== size) return undefined;
  try {
    const verified = await readPrivateFile(path, async (handle) => ({
      ...(await fileDigest(handle, size)),
      stat: await handle.stat(),
    }));
    return verified.size === size && verified.hash === hash
      ? { dev: verified.stat.dev, ino: verified.stat.ino }
      : undefined;
  } catch (error) {
    if (error instanceof AttachmentRefusal || errnoCode(error) !== undefined) return undefined;
    throw error;
  }
}

async function stagedSlot(
  folder: string,
  hash: string,
  size: number,
  ownName: string,
): Promise<StagedSlot> {
  const stat = await lstatIfPresent(folder);
  if (stat === undefined) return { kind: 'free' };
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new AttachmentRefusal('unsafe-path', { cause: 'staged-entry-not-a-folder' });
  try {
    return await inspectedSlot(folder, hash, size, ownName);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    return { kind: 'taken' };
  }
}

async function inspectedSlot(
  folder: string,
  hash: string,
  size: number,
  ownName: string,
): Promise<StagedSlot> {
  const own = join(folder, ownName);
  if ((await lstatIfPresent(own))?.isSymbolicLink())
    throw new AttachmentRefusal('unsafe-path', { cause: 'staged-entry-link' });
  const ownCopy = await verifiedCopy(own, hash, size);
  if (ownCopy !== undefined) return { kind: 'intact', target: own, identity: ownCopy };
  const entries = await opendir(folder);
  try {
    for (let seen = 0; seen < SLOT_ENTRIES_EXAMINED; seen += 1) {
      const entry = await entries.read();
      if (entry === null) return seen === 0 ? { kind: 'free' } : { kind: 'taken' };
      if (entry.name === ownName) continue;
      const path = join(folder, entry.name);
      const entryStat = await lstatIfPresent(path);
      if (!entryStat?.isFile() || entryStat.nlink !== 1 || entryStat.size !== size) continue;
      const copy = await verifiedCopy(path, hash, size);
      return copy === undefined
        ? { kind: 'taken' }
        : { kind: 'intact', target: path, identity: copy };
    }
    return { kind: 'taken' };
  } finally {
    await entries.close();
  }
}

function uniqueTarget(directory: string, hash: string, name: string): StagedTarget {
  return { target: join(directory, `${hash}-${randomUUID()}`, stagedName(name)), reused: false };
}

async function stagedTarget(
  directory: string,
  hash: string,
  name: string,
  size: number,
): Promise<StagedTarget> {
  const ownName = stagedName(name);
  for (let copy = 0; copy <= NUMBERED_SLOTS; copy += 1) {
    const folder = join(directory, copy === 0 ? hash : `${hash}-${copy}`);
    const slot = await stagedSlot(folder, hash, size, ownName);
    if (slot.kind === 'free') return { target: join(folder, ownName), reused: false };
    if (slot.kind === 'intact')
      return { target: slot.target, reused: true, identity: slot.identity };
  }
  return uniqueTarget(directory, hash, name);
}

async function firstEntries(
  path: string,
  limit: number,
): Promise<{ readonly names: readonly string[]; readonly complete: boolean }> {
  const entries = await opendir(path);
  try {
    const names: string[] = [];
    while (names.length < limit) {
      const entry = await entries.read();
      if (entry === null) return { names, complete: true };
      names.push(entry.name);
    }
    return { names, complete: (await entries.read()) === null };
  } finally {
    await entries.close();
  }
}

async function folderIsFree(folder: string): Promise<boolean> {
  const stat = await lstatIfPresent(folder);
  if (stat === undefined) return true;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  const entries = await opendir(folder);
  try {
    return (await entries.read()) === null;
  } finally {
    await entries.close();
  }
}

async function stagedTargetHolds(planned: StagedTarget): Promise<boolean> {
  if (!planned.reused) return folderIsFree(dirname(planned.target));
  const stat = await lstatIfPresent(planned.target);
  return (
    stat?.isFile() === true &&
    stat.nlink === 1 &&
    stat.dev === planned.identity.dev &&
    stat.ino === planned.identity.ino
  );
}

const interactiveMoveAttempts = (): number =>
  process.platform === 'win32' ? WINDOWS_MOVE_ATTEMPTS : 1;

async function moveFolder(from: string, to: string, attempts: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = errnoCode(error);
      if (attempt >= attempts || code === undefined || !RETRIABLE_MOVE_CODES.has(code)) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, MOVE_RETRY_DELAY_MS * attempt));
    }
  }
}

function plantedEntryRefusal(error: unknown): unknown {
  const cause = PLANTED_ENTRY_CAUSES.get(errnoCode(error) ?? '');
  return cause === undefined ? error : new AttachmentRefusal('unsafe-path', { cause });
}

const occupantRefusal = (stat: Stats): AttachmentRefusal =>
  new AttachmentRefusal('unsafe-path', {
    cause:
      stat.isDirectory() && !stat.isSymbolicLink()
        ? 'staged-entry-occupied'
        : 'staged-entry-not-a-folder',
  });

async function removeSetAsideFolder(setAside: string): Promise<void> {
  const stat = await lstat(setAside);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw occupantRefusal(stat);
  try {
    await rmdir(setAside);
  } catch (error) {
    throw plantedEntryRefusal(error);
  }
}

const notRestoredRefusal = (error: unknown): AttachmentRefusal =>
  new AttachmentRefusal('storage-failed', {
    cause: 'staged-entry-not-restored',
    code: errnoCode(error) ?? 'unknown',
  });

async function freeContentFolder(folder: string): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      await rmdir(folder);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw plantedEntryRefusal(error);
    }
    return;
  }
  const setAside = join(dirname(folder), `.${basename(folder)}-${randomUUID()}`);
  try {
    await moveFolder(folder, setAside, interactiveMoveAttempts());
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return;
    throw error;
  }
  try {
    await removeSetAsideFolder(setAside);
  } catch (failure) {
    try {
      await moveFolder(setAside, folder, interactiveMoveAttempts());
    } catch (error) {
      throw notRestoredRefusal(error);
    }
    throw failure;
  }
}

async function moveInRefusal(error: unknown, folder: string): Promise<unknown> {
  const planted = plantedEntryRefusal(error);
  if (planted !== error || process.platform !== 'win32' || errnoCode(error) !== 'EPERM')
    return planted;
  const occupant = await lstatIfPresent(folder).catch(() => undefined);
  return occupant === undefined ? error : occupantRefusal(occupant);
}

async function publishAssembled(assembled: string, folder: string): Promise<void> {
  await freeContentFolder(folder);
  try {
    await moveFolder(assembled, folder, interactiveMoveAttempts());
  } catch (error) {
    throw await moveInRefusal(error, folder);
  }
}

type AttachmentLog = {
  warn(
    fields: { kind: ChatAttachmentRefusal; code?: string; cause?: string; errorClass?: string },
    message: string,
  ): void;
};

type Uploads = {
  readonly root: string;
  readonly staging: string;
  readonly now: () => number;
  readonly log: AttachmentLog | undefined;
};

function logRefusal(
  log: AttachmentLog | undefined,
  error: unknown,
  message = 'chat attachment refused',
): ChatAttachmentResult {
  const reason = error instanceof AttachmentRefusal ? error.reason : 'storage-failed';
  const code = errnoCode(error);
  const detail =
    error instanceof AttachmentRefusal
      ? error.detail
      : code !== undefined
        ? { code }
        : {
            code: 'unknown',
            errorClass: error instanceof Error ? error.constructor.name : typeof error,
          };
  log?.warn({ kind: reason, ...detail }, message);
  return { ok: false, reason };
}

function sourceNotesFor(log: AttachmentLog | undefined): SourceNotes {
  return {
    unmarked: (code) =>
      log?.warn(
        { kind: 'unreadable', code, cause: 'download-mark-unsupported' },
        'chat attachment copied without its download mark',
      ),
    closeFailed: (error) =>
      log?.warn(
        { kind: 'unreadable', code: errnoCode(error) ?? 'unknown' },
        'chat attachment source was not closed',
      ),
  };
}

async function prepareUploads(uploads: Uploads): Promise<void> {
  await privateDirectory(dirname(uploads.root), false);
  await privateDirectory(uploads.root);
  await privateDirectory(uploads.staging);
}

async function draftDirectory(uploads: Uploads, draftId: string): Promise<string> {
  const path = join(uploads.root, draftId);
  const stat = await lstatIfPresent(path);
  if (!stat) throw new AttachmentRefusal('cancelled', { cause: 'draft-missing' });
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(path)) !== path)
    throw new AttachmentRefusal('unsafe-path', { cause: 'draft-not-canonical' });
  await privateDirectory(path);
  return path;
}

async function draftIds(uploads: Uploads): Promise<string[]> {
  return (await readdir(uploads.root)).filter((entry) => id.safeParse(entry).success);
}

async function readRecord(path: string): Promise<FolderRecord> {
  const bytes = await readPrivateFile(join(path, '.record.json'), (handle) =>
    readAtMost(handle, MAX_RECORD_BYTES),
  );
  if (bytes === undefined) throw new DamagedRecordRefusal();
  const text = bytes.toString('utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new DamagedRecordRefusal();
  }
  const parsed = RecordSchema.safeParse(readStoredBrainKeys(json, RECORD_BRAIN_KEYS));
  if (!parsed.success) throw new DamagedRecordRefusal();
  return parsed.data;
}

async function removeOwnFile(uploads: Uploads, path: string): Promise<void> {
  await unlink(path).catch((error: unknown) => {
    const code = errnoCode(error);
    if (code !== 'ENOENT')
      uploads.log?.warn(
        { kind: 'storage-failed', code: code ?? 'unknown' },
        'chat attachment record leftover was not removed',
      );
  });
}

async function writeRecord(uploads: Uploads, path: string, record: FolderRecord): Promise<void> {
  const temporary = join(path, `.record-${randomUUID()}`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify(writeStoredBrainKeys(record, RECORD_BRAIN_KEYS)));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, join(path, '.record.json'));
  } finally {
    await removeOwnFile(uploads, temporary);
  }
}

function newRecord(uploads: Uploads, brain: string, threadId: string | undefined): FolderRecord {
  return {
    version: 1,
    project: brain,
    createdAt: uploads.now(),
    touchedAt: uploads.now(),
    threadId,
  };
}

const draftInUse = (record: FolderRecord): boolean =>
  record.threadId !== undefined ||
  record.deliveryPending === true ||
  (record.deliveryIds?.length ?? 0) > 0;

async function ownedDraft(
  uploads: Uploads,
  draftId: string,
  brain: string,
): Promise<{ path: string; record: FolderRecord }> {
  const path = await draftDirectory(uploads, draftId);
  const record = await readRecord(path);
  if (record.project !== brain)
    throw new AttachmentRefusal('not-allowed', { cause: 'other-project' });
  return { path, record };
}

async function findThreadDraft(
  uploads: Uploads,
  brain: string,
  target: string,
): Promise<string | undefined> {
  for (const entry of await draftIds(uploads)) {
    try {
      const record = await readRecord(await draftDirectory(uploads, entry));
      if (record.project === brain && record.threadId === target) return entry;
    } catch (error) {
      logRefusal(uploads.log, error);
    }
  }
  return undefined;
}

async function grantedDraft(
  uploads: Uploads,
  brain: string,
  thread: string,
  draftId: string,
): Promise<string> {
  const path = join(uploads.root, draftId);
  const fresh = newRecord(uploads, brain, thread);
  if ((await lstatIfPresent(path)) === undefined) {
    await privateDirectory(path);
    await writeRecord(uploads, path, fresh);
    return path;
  }
  await draftDirectory(uploads, draftId);
  const record = await readRecord(path).catch((error: unknown) => {
    if (error instanceof DamagedRecordRefusal) {
      uploads.log?.warn(
        { kind: error.reason, ...error.detail },
        'chat attachment draft claimed again',
      );
      return undefined;
    }
    if (errnoCode(error) === 'ENOENT') {
      uploads.log?.warn(
        { kind: 'storage-failed', code: 'ENOENT' },
        'chat attachment draft claimed again',
      );
      return undefined;
    }
    throw error;
  });
  if (record === undefined) {
    await writeRecord(uploads, path, fresh);
    return path;
  }
  if (record.project !== brain)
    throw new AttachmentRefusal('not-allowed', { cause: 'other-project' });
  if (record.threadId !== undefined && record.threadId !== thread)
    throw new AttachmentRefusal('not-allowed', { cause: 'other-thread' });
  await writeRecord(uploads, path, { ...record, threadId: thread, touchedAt: uploads.now() });
  return path;
}

async function removeDraftFolder(uploads: Uploads, path: string, attempts: number): Promise<void> {
  const moved = join(uploads.staging, randomUUID());
  await moveFolder(path, moved, attempts);
  await rm(moved, { recursive: true, maxRetries: 2 });
}

async function createDraft(
  uploads: Uploads,
  brain: string,
  request: Extract<ParsedRequest, { kind: 'create' }>,
): Promise<ChatAttachmentResult> {
  if (request.draftId !== undefined) {
    const path = await grantedDraft(uploads, brain, request.threadId, request.draftId);
    return { ok: true, kind: 'create', draftId: request.draftId, directory: path };
  }
  const existing =
    request.threadId === undefined
      ? undefined
      : await findThreadDraft(uploads, brain, request.threadId);
  const draftId = existing ?? randomUUID();
  const path = join(uploads.root, draftId);
  if (existing === undefined) {
    await privateDirectory(path);
    await writeRecord(uploads, path, newRecord(uploads, brain, request.threadId));
  } else {
    const record = await readRecord(await draftDirectory(uploads, draftId));
    await writeRecord(uploads, path, { ...record, touchedAt: uploads.now() });
  }
  return { ok: true, kind: 'create', draftId, directory: path };
}

async function stageBytes(
  uploads: Uploads,
  brain: string,
  request: Extract<ParsedRequest, { kind: 'stage' }>,
): Promise<ChatAttachmentResult> {
  const { path, record } = await ownedDraft(uploads, request.draftId, brain);
  if (isProtectedUploadSource(request.name, request.bytes))
    throw new AttachmentRefusal('protected', { cause: 'protected-name' });
  const { target, reused } = await stagedTarget(
    path,
    await attachmentDigest(request.bytes),
    request.name,
    request.bytes.byteLength,
  );
  if (!reused) {
    const assembled = join(uploads.staging, randomUUID());
    await privateDirectory(assembled);
    const handle = await open(
      join(assembled, basename(target)),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      try {
        if (process.platform !== 'win32') await handle.chmod(0o600);
        await handle.writeFile(request.bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await publishAssembled(assembled, dirname(target));
    } finally {
      await rm(assembled, { recursive: true, force: true });
    }
  }
  await writeRecord(uploads, path, { ...record, touchedAt: uploads.now() });
  return { ok: true, kind: 'stage', path: target, sizeBytes: request.bytes.byteLength, reused };
}

async function dispatchQueued(
  uploads: Uploads,
  brain: string,
  request: Exclude<ParsedRequest, { kind: 'stage-path' }>,
): Promise<ChatAttachmentResult> {
  try {
    await prepareUploads(uploads);
    switch (request.kind) {
      case 'create':
        return await createDraft(uploads, brain, request);
      case 'stage':
        return await stageBytes(uploads, brain, request);
      case 'retain': {
        const { path, record } = await ownedDraft(uploads, request.draftId, brain);
        await writeRecord(uploads, path, {
          ...record,
          ...(request.deliveryId === undefined
            ? { deliveryPending: true }
            : { deliveryIds: [...new Set([...(record.deliveryIds ?? []), request.deliveryId])] }),
          touchedAt: uploads.now(),
        });
        return { ok: true, kind: 'retain' };
      }
      case 'release': {
        const { path, record } = await ownedDraft(uploads, request.draftId, brain);
        await writeRecord(uploads, path, {
          ...record,
          deliveryIds: record.deliveryIds?.filter((id) => id !== request.deliveryId),
        });
        return { ok: true, kind: 'release' };
      }
      case 'associate': {
        const { path, record } = await ownedDraft(uploads, request.draftId, brain);
        const existing = await findThreadDraft(uploads, brain, request.threadId);
        if (
          (record.threadId !== undefined && record.threadId !== request.threadId) ||
          (existing !== undefined && existing !== request.draftId)
        )
          throw new AttachmentRefusal('not-allowed', { cause: 'thread-has-another-draft' });
        if (record.threadId !== request.threadId)
          await writeRecord(uploads, path, {
            ...record,
            threadId: request.threadId,
            touchedAt: uploads.now(),
          });
        return { ok: true, kind: 'associate', directory: path };
      }
      case 'discard': {
        const { path, record } = await ownedDraft(uploads, request.draftId, brain);
        if (draftInUse(record))
          throw new AttachmentRefusal('not-allowed', { cause: 'draft-in-use' });
        await removeDraftFolder(uploads, path, interactiveMoveAttempts());
        return { ok: true, kind: 'discard' };
      }
      case 'delete-thread':
      case 'touch': {
        const found = await findThreadDraft(uploads, brain, request.threadId);
        if (found !== undefined) {
          const { path, record } = await ownedDraft(uploads, found, brain);
          if (request.kind === 'delete-thread')
            await removeDraftFolder(uploads, path, interactiveMoveAttempts());
          else await writeRecord(uploads, path, { ...record, touchedAt: uploads.now() });
        }
        return { ok: true, kind: request.kind };
      }
      default: {
        const exhaustive: never = request;
        return exhaustive;
      }
    }
  } catch (error) {
    return logRefusal(uploads.log, error);
  }
}

async function sweptRecord(path: string): Promise<SweptRecord> {
  return readRecord(path).then(
    (record): SweptRecord => ({ kind: 'recorded', record }),
    (error: unknown): SweptRecord => {
      if (error instanceof DamagedRecordRefusal) return { kind: 'damaged' };
      if (error instanceof AttachmentRefusal || errnoCode(error) !== undefined)
        return { kind: 'unrecorded' };
      throw error;
    },
  );
}

async function untouchedFor30Days(uploads: Uploads, path: string): Promise<boolean> {
  return uploads.now() - (await lstat(path)).mtimeMs >= 30 * DAY;
}

async function draftExpired(
  uploads: Uploads,
  path: string,
  swept: Exclude<SweptRecord, { kind: 'unrecorded' }>,
): Promise<boolean> {
  if (swept.kind === 'damaged') return untouchedFor30Days(uploads, path);
  return draftInUse(swept.record)
    ? uploads.now() - swept.record.touchedAt >= 30 * DAY
    : uploads.now() - swept.record.createdAt >= DAY;
}

async function removeUnrecordedFolder(uploads: Uploads, path: string): Promise<void> {
  const { names, complete } = await firstEntries(path, SWEEP_ENTRIES_EXAMINED);
  if (!complete || !names.every(isRecordLeftover)) return;
  for (const name of names) await removeOwnFile(uploads, join(path, name));
  await rmdir(path).catch((error: unknown) => {
    const code = errnoCode(error);
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw error;
  });
}

async function sweepDraft(uploads: Uploads, entry: string): Promise<void> {
  const path = await draftDirectory(uploads, entry);
  const swept = await sweptRecord(path);
  if (swept.kind === 'unrecorded') {
    if (await untouchedFor30Days(uploads, path)) await removeUnrecordedFolder(uploads, path);
    return;
  }
  if (swept.kind === 'damaged')
    uploads.log?.warn(
      { kind: 'storage-failed', cause: 'record-damaged' },
      'chat attachment draft record unreadable',
    );
  if (await draftExpired(uploads, path, swept)) await removeDraftFolder(uploads, path, 1);
  else
    for (const name of (await firstEntries(path, SWEEP_ENTRIES_EXAMINED)).names)
      if (isRecordLeftover(name)) await removeOwnFile(uploads, join(path, name));
}

async function sweepUploads(uploads: Uploads, copying: ReadonlySet<string>): Promise<void> {
  try {
    await prepareUploads(uploads);
    for (const entry of await readdir(uploads.staging))
      if (!copying.has(join(uploads.staging, entry)))
        await rm(join(uploads.staging, entry), { recursive: true, force: true }).catch(
          (error: unknown) => logRefusal(uploads.log, error),
        );
    for (const entry of await draftIds(uploads)) {
      try {
        await sweepDraft(uploads, entry);
      } catch (error) {
        logRefusal(uploads.log, error);
      }
    }
  } catch (error) {
    logRefusal(uploads.log, error);
  }
}

export function createChatAttachments(opts: {
  home: string;
  now?: () => number;
  log?: AttachmentLog;
  stagingLimits?: StagingLimits;
  scheduleTimer?: TimerSchedule;
  sources: AttachmentSources;
}) {
  const root = uploadsRoot(currentDesktopProduct(), opts.home);
  const uploads: Uploads = {
    root,
    staging: join(dirname(root), 'attachment-staging'),
    now: opts.now ?? Date.now,
    log: opts.log,
  };
  const scheduleTimer = opts.scheduleTimer ?? scheduleOnTimers;
  const stagingLimits = opts.stagingLimits ?? DEFAULT_STAGING_LIMITS;
  const copyPollMs = Math.max(
    MIN_COPY_POLL_MS,
    Math.min(MAX_COPY_POLL_MS, Math.floor(stagingLimits.idleMs / COPY_POLLS_PER_IDLE_LIMIT)),
  );
  const sourceNotes = sourceNotesFor(opts.log);
  const copying = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const turn = tail.then(work);
    tail = turn.catch(() => undefined);
    return turn;
  }
  async function stagePath(
    brain: string,
    request: Extract<ParsedRequest, { kind: 'stage-path' }>,
  ): Promise<ChatAttachmentResult> {
    const path = await exclusive(async () => {
      await prepareUploads(uploads);
      return (await ownedDraft(uploads, request.draftId, brain)).path;
    });
    const watch = stallWatch(stagingLimits, scheduleTimer);
    const stalled = watch.stalled.then((phase): never => {
      throw new AttachmentRefusal('unresponsive', { cause: STALL_CAUSES[phase] });
    });
    const attempt = stageFromSource(brain, request, path, watch);
    try {
      return await Promise.race([attempt, stalled]);
    } catch (error) {
      if (watch.signal.aborted)
        attempt.catch((late: unknown) =>
          logRefusal(uploads.log, late, 'chat attachment staging ended after it was refused'),
        );
      throw error;
    } finally {
      watch.settle();
    }
  }
  async function stageFromSource(
    brain: string,
    request: Extract<ParsedRequest, { kind: 'stage-path' }>,
    path: string,
    watch: StallWatch,
  ): Promise<ChatAttachmentResult> {
    const name = basename(request.path);
    const assembled = join(uploads.staging, randomUUID());
    copying.add(assembled);
    try {
      await privateDirectory(assembled);
      const { original, copied } = await opts.sources.read(
        { path: request.path, destination: join(assembled, stagedName(name)), copyPollMs },
        watch,
        sourceNotes,
      );
      if (original.hash !== copied.hash || original.size !== copied.size)
        throw new AttachmentRefusal('unreadable', { cause: 'source-changed' });
      const planned = await stagedTarget(path, copied.hash, name, copied.size);
      return await exclusive(async (): Promise<ChatAttachmentResult> => {
        const { record } = await ownedDraft(uploads, request.draftId, brain);
        const { target, reused } = (await stagedTargetHolds(planned))
          ? planned
          : uniqueTarget(path, copied.hash, name);
        if (!reused) await publishAssembled(assembled, dirname(target));
        await writeRecord(uploads, path, { ...record, touchedAt: uploads.now() });
        return { ok: true, kind: 'stage', path: target, sizeBytes: copied.size, reused };
      });
    } finally {
      await rm(assembled, { recursive: true, force: true }).catch((error: unknown) => {
        uploads.log?.warn(
          { kind: 'storage-failed', code: errnoCode(error) ?? 'unknown' },
          'chat attachment staging copy was not removed',
        );
      });
      copying.delete(assembled);
    }
  }
  return {
    async dispatch(brainKey: string, input: unknown): Promise<ChatAttachmentResult> {
      const parsed = Request.safeParse(input);
      if (!parsed.success)
        return logRefusal(
          uploads.log,
          new AttachmentRefusal('invalid-request', { cause: 'malformed-request' }),
        );
      const request = parsed.data;
      const brain = digest(cloudBrainStorageKey(brainKey));
      if (request.kind !== 'stage-path')
        return exclusive(() => dispatchQueued(uploads, brain, request));
      try {
        return await stagePath(brain, request);
      } catch (error) {
        return logRefusal(uploads.log, error);
      }
    },
    sweep(): Promise<void> {
      return exclusive(() => sweepUploads(uploads, copying));
    },
  };
}

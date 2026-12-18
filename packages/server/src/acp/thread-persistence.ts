import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  FIRST_MESSAGE_UNSEEN,
  firstMessageWaiting,
  isThreadSavedLogFailureReason,
  nextFirstMessageState,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadSavedLogFailureReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { resolveExistingNativeAncestor } from '../directory-root.ts';
import { classifyFilesystemErrno, type FilesystemErrnoClass } from '../fs-errno.ts';
import {
  tracedAppendFile,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '../fs-traced.ts';
import type { PinoLogger } from '../logger.ts';
import { isWithin } from './archive.ts';
import {
  stepThreadSavedLog,
  THREAD_SAVED_LOG_OPEN,
  type ThreadSavedLogEvent,
  type ThreadSavedLogFailure,
  type ThreadSavedLogState,
  type ThreadSavedLogStateKind,
  type ThreadSavedLogStep,
} from './thread-saved-log-machine.ts';
import { reportAcpRefusal, reportAcpTransition } from './transition-telemetry.ts';

const THREADS_SUBDIR = 'threads';
const META_VERSION = 1;
const STORED_PATH = 'docName';
const READ_CHUNK_SIZE = 512;

export function acpThreadsDir(baseDir: string): string {
  return join(baseDir, THREADS_SUBDIR);
}

export function acpThreadStoreRoots(globalDir: string | null, localDir: string | null): string[] {
  return [globalDir, localDir].filter((dir) => dir !== null);
}

// oxlint-disable-next-line ok/no-raw-uuid-validator -- an agent chat thread ID is minted and stored on this machine, outside the Cloud registry
const MINTED_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMintedThreadId(threadId: string): boolean {
  return MINTED_THREAD_ID.test(threadId);
}

export interface PersistedThreadMeta {
  version: typeof META_VERSION;
  info: ThreadInfo;
  sessionId: string | null;
  cwd: string;
  owner?: string;
  additionalDirectories?: string[];
  agentRef: { source: 'registry' | 'custom'; id: string };
  documentPath?: string;
  envFingerprint?: string | null;
  savedLogFailure?: ThreadSavedLogFailure;
  untitledTitle?: string;
}

export interface ResolvedEventLog {
  count: number;
  openTurn: { lastTs: number | null } | null;
  firstMessageUnsettled: boolean;
  userMessageDigests: ReadonlyMap<number, string>;
}

export function userMessageDigest(event: Extract<ThreadEvent, { kind: 'user_message' }>): string {
  return createHash('sha256')
    .update(JSON.stringify([event.content.trim(), event.shownAs ?? null, event.attachments ?? []]))
    .digest('base64');
}

export interface ThreadPersistenceStoreOptions {
  primaryDir: string;
  legacyDir?: string | null;
  cwd?: string | null;
  legacyCwds?: readonly string[];
  owner?: string;
  cwdRoots?: readonly string[];
  log: PinoLogger;
  onSavedLogBroken?: (threadId: string, failure: ThreadSavedLogFailure) => void;
}

interface SavedLogEntry {
  state: ThreadSavedLogState;
  since: number;
  tail: Promise<void>;
  removal: Promise<ThreadSavedLogStateKind>;
}

const APPEND: ThreadSavedLogEvent = { kind: 'append' };
const WRITE_META: ThreadSavedLogEvent = { kind: 'write-meta' };

const SAVED_LOG_REASON_BY_ERRNO_CLASS = {
  full: 'disk-full',
  readonly: 'not-writable',
  error: 'write-failed',
} as const satisfies Record<FilesystemErrnoClass, ThreadSavedLogFailureReason>;

export class ThreadPersistenceStore {
  private readonly primaryThreadsDir: string;
  private readonly legacyThreadsDir: string | null;
  private readonly cwd: string | null;
  private readonly legacyCwds: ReadonlySet<string>;
  private readonly owner: string | null;
  private readonly cwdRoots: readonly string[];
  private readonly log: PinoLogger;
  private readonly onSavedLogBroken:
    | ((threadId: string, failure: ThreadSavedLogFailure) => void)
    | null;
  private writeThreadsDir: string;
  private readonly homeByThread = new Map<string, string>();
  private readonly savedLogs = new Map<string, SavedLogEntry>();

  constructor(opts: ThreadPersistenceStoreOptions) {
    this.primaryThreadsDir = acpThreadsDir(opts.primaryDir);
    this.legacyThreadsDir = opts.legacyDir != null ? acpThreadsDir(opts.legacyDir) : null;
    this.cwd = opts.cwd ?? null;
    this.legacyCwds = new Set(opts.legacyCwds);
    this.owner = opts.owner ?? null;
    this.cwdRoots = opts.cwdRoots ?? [];
    this.log = opts.log;
    this.onSavedLogBroken = opts.onSavedLogBroken ?? null;
    this.writeThreadsDir = this.primaryThreadsDir;
  }

  private threadsDirFor(threadId: string): string {
    return this.homeByThread.get(threadId) ?? this.writeThreadsDir;
  }

  private pinHome(threadId: string): void {
    if (!this.homeByThread.has(threadId)) this.homeByThread.set(threadId, this.writeThreadsDir);
  }

  private entry(threadId: string): SavedLogEntry {
    let entry = this.savedLogs.get(threadId);
    if (entry === undefined) {
      entry = {
        state: THREAD_SAVED_LOG_OPEN,
        since: Date.now(),
        tail: Promise.resolve(),
        removal: Promise.resolve('open'),
      };
      this.savedLogs.set(threadId, entry);
    }
    return entry;
  }

  private step(
    threadId: string,
    entry: SavedLogEntry,
    event: ThreadSavedLogEvent,
  ): ThreadSavedLogStep {
    const { step, next } = stepThreadSavedLog(entry.state, event);
    if (step.kind === 'move') {
      const now = Date.now();
      reportAcpTransition(this.log, 'saved_log', {
        threadId,
        trigger: event.kind,
        from: entry.state.kind,
        to: next.kind,
        ...(next.kind === 'broken' ? { reason: next.failure.reason } : {}),
        durationMs: now - entry.since,
      });
      entry.state = next;
      entry.since = now;
    } else if (step.kind === 'refuse' && step.refusal !== 'log-broken') {
      reportAcpRefusal(this.log, 'saved_log', {
        threadId,
        trigger: event.kind,
        state: entry.state.kind,
        refusal: step.refusal,
      });
    }
    return step;
  }

  private admit(threadId: string, event: ThreadSavedLogEvent): SavedLogEntry | null {
    const entry = this.entry(threadId);
    return this.step(threadId, entry, event).kind === 'refuse' ? null : entry;
  }

  private chain(
    threadId: string,
    entry: SavedLogEntry,
    event: ThreadSavedLogEvent,
    write: () => Promise<void>,
  ): void {
    entry.tail = entry.tail.then(async () => {
      if (this.step(threadId, entry, event).kind === 'refuse') return;
      await write();
    });
  }

  savedLogState(threadId: string): ThreadSavedLogState {
    return this.savedLogs.get(threadId)?.state ?? THREAD_SAVED_LOG_OPEN;
  }

  async init(): Promise<void> {
    try {
      await tracedMkdir(this.primaryThreadsDir, {
        recursive: true,
        mode: cloudStateDirectoryMode(this.primaryThreadsDir),
      });
    } catch (err) {
      this.log.warn(
        { err, dir: this.primaryThreadsDir },
        '[acp-persist] primary threads dir unavailable',
      );
      if (this.legacyThreadsDir !== null) {
        this.writeThreadsDir = this.legacyThreadsDir;
        try {
          await tracedMkdir(this.legacyThreadsDir, { recursive: true });
        } catch (legacyErr) {
          this.log.error(
            { err: legacyErr, dir: this.legacyThreadsDir },
            '[acp-persist] legacy threads dir also unavailable; threads are memory-only',
          );
        }
      }
    }
  }

  eventsPath(threadId: string): string {
    return join(this.threadsDirFor(threadId), `${threadId}.ndjson`);
  }

  metaPath(threadId: string): string {
    return join(this.threadsDirFor(threadId), `${threadId}.meta.json`);
  }

  appendEvents(threadId: string, events: readonly ThreadEvent[]): void {
    if (events.length === 0) return;
    const entry = this.admit(threadId, APPEND);
    if (entry === null) return;
    this.pinHome(threadId);
    const lines = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
    this.chain(threadId, entry, APPEND, async () => {
      try {
        await tracedAppendFile(this.eventsPath(threadId), lines);
      } catch (err) {
        const failure: ThreadSavedLogFailure = {
          reason: SAVED_LOG_REASON_BY_ERRNO_CLASS[classifyFilesystemErrno(err)],
          since: Date.now(),
        };
        this.log.error(
          { err, threadId, reason: failure.reason },
          '[acp-persist] event append failed; the thread keeps later events in memory only',
        );
        const step = this.step(threadId, entry, { kind: 'append-failed', failure });
        if (step.kind === 'move') this.onSavedLogBroken?.(threadId, failure);
      }
    });
  }

  queueMetaWrite(threadId: string, meta: PersistedThreadMeta): void {
    void this.writeMeta(threadId, meta);
  }

  writeMeta(threadId: string, meta: PersistedThreadMeta): Promise<boolean> {
    const entry = this.admit(threadId, WRITE_META);
    if (entry === null) return Promise.resolve(false);
    this.pinHome(threadId);
    const { documentPath, ...rest } = meta;
    const body = `${JSON.stringify({ ...rest, [STORED_PATH]: documentPath }, null, 1)}\n`;
    const { promise: written, resolve } = Promise.withResolvers<boolean>();
    this.chain(threadId, entry, WRITE_META, async () => {
      const path = this.metaPath(threadId);
      const tmp = `${path}.tmp`;
      try {
        await tracedWriteFile(tmp, body);
        await tracedRename(tmp, path);
        resolve(true);
      } catch (err) {
        resolve(false);
        this.log.warn(
          { err, threadId, savedLog: entry.state.kind },
          '[acp-persist] meta write failed',
        );
        try {
          await tracedRm(tmp, { force: true });
        } catch {}
      }
    });
    const unsaved = () => resolve(false);
    void entry.tail.then(unsaved, unsaved);
    return written;
  }

  whenIdle(threadId: string): Promise<void> {
    return this.savedLogs.get(threadId)?.tail ?? Promise.resolve();
  }

  async scan(): Promise<PersistedThreadMeta[]> {
    const metas: PersistedThreadMeta[] = [];
    const seen = new Set<string>();
    const canonCwd = this.cwd !== null ? await canonicalPath(this.cwd) : null;
    const roots = canonCwd === null ? [] : this.cwdRoots.map(locatedPath);
    await this.scanDir(this.primaryThreadsDir, canonCwd, roots, metas, seen);
    if (this.legacyThreadsDir !== null && this.legacyThreadsDir !== this.primaryThreadsDir) {
      await this.scanDir(this.legacyThreadsDir, null, [], metas, seen);
    }
    return metas;
  }

  private async owns(
    meta: PersistedThreadMeta,
    threadId: string,
    canonCwd: string,
    roots: readonly string[],
  ): Promise<boolean> {
    if (this.owner !== null && meta.owner !== undefined) return meta.owner === this.owner;
    if (isOwnThreadCwd(canonCwd, threadId, await canonicalPath(meta.cwd))) return true;
    if (this.cwd !== null && isOwnThreadCwd(resolve(this.cwd), threadId, resolve(meta.cwd))) {
      return true;
    }
    if (roots.length === 0) return false;
    const located = locatedPath(meta.cwd);
    return roots.some((root) => isWithin(root, located));
  }

  private async scanDir(
    dir: string,
    canonCwd: string | null,
    roots: readonly string[],
    out: PersistedThreadMeta[],
    seen: Set<string>,
  ): Promise<void> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.warn({ err, dir }, '[acp-persist] could not read a threads dir');
      }
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.meta.json')) continue;
      const path = join(dir, name);
      let parsed: Partial<PersistedThreadMeta>;
      try {
        const { [STORED_PATH]: documentPath, ...meta } = JSON.parse(
          await readFile(path, 'utf8'),
        ) as Partial<PersistedThreadMeta> & { [STORED_PATH]?: string };
        parsed = { ...meta, ...(documentPath === undefined ? {} : { documentPath }) };
      } catch (err) {
        this.log.warn({ err, path }, '[acp-persist] skipping unreadable thread meta');
        continue;
      }
      if (
        parsed.version !== META_VERSION ||
        typeof parsed.info !== 'object' ||
        parsed.info === null ||
        typeof parsed.info.threadId !== 'string' ||
        typeof parsed.cwd !== 'string' ||
        typeof parsed.agentRef !== 'object' ||
        parsed.agentRef === null
      ) {
        this.log.warn({ path }, '[acp-persist] skipping unreadable thread meta');
        continue;
      }
      if (!isMintedThreadId(parsed.info.threadId) || name !== `${parsed.info.threadId}.meta.json`) {
        this.log.warn(
          { path },
          '[acp-persist] skipping a thread meta whose id OpenKnowledge did not mint',
        );
        continue;
      }
      if (typeof parsed.sessionId !== 'string' && parsed.sessionId !== null) {
        this.log.warn(
          { path, invalidSessionId: parsed.sessionId },
          '[acp-persist] thread meta has no usable session id; keeping the transcript as unresumable',
        );
        parsed.sessionId = null;
      }
      if (
        parsed.additionalDirectories !== undefined &&
        (!Array.isArray(parsed.additionalDirectories) ||
          !parsed.additionalDirectories.every(
            (directory) =>
              typeof directory === 'string' && isAbsolute(directory) && !directory.includes('\0'),
          ))
      ) {
        this.log.warn(
          { kind: 'invalid-session-directories' },
          '[acp-persist] skipping unreadable session directories',
        );
        continue;
      }
      if (parsed.owner !== undefined && typeof parsed.owner !== 'string') {
        this.log.warn(
          { path, invalidOwner: parsed.owner },
          '[acp-persist] thread meta has an unusable owner; matching it to a project by its folder',
        );
        delete parsed.owner;
      }
      if (parsed.savedLogFailure !== undefined) {
        if (isSavedLogFailure(parsed.savedLogFailure)) {
          const { reason, since } = parsed.savedLogFailure;
          parsed.savedLogFailure = { reason, since };
        } else {
          this.log.warn(
            { path, invalidSavedLogFailure: parsed.savedLogFailure },
            '[acp-persist] thread meta has an unusable saved log failure; reading the chat without it',
          );
          delete parsed.savedLogFailure;
        }
      }
      const meta = parsed as PersistedThreadMeta;
      const threadId = meta.info.threadId;
      if (seen.has(threadId)) continue;
      const migratedCwd = this.cwd !== null && this.legacyCwds.has(meta.cwd);
      if (canonCwd !== null && !migratedCwd && !(await this.owns(meta, threadId, canonCwd, roots)))
        continue;
      seen.add(threadId);
      if (!this.homeByThread.has(threadId)) this.homeByThread.set(threadId, dir);
      out.push(migratedCwd && this.cwd !== null ? { ...meta, cwd: this.cwd } : meta);
    }
  }

  async resolveEventLog(threadId: string): Promise<ResolvedEventLog> {
    const path = this.eventsPath(threadId);
    const userMessageDigests = new Map<number, string>();
    if (!existsSync(path)) {
      return { count: 0, openTurn: null, firstMessageUnsettled: false, userMessageDigests };
    }
    let count = 0;
    let midTurn = false;
    let lastLine = '';
    let first = FIRST_MESSAGE_UNSEEN;
    await this.forEachCompleteLine(path, (line) => {
      lastLine = line;
      const waiting = firstMessageWaiting(first);
      if (line.startsWith('{"kind":"turn_started"')) {
        midTurn = true;
        if (waiting) first = nextFirstMessageState(first, parseEventLine(line), count);
      } else if (line.startsWith('{"kind":"turn_ended"')) midTurn = false;
      else if (line.startsWith('{"kind":"user_message"')) {
        const event = parseEventLine(line);
        if (event.kind === 'user_message') userMessageDigests.set(count, userMessageDigest(event));
        first = nextFirstMessageState(first, event, count);
      } else if (waiting && line.startsWith('{"kind":"status"')) {
        first = nextFirstMessageState(first, parseEventLine(line), count);
      }
      count += 1;
      return true;
    });
    const firstMessageUnsettled = firstMessageWaiting(first);
    const openTurn = midTurn ? { lastTs: savedEventTs(lastLine) } : null;
    return { count, openTurn, firstMessageUnsettled, userMessageDigests };
  }

  async readEvents(
    threadId: string,
    fromSeq: number,
    toSeqExclusive: number,
    onChunk: (chunkFromSeq: number, events: ThreadEvent[]) => void,
  ): Promise<void> {
    const path = this.eventsPath(threadId);
    if (fromSeq >= toSeqExclusive || !existsSync(path)) return;
    let seq = 0;
    let chunk: ThreadEvent[] = [];
    let chunkFrom = fromSeq;
    const flush = (): void => {
      if (chunk.length === 0) return;
      onChunk(chunkFrom, chunk);
      chunkFrom += chunk.length;
      chunk = [];
    };
    await this.forEachCompleteLine(path, (line) => {
      if (seq >= toSeqExclusive) return false;
      if (seq >= fromSeq) {
        chunk.push(parseEventLine(line));
        if (chunk.length >= READ_CHUNK_SIZE) flush();
      }
      seq += 1;
      return true;
    });
    flush();
  }

  delete(threadId: string): Promise<ThreadSavedLogStateKind> {
    const entry = this.entry(threadId);
    if (this.step(threadId, entry, { kind: 'delete' }).kind === 'move') {
      entry.removal = this.removeFiles(threadId, entry);
    }
    return entry.removal;
  }

  private async removeFiles(
    threadId: string,
    entry: SavedLogEntry,
  ): Promise<ThreadSavedLogStateKind> {
    await entry.tail;
    const paths = [this.eventsPath(threadId), this.metaPath(threadId)];
    const results = await Promise.allSettled(paths.map((p) => tracedRm(p, { force: true })));
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.log.warn(
          { err: result.reason, threadId, path: paths[i] },
          '[acp-persist] thread file removal failed',
        );
      }
    }
    const removed = results.every((result) => result.status === 'fulfilled');
    if (removed) this.homeByThread.delete(threadId);
    this.step(threadId, entry, { kind: removed ? 'removed' : 'remove-failed' });
    return entry.state.kind;
  }

  private async forEachCompleteLine(
    path: string,
    onLine: (line: string) => boolean,
  ): Promise<void> {
    const stream = createReadStream(path, { encoding: 'utf8' });
    let streamError: Error | null = null;
    stream.on('error', (err) => {
      streamError = err;
    });
    const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
    let endedWithNewline = false;
    let pending: string | null = null;
    let stopped = false;
    try {
      for await (const line of rl) {
        if (pending !== null && !onLine(pending)) {
          stopped = true;
          break;
        }
        pending = line;
      }
      if (!stopped) {
        endedWithNewline = await fileEndsWithNewline(path);
        if (pending !== null && endedWithNewline) onLine(pending);
      }
    } finally {
      rl.close();
      stream.destroy();
    }
    if (streamError !== null) throw streamError;
  }
}

function isSavedLogFailure(value: unknown): value is ThreadSavedLogFailure {
  if (typeof value !== 'object' || value === null) return false;
  const { reason, since } = value as Partial<Record<keyof ThreadSavedLogFailure, unknown>>;
  return (
    isThreadSavedLogFailureReason(reason) && typeof since === 'number' && Number.isFinite(since)
  );
}

async function fileEndsWithNewline(path: string): Promise<boolean> {
  const { open } = await import('node:fs/promises');
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    await handle.read(buf, 0, 1, size - 1);
    return buf[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

function readEventLine(line: string): ThreadEvent | null {
  try {
    return JSON.parse(line) as ThreadEvent;
  } catch {
    return null;
  }
}

function savedEventTs(line: string): number | null {
  const ts: unknown = readEventLine(line)?.ts;
  return typeof ts === 'number' ? ts : null;
}

function parseEventLine(line: string): ThreadEvent {
  return readEventLine(line) ?? { kind: 'agent_stderr', line: '[unreadable log entry]', ts: 0 };
}

async function canonicalPath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

function locatedPath(p: string): string {
  try {
    const { ancestor, missingSegments } = resolveExistingNativeAncestor(p);
    return join(ancestor, ...missingSegments);
  } catch {
    return resolve(p);
  }
}

function isOwnThreadCwd(root: string, threadId: string, cwd: string): boolean {
  return cwd === root || isWithin(join(root, threadId), cwd);
}

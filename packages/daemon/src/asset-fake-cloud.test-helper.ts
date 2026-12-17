import {
  RemoveAssetLinksRequestSchema,
  RewriteAssetLinksRequestSchema,
  type RewriteAssetLinksSkippedDoc,
} from '@inkeep/openknowledge-core';
import {
  CLOUD_UPLOAD_LIMITS,
  normalizeUploadLimits,
  parseUploadEtag,
  partsDigest,
  planUpload,
  type UploadDigest,
  type UploadDiscardCause,
  type UploadLimits,
  type UploadState,
  uploadPartRange,
} from '@inkeep/openknowledge-core/uploads';
import {
  type AdvertisedUploadLimits,
  type AssetBodyReceiver,
  type AssetDeleteOutcome,
  type AssetFetchOutcome,
  type AssetHttp,
  type AssetLinkRemoveOutcome,
  type AssetLinkRewriteOutcome,
  type AssetRenameOutcome,
  createAssetHttp,
  type PageNamesOutcome,
  receiveServedBody,
  type UploadCallOptions,
  type UploadCompleteOutcome,
  type UploadCreateInput,
  type UploadCreateOutcome,
  type UploadEnded,
  type UploadEnding,
  type UploadEndOutcome,
  type UploadPartOutcome,
  type UploadStatusOutcome,
} from './asset-http.ts';
import {
  type AssetId,
  type AssetRecord,
  type CloudEtag,
  cloudEquivalent,
  etagOf,
  type ListedUpload,
  type RelPath,
  type Sha256Hex,
  sha256Bytes,
  type UploadEndMode,
  type UploadServerPlan,
  wholeFileEtag,
} from './asset-model.ts';
import { createDaemonLogger } from './logger.ts';

function rel(path: string): RelPath {
  return path as RelPath;
}

export type Refusal =
  | { readonly kind: 'too-large' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'name-refused' }
  | { readonly kind: 'storage-full' }
  | { readonly kind: 'over-quota'; readonly limitBytes: number | null }
  | { readonly kind: 'storage-limit' }
  | { readonly kind: 'throttled'; readonly retryAfterMs: number }
  | { readonly kind: 'transient'; readonly unreachable?: true }
  | { readonly kind: 'key-reused' };

export interface CloudRecord {
  readonly assetId: AssetId;
  path: RelPath;
  sha256: Sha256Hex;
  bytes: Uint8Array;
  etag: CloudEtag;
  executable?: boolean;
}

interface UploadCall {
  readonly name: string;
  readonly folder: string;
  readonly bytes: Uint8Array;
  readonly at: number;
  readonly outcome: string;
}

interface FakeUpload {
  readonly uploadId: string;
  readonly key: string;
  readonly fingerprint: string;
  readonly input: UploadCreateInput;
  path: RelPath;
  readonly plan: UploadServerPlan;
  readonly parts: Map<number, Uint8Array>;
  state: UploadState;
  reason: UploadEnding | null;
  discardCause: UploadDiscardCause | null;
  expiresAt: number;
  readonly createdAt: number;
  result: UploadCompleteOutcome | null;
}

const FAKE_IDLE_EXPIRY_MS = 24 * 60 * 60 * 1000;

export type UploadsFamilyCall = 'create' | 'status' | 'complete' | 'end';

const OLDER_WORKER: AssetHttp = createAssetHttp(
  'http://cloud.test/projects/p1',
  async () => new Response('Not found', { status: 404 }),
  createDaemonLogger('asset-fake-cloud', { level: 'silent' }),
  { channel: 'desktop_daemon' },
);

const FAKE_CHUNK_BYTES = 64 * 1024;

export type FakeFetchAnswer =
  | {
      readonly kind: 'serve';
      readonly bytes: Uint8Array;
      readonly etag: CloudEtag | null;
      readonly cutAfter?: number;
    }
  | Exclude<AssetFetchOutcome, { kind: 'received' | 'newer' | 'damaged' }>;

async function* servedChunks(bytes: Uint8Array, cutAfter: number | undefined) {
  const end = cutAfter ?? bytes.byteLength;
  for (let offset = 0; offset < end; offset += FAKE_CHUNK_BYTES) {
    yield bytes.slice(offset, Math.min(end, offset + FAKE_CHUNK_BYTES));
  }
  if (cutAfter !== undefined) throw new TypeError('terminated');
}

export class FakeCloud implements AssetHttp {
  readonly records = new Map<AssetId, CloudRecord>();
  readonly uploads: UploadCall[] = [];
  readonly replaces: { readonly assetId: AssetId; readonly outcome: string }[] = [];
  readonly renames: { readonly from: RelPath; readonly to: RelPath }[] = [];
  readonly deletes: RelPath[] = [];
  readonly fetches: { readonly assetId: AssetId; readonly sha256: Sha256Hex | null }[] = [];
  readonly calls: string[] = [];
  readonly sessions = new Map<string, FakeUpload>();
  readonly pages = new Map<string, string[]>();
  readonly conflictedPages = new Set<string>();
  readonly pageIds = new Map<string, string>();
  readonly pageListings: ReadonlySet<string>[] = [];
  readonly linkRewrites: {
    readonly from: RelPath;
    readonly to: RelPath;
    readonly documentPaths: readonly string[];
  }[] = [];
  readonly linkRewriteTimes: number[] = [];
  readonly linkRemovals: {
    readonly paths: readonly RelPath[];
    readonly documentPaths: readonly string[];
  }[] = [];
  limits: UploadLimits = CLOUD_UPLOAD_LIMITS;
  advertisesLimits = true;
  limitsReadFails = false;
  fetchGate:
    | ((record: AssetRecord, signal: AbortSignal | undefined) => Promise<FakeFetchAnswer>)
    | null = null;
  uploadGate:
    | ((upload: { readonly name: string; readonly bytes: Uint8Array }) => Promise<void>)
    | null = null;
  partGate: ((partNumber: number, signal: AbortSignal | undefined) => Promise<void>) | null = null;
  completeGate: ((uploadId: string) => Promise<void>) | null = null;
  endGate: ((uploadId: string) => Promise<void>) | null = null;
  createGate: ((name: string) => Promise<void>) | null = null;
  limitsGate: ((signal: AbortSignal | undefined) => Promise<void>) | null = null;
  unservedUploads: ReadonlySet<UploadsFamilyCall> = new Set();
  readonly #refusals = new Map<string, Refusal[]>();
  readonly #partRefusals = new Map<string, UploadPartOutcome[]>();
  readonly #rewriteAnswers: AssetLinkRewriteOutcome[] = [];
  readonly #removalAnswers: AssetLinkRemoveOutcome[] = [];
  readonly #pageNameAnswers: PageNamesOutcome[] = [];
  readonly #endAnswers: UploadEndOutcome[] = [];
  readonly #namedAs = new Map<string, string>();
  #nextId = 0;
  #nextUpload = 0;

  refuse(key: string, ...outcomes: Refusal[]): void {
    this.#refusals.set(key, [...(this.#refusals.get(key) ?? []), ...outcomes]);
  }

  answerEnds(...outcomes: UploadEndOutcome[]): void {
    this.#endAnswers.push(...outcomes);
  }

  refusePart(key: string, ...outcomes: UploadPartOutcome[]): void {
    this.#partRefusals.set(key, [...(this.#partRefusals.get(key) ?? []), ...outcomes]);
  }

  answerRewrites(...outcomes: AssetLinkRewriteOutcome[]): void {
    this.#rewriteAnswers.push(...outcomes);
  }

  answerRemovals(...outcomes: AssetLinkRemoveOutcome[]): void {
    this.#removalAnswers.push(...outcomes);
  }

  answerPageNames(...outcomes: PageNamesOutcome[]): void {
    this.#pageNameAnswers.push(...outcomes);
  }

  renamePage(from: string, to: string): void {
    const links = this.pages.get(from);
    if (links === undefined) throw new Error(`fake cloud: no page ${from}`);
    this.pages.delete(from);
    this.pages.set(to, links);
    const id = this.pageIds.get(from);
    this.pageIds.delete(from);
    if (id !== undefined) this.pageIds.set(to, id);
  }

  nameAs(wanted: string, reserved: string): void {
    this.#namedAs.set(wanted, reserved);
  }

  seed(path: string, data: Uint8Array): CloudRecord {
    this.#nextId++;
    const assetId = `00000000-0000-4000-8000-${String(this.#nextId).padStart(12, '0')}` as AssetId;
    const sha256 = sha256Bytes(data);
    const record: CloudRecord = {
      assetId,
      path: rel(path),
      sha256,
      bytes: data,
      etag: wholeFileEtag(sha256),
    };
    this.records.set(assetId, record);
    return record;
  }

  overwrite(assetId: AssetId, data: Uint8Array): void {
    const record = this.#record(assetId);
    record.bytes = data;
    record.sha256 = sha256Bytes(data);
    record.etag = wholeFileEtag(record.sha256);
  }

  async overwriteInParts(assetId: AssetId, data: Uint8Array, partSize: number): Promise<void> {
    const shas: string[] = [];
    for (let start = 0; start < data.byteLength; start += partSize) {
      shas.push(sha256Bytes(data.subarray(start, start + partSize)));
    }
    const etag = etagOf(await partsDigest(shas, partSize));
    const record = this.#record(assetId);
    record.bytes = data;
    record.sha256 = sha256Bytes(data);
    record.etag = etag;
  }

  markExecutable(assetId: AssetId, executable: boolean): void {
    this.#record(assetId).executable = executable;
  }

  renameRecord(assetId: AssetId, path: string): void {
    this.#record(assetId).path = rel(path);
  }

  remove(assetId: AssetId): void {
    this.records.delete(assetId);
  }

  corruptNextDigest = false;

  endAs(path: string, reason: UploadEnding, discardCause: UploadDiscardCause | null = null): void {
    for (const upload of this.sessions.values()) {
      if (upload.state !== 'uploading' || !cloudEquivalent(upload.path, path)) continue;
      if (reason === 'unknown') {
        this.sessions.delete(upload.uploadId);
        continue;
      }
      upload.state = reason === 'discarded' ? 'discarded' : 'incomplete';
      upload.reason = reason;
      upload.discardCause = reason === 'discarded' ? discardCause : null;
    }
  }

  abandon(uploadId: string): void {
    const upload = this.sessions.get(uploadId);
    if (upload?.state !== 'uploading') throw new Error(`fake cloud: ${uploadId} is not uploading`);
    upload.state = 'incomplete';
    upload.reason = 'abandoned';
  }

  removeUnfinished(path: string): void {
    const upload = [...this.sessions.values()].find(
      (candidate) =>
        candidate.input.target.kind === 'mint' && cloudEquivalent(candidate.path, path),
    );
    if (upload?.state !== 'incomplete')
      throw new Error(`fake cloud: ${path} is not an unfinished entry`);
    upload.state = 'discarded';
    upload.reason = 'discarded';
    upload.discardCause = 'member_delete';
  }

  deleteFolder(folder: string): void {
    const inside = (path: string) => path.startsWith(`${folder}/`);
    for (const upload of this.sessions.values()) {
      if (upload.state !== 'uploading' && upload.state !== 'incomplete') continue;
      if (!inside(upload.path)) continue;
      upload.state = 'discarded';
      upload.reason = 'discarded';
      upload.discardCause = 'folder_delete';
    }
    for (const record of this.records.values()) {
      if (inside(record.path)) this.records.delete(record.assetId);
    }
  }

  listing(): AssetRecord[] {
    return [...this.records.values()]
      .map(({ assetId, path, sha256, etag, bytes: data, executable }) => ({
        assetId,
        path,
        sha256: parseUploadEtag(etag)?.kind === 'sha256' ? sha256 : null,
        byteLength: data.byteLength,
        etag,
        ...(executable === undefined ? {} : { executable }),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  listedUploads(): ListedUpload[] {
    return [...this.sessions.values()].flatMap((upload) =>
      (upload.state === 'uploading' || upload.state === 'incomplete') &&
      upload.input.target.kind === 'mint'
        ? [{ path: upload.path, state: upload.state }]
        : [],
    );
  }

  pathsToSha(): Record<string, string> {
    return Object.fromEntries(
      [...this.records.values()].map((record) => [record.path, record.sha256]),
    );
  }

  async fetchRecord(
    record: AssetRecord,
    receive: AssetBodyReceiver,
    signal?: AbortSignal,
  ): Promise<AssetFetchOutcome> {
    this.fetches.push({ assetId: record.assetId, sha256: record.sha256 });
    const answer =
      this.fetchGate === null ? this.#served(record) : await this.fetchGate(record, signal);
    if (answer.kind !== 'serve') return answer;
    const served = await receiveServedBody(
      servedChunks(answer.bytes, answer.cutAfter),
      record,
      answer.etag,
      receive,
    );
    return served.kind === 'classified' ? served.outcome : { kind: 'transient' };
  }

  #served(record: AssetRecord): FakeFetchAnswer {
    const stored = this.records.get(record.assetId);
    return stored === undefined
      ? { kind: 'gone' }
      : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
  }

  readonly callers: (string | null)[] = [];

  #caller(options: UploadCallOptions | undefined): void {
    this.callers.push(options?.expectedPrincipal ?? null);
  }

  async createUpload(
    input: UploadCreateInput,
    options?: UploadCallOptions,
  ): Promise<UploadCreateOutcome> {
    this.#caller(options);
    this.calls.push(`create ${input.target.kind === 'mint' ? input.name : input.target.assetId}`);
    if (this.unservedUploads.has('create')) {
      const answer = await OLDER_WORKER.createUpload(input);
      this.#logAttempt(input, new Uint8Array(), answer.kind);
      return answer;
    }
    if (this.createGate !== null) await this.createGate(input.name);
    const { target } = input;
    const scripted = this.#take(target.kind === 'mint' ? input.name : target.assetId);
    if (scripted !== null) {
      this.#logAttempt(input, new Uint8Array(), scripted.kind);
      return scripted;
    }
    const fingerprint = JSON.stringify(input, (key, value) =>
      key === 'idempotencyKey' ? undefined : value,
    );
    const replayed = [...this.sessions.values()].find(
      (upload) => upload.key === input.idempotencyKey,
    );
    if (replayed !== undefined) {
      if (replayed.fingerprint !== fingerprint) return { kind: 'key-reused' };
      return this.#created(replayed);
    }
    if (input.size > this.limits.maxSize) {
      this.#logAttempt(input, new Uint8Array(), 'too-large');
      return { kind: 'too-large' };
    }
    let path: RelPath;
    if (target.kind === 'replace') {
      const record = this.records.get(target.assetId);
      if (record === undefined) {
        this.replaces.push({ assetId: target.assetId, outcome: 'record-gone' });
        return { kind: 'record-gone' };
      }
      if (record.etag !== target.ifMatch) {
        this.replaces.push({ assetId: target.assetId, outcome: 'stale' });
        return { kind: 'stale', currentEtag: record.etag };
      }
      path = record.path;
    } else {
      const wanted = rel(target.folder === '' ? input.name : `${target.folder}/${input.name}`);
      const exact = this.byPath(wanted);
      if (exact !== null && exact.sha256 === input.sha256) {
        this.#logAttempt(input, exact.bytes, 'deduped');
        return { kind: 'deduped', assetId: exact.assetId, path: exact.path, etag: exact.etag };
      }
      const unfinished = [...this.sessions.values()].find(
        (upload) => upload.state === 'incomplete' && cloudEquivalent(upload.path, wanted),
      );
      if (unfinished !== undefined) {
        unfinished.state = 'discarded';
        unfinished.reason = 'unknown';
      }
      if (input.naming === 'exact') {
        if (this.#freePath(wanted) !== wanted) {
          this.#logAttempt(input, new Uint8Array(), 'name-taken');
          return { kind: 'name-taken' };
        }
        path = wanted;
      } else {
        path = rel(this.#freePath(this.#namedAs.get(wanted) ?? wanted));
      }
    }
    const planned = planUpload(input.size, this.limits);
    if (!planned.ok) return { kind: 'too-large' };
    this.#nextUpload++;
    const upload: FakeUpload = {
      uploadId: `upload-${this.#nextUpload}`,
      key: input.idempotencyKey,
      fingerprint,
      input,
      path,
      plan: {
        uploadId: `upload-${this.#nextUpload}`,
        mode: planned.plan.mode,
        partSize: planned.plan.partSize,
        partCount: planned.plan.partCount,
      },
      parts: new Map(),
      state: 'uploading',
      reason: null,
      discardCause: null,
      expiresAt: Date.now() + FAKE_IDLE_EXPIRY_MS,
      createdAt: Date.now(),
      result: null,
    };
    this.sessions.set(upload.uploadId, upload);
    return this.#created(upload);
  }

  async sendPart(
    uploadId: string,
    partNumber: number,
    data: Uint8Array<ArrayBuffer>,
    sha256: Sha256Hex,
    options?: UploadCallOptions,
  ): Promise<UploadPartOutcome> {
    this.#caller(options);
    this.calls.push(`part ${uploadId} ${partNumber}`);
    if (this.partGate !== null) await this.partGate(partNumber, options?.signal);
    const upload = this.#live(uploadId);
    if (upload.kind !== 'live') return upload.outcome;
    const { session } = upload;
    if (session.state === 'complete') return { kind: 'complete' };
    const { target } = session.input;
    const scripted = this.#partRefusals
      .get(target.kind === 'mint' ? session.input.name : target.assetId)
      ?.shift();
    if (scripted !== undefined) {
      this.#logAttempt(session.input, new Uint8Array(data), scripted.kind);
      return scripted;
    }
    if (sha256Bytes(data) !== sha256) return { kind: 'transient' };
    const range = uploadPartRange({ ...session.plan, size: session.input.size }, partNumber);
    if (range === undefined || range.end - range.start !== data.byteLength)
      return { kind: 'rejected' };
    session.parts.set(partNumber, new Uint8Array(data));
    session.expiresAt = Date.now() + FAKE_IDLE_EXPIRY_MS;
    return { kind: 'received' };
  }

  async uploadStatus(uploadId: string, options?: UploadCallOptions): Promise<UploadStatusOutcome> {
    this.#caller(options);
    this.calls.push(`status ${uploadId}`);
    if (this.unservedUploads.has('status')) return OLDER_WORKER.uploadStatus(uploadId);
    const upload = this.#live(uploadId);
    if (upload.kind !== 'live') return upload.outcome;
    if (upload.session.state === 'complete') return { kind: 'complete' };
    return { kind: 'open', received: [...upload.session.parts.keys()].sort((a, b) => a - b) };
  }

  async completeUpload(
    uploadId: string,
    options?: UploadCallOptions,
  ): Promise<UploadCompleteOutcome> {
    this.#caller(options);
    this.calls.push(`complete ${uploadId}`);
    if (this.unservedUploads.has('complete')) return OLDER_WORKER.completeUpload(uploadId);
    if (this.completeGate !== null) await this.completeGate(uploadId);
    const upload = this.#live(uploadId);
    if (upload.kind !== 'live') return upload.outcome;
    const { session } = upload;
    if (session.result !== null) return session.result;
    const missing = Array.from({ length: session.plan.partCount }, (_, i) => i + 1).filter(
      (partNumber) => !session.parts.has(partNumber),
    );
    if (missing.length > 0) return { kind: 'missing', parts: missing };
    const ordered = Array.from({ length: session.plan.partCount }, (_, i) =>
      session.parts.get(i + 1),
    ) as Uint8Array[];
    const data = new Uint8Array(ordered.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of ordered) {
      data.set(part, offset);
      offset += part.byteLength;
    }
    if (this.uploadGate !== null) await this.uploadGate({ name: session.input.name, bytes: data });
    const shas = ordered.map((part) => sha256Bytes(part));
    const digest: UploadDigest =
      session.plan.mode === 'single'
        ? { kind: 'sha256', value: sha256Bytes(data) }
        : await partsDigest(shas, session.plan.partSize);
    const reported: UploadDigest = this.corruptNextDigest
      ? { ...digest, value: 'f'.repeat(64) }
      : digest;
    this.corruptNextDigest = false;
    const etag = etagOf(reported);
    const { target } = session.input;
    let record: CloudRecord;
    if (target.kind === 'replace') {
      const current = this.records.get(target.assetId);
      if (current === undefined) return { kind: 'ended', reason: 'unknown' };
      if (current.etag !== target.ifMatch) {
        this.replaces.push({ assetId: target.assetId, outcome: 'stale' });
        return { kind: 'stale', currentEtag: current.etag };
      }
      current.bytes = data;
      current.sha256 = sha256Bytes(data);
      current.etag = etag;
      record = current;
      this.replaces.push({ assetId: target.assetId, outcome: 'replaced' });
    } else {
      record = this.seed(session.path, data);
      record.etag = etag;
      this.#logAttempt(session.input, data, 'stored', session.createdAt);
    }
    session.state = 'complete';
    session.result = {
      kind: 'completed',
      assetId: record.assetId,
      path: record.path,
      etag,
      digest: reported,
    };
    return session.result;
  }

  async endUpload(
    uploadId: string,
    mode: UploadEndMode,
    options?: UploadCallOptions,
  ): Promise<UploadEndOutcome> {
    this.#caller(options);
    this.calls.push(`end ${uploadId}`);
    if (this.unservedUploads.has('end')) return OLDER_WORKER.endUpload(uploadId, mode);
    if (this.endGate !== null) await this.endGate(uploadId);
    const scripted = this.#endAnswers.shift();
    if (scripted !== undefined) return scripted;
    const session = this.sessions.get(uploadId);
    if (session === undefined) return { kind: 'ended' };
    if (session.state === 'complete') return { kind: 'complete' };
    if (mode === 'abandon') {
      if (session.state === 'uploading') {
        session.state = 'incomplete';
        session.reason = 'abandoned';
      }
      return { kind: 'ended' };
    }
    if (session.state !== 'discarded') {
      session.state = 'discarded';
      session.reason = 'discarded';
      session.discardCause = 'uploader_discard';
    }
    return { kind: 'ended' };
  }

  async renamePath(fromPath: RelPath, toPath: RelPath): Promise<AssetRenameOutcome> {
    this.renames.push({ from: fromPath, to: toPath });
    const source = this.byPath(fromPath);
    if (source === null) return { kind: 'source-gone' };
    if (this.byPath(toPath) !== null) return { kind: 'name-taken' };
    source.path = toPath;
    return { kind: 'renamed' };
  }

  async rewriteAssetLinks(
    fromPath: RelPath,
    toPath: RelPath,
    documentPaths: readonly string[],
  ): Promise<AssetLinkRewriteOutcome> {
    this.calls.push(`rewrite ${fromPath} ${toPath}`);
    this.linkRewrites.push({ from: fromPath, to: toPath, documentPaths: [...documentPaths] });
    this.linkRewriteTimes.push(Date.now());
    const scripted = this.#rewriteAnswers.shift();
    if (scripted !== undefined) return scripted;
    if (
      !RewriteAssetLinksRequestSchema.safeParse({ fromPath, toPath, documentPaths: documentPaths })
        .success
    )
      return { kind: 'refused' };
    const rewritten: string[] = [];
    const skipped: RewriteAssetLinksSkippedDoc[] = [];
    for (const documentPath of [...new Set(documentPaths)].sort()) {
      const links = this.pages.get(documentPath);
      if (links === undefined) skipped.push({ path: documentPath, reason: 'not_found' });
      else if (this.conflictedPages.has(documentPath))
        skipped.push({ path: documentPath, reason: 'conflict' });
      else if (links.includes(fromPath)) {
        this.pages.set(
          documentPath,
          links.map((link) => (link === fromPath ? toPath : link)),
        );
        rewritten.push(documentPath);
      } else {
        skipped.push({
          path: documentPath,
          reason: links.includes(toPath) ? 'already_linked' : 'not_linked',
        });
      }
    }
    return { kind: 'answered', rewritten, skipped };
  }

  async removeAssetLinks(
    paths: readonly RelPath[],
    documentPaths: readonly string[],
  ): Promise<AssetLinkRemoveOutcome> {
    this.calls.push(`remove-links ${paths.join(' ')}`);
    this.linkRemovals.push({ paths: [...paths], documentPaths: [...documentPaths] });
    const scripted = this.#removalAnswers.shift();
    if (scripted !== undefined) return scripted;
    if (!RemoveAssetLinksRequestSchema.safeParse({ paths, documentPaths: documentPaths }).success)
      return { kind: 'refused' };
    const removed: string[] = [];
    const skipped: RewriteAssetLinksSkippedDoc[] = [];
    for (const documentPath of [...new Set(documentPaths)].sort()) {
      const links = this.pages.get(documentPath);
      if (links === undefined) skipped.push({ path: documentPath, reason: 'not_found' });
      else if (this.conflictedPages.has(documentPath))
        skipped.push({ path: documentPath, reason: 'conflict' });
      else if (links.some((link) => paths.includes(link as RelPath))) {
        this.pages.set(
          documentPath,
          links.filter((link) => !paths.includes(link as RelPath)),
        );
        removed.push(documentPath);
      } else skipped.push({ path: documentPath, reason: 'not_linked' });
    }
    return { kind: 'answered', removed, skipped };
  }

  async pageNames(pageIds: ReadonlySet<string>): Promise<PageNamesOutcome> {
    this.calls.push('page-names');
    this.pageListings.push(new Set(pageIds));
    const scripted = this.#pageNameAnswers.shift();
    if (scripted !== undefined) return scripted;
    const names = new Map<string, string>();
    for (const [documentPath, id] of this.pageIds) {
      if (this.pages.has(documentPath) && pageIds.has(id)) names.set(id, documentPath);
    }
    return { kind: 'listed', names, complete: true };
  }

  async deletePath(path: RelPath): Promise<AssetDeleteOutcome> {
    this.deletes.push(path);
    const record = this.byPath(path);
    if (record === null) return { kind: 'already-gone' };
    this.records.delete(record.assetId);
    return { kind: 'deleted' };
  }

  async uploadLimits(signal?: AbortSignal): Promise<AdvertisedUploadLimits> {
    await this.limitsGate?.(signal);
    if (this.limitsReadFails) return { kind: 'unavailable' };
    if (!this.advertisesLimits) return { kind: 'none' };
    const limits = normalizeUploadLimits(this.limits);
    return limits === null ? { kind: 'unavailable' } : { kind: 'advertised', limits };
  }

  byPath(path: string): CloudRecord | null {
    return [...this.records.values()].find((record) => cloudEquivalent(record.path, path)) ?? null;
  }

  #created(upload: FakeUpload): UploadCreateOutcome {
    return {
      kind: 'created',
      plan: upload.plan,
      path: upload.path,
      maxConcurrentParts: this.limits.maxConcurrentParts,
    };
  }

  #live(uploadId: string):
    | { readonly kind: 'live'; readonly session: FakeUpload }
    | {
        readonly kind: 'ended';
        readonly outcome: UploadEnded;
      } {
    const session = this.sessions.get(uploadId);
    if (session === undefined)
      return { kind: 'ended', outcome: { kind: 'ended', reason: 'unknown' } };
    if (session.state === 'uploading' && Date.now() > session.expiresAt) {
      session.state = 'incomplete';
      session.reason = 'expired';
    }
    if (session.state === 'discarded') {
      const reason = session.reason ?? 'discarded';
      return {
        kind: 'ended',
        outcome:
          reason !== 'discarded' || session.discardCause === null
            ? { kind: 'ended', reason }
            : { kind: 'ended', reason, discardCause: session.discardCause },
      };
    }
    if (session.state === 'incomplete')
      return { kind: 'ended', outcome: { kind: 'ended', reason: session.reason ?? 'unknown' } };
    return { kind: 'live', session };
  }

  #logAttempt(
    input: UploadCreateInput,
    data: Uint8Array,
    outcome: string,
    at: number = Date.now(),
  ): void {
    const { target } = input;
    if (target.kind === 'replace') {
      this.replaces.push({ assetId: target.assetId, outcome });
      return;
    }
    this.uploads.push({ name: input.name, folder: target.folder, bytes: data, at, outcome });
  }

  #record(assetId: AssetId): CloudRecord {
    const record = this.records.get(assetId);
    if (record === undefined) throw new Error('fake cloud: no such record');
    return record;
  }

  #take(key: string): Refusal | null {
    const queue = this.#refusals.get(key);
    const next = queue?.shift();
    return next ?? null;
  }

  #freePath(wanted: string): string {
    const taken = (candidate: string): boolean =>
      this.byPath(candidate) !== null ||
      [...this.sessions.values()].some(
        (upload) =>
          (upload.state === 'uploading' || upload.state === 'incomplete') &&
          upload.input.target.kind === 'mint' &&
          cloudEquivalent(upload.path, candidate),
      );
    if (!taken(wanted)) return wanted;
    const dot = wanted.lastIndexOf('.');
    const stem = dot > 0 ? wanted.slice(0, dot) : wanted;
    const ext = dot > 0 ? wanted.slice(dot) : '';
    for (let n = 1; ; n++) {
      const candidate = `${stem}-${n}${ext}`;
      if (!taken(candidate)) return candidate;
    }
  }
}

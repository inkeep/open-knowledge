import { createHash, randomUUID } from 'node:crypto';
import {
  type BrainReadInputs,
  type BrainReadOutputs,
  type BrainReadVersion,
  type DocumentTextEvent,
  type DocumentTextResult,
  FindDocumentsPossiblyContainingTextInputSchema,
  GetDocumentMetadataInputSchema,
  ListBrainEntriesInputSchema,
  ReadDocumentTextsInputSchema,
  StreamDocumentTextsInputSchema,
} from '@inkeep/openknowledge-core/brain-reads';
import { ORPCError } from '@orpc/server';
import { type BrainReadStore, BrainReadStoreError } from './store.ts';

export type BrainReadServiceOptions = {
  authorize(): Promise<void>;
  now?: () => number;
  lifetimeMs?: number;
  maxReadBytes?: number;
  maxDocumentBytes?: number;
  maxResponseBytes?: number;
  maxReturnedBytes?: number;
  chunkBytes?: number;
  maxEntries?: number;
  maxTokens?: number;
  maxRetainedBytes?: number;
  maxPendingRequests?: number;
  maxConcurrentRequests?: number;
  maxRequestBytes?: number;
};
export type BrainReadCallOptions = { signal?: AbortSignal };
type RequestResponseOperation = Exclude<keyof BrainReadInputs, 'streamDocumentTexts'>;
export type BrainReadService = {
  [K in RequestResponseOperation]: (
    input: BrainReadInputs[K],
    options?: BrainReadCallOptions,
  ) => Promise<BrainReadOutputs[K]>;
} & {
  streamDocumentTexts(
    input: BrainReadInputs['streamDocumentTexts'],
    options?: BrainReadCallOptions,
  ): Promise<AsyncGenerator<DocumentTextEvent, void, undefined>>;
};

function utf8Boundary(bytes: Buffer, start: number, end: number): number {
  while (end < bytes.length && end > start) {
    const byte = bytes[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end--;
  }
  return end;
}

type TextSnapshot = {
  documentId: string;
  source: 'persisted' | 'mirror';
  version: BrainReadVersion;
  bytes: Buffer;
  sha256: string;
};
type DocumentTextRequest = ReturnType<
  typeof ReadDocumentTextsInputSchema.parse
>['documents'][number];
type PreparedText = { snapshot: TextSnapshot } | Exclude<DocumentTextResult, { status: 'ok' }>;
type Cursor =
  | { kind: 'list'; query: string; revision: string; offset: number }
  | { kind: 'candidates'; query: string; revision: string; offset: number; documentIds: string[] };

export function createBrainReadService(
  store: BrainReadStore,
  options: BrainReadServiceOptions,
): { service: BrainReadService; close(): void } {
  const lifetime = new AbortController();
  const maxReadBytes = options.maxReadBytes ?? 64 * 1024 * 1024;
  const maxDocumentBytes = options.maxDocumentBytes ?? 4 * 1024 * 1024;
  const maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024;
  const limits = {
    lifetimeMs: options.lifetimeMs ?? 60_000,
    maxReadBytes,
    maxDocumentBytes,
    maxResponseBytes,
    maxReturnedBytes: options.maxReturnedBytes ?? Math.max(2 * maxReadBytes, 64 * 1024 * 1024),
    chunkBytes: options.chunkBytes ?? Math.min(maxResponseBytes, maxDocumentBytes),
    maxEntries: options.maxEntries ?? 10_000,
    maxTokens: options.maxTokens ?? 2_000,
    maxRetainedBytes: options.maxRetainedBytes ?? 64 * 1024 * 1024,
    maxPendingRequests: options.maxPendingRequests ?? 32,
    maxConcurrentRequests: options.maxConcurrentRequests ?? 4,
    maxRequestBytes: options.maxRequestBytes ?? 64 * 1024,
  };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new TypeError(`${name} must be a positive safe integer.`);
  }
  if (
    limits.chunkBytes < 4 ||
    limits.chunkBytes > limits.maxDocumentBytes ||
    limits.maxDocumentBytes > limits.maxReadBytes
  ) {
    throw new TypeError(
      'Read limits must satisfy 4 <= chunkBytes <= maxDocumentBytes <= maxReadBytes.',
    );
  }
  const now = options.now ?? Date.now;
  const started = now();
  if (!Number.isFinite(started) || !Number.isFinite(started + limits.lifetimeMs))
    throw new TypeError('The lifetime clock must be finite.');
  const deadline = started + limits.lifetimeMs;
  const cursors = new Map<string, Cursor>();
  let closed = false;
  let acquiredBytes = 0;
  let returnedBytes = 0;
  let retainedBytes = 0;
  let pendingRequests = 0;
  let runningRequests = 0;
  const waitingRequests: (() => void)[] = [];
  function close() {
    closed = true;
    lifetime.abort();
    cursors.clear();
    retainedBytes = 0;
  }
  function check(call?: BrainReadCallOptions) {
    if (closed || call?.signal?.aborted || !Number.isFinite(now()) || now() >= deadline) {
      close();
      throw new ORPCError('PRECONDITION_FAILED', {
        message: 'The project read lifetime is no longer active.',
      });
    }
  }
  async function enter(call?: BrainReadCallOptions) {
    check(call);
    try {
      await options.authorize();
    } catch (error) {
      close();
      throw error;
    }
    check(call);
  }
  function exhausted(message: string): never {
    throw new ORPCError('RESOURCE_EXHAUSTED', { message });
  }
  function precondition(message: string): never {
    throw new ORPCError('PRECONDITION_FAILED', { message });
  }
  function parse<T>(
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
    value: unknown,
  ): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success)
      throw new ORPCError('BAD_REQUEST', { message: 'Invalid project read request.' });
    return parsed.data;
  }
  function response<T>(value: T): T {
    const sizeBytes = Buffer.byteLength(JSON.stringify(value));
    if (sizeBytes > limits.maxResponseBytes)
      exhausted('The response exceeds the project read byte limit.');
    if (sizeBytes > limits.maxReturnedBytes - returnedBytes)
      exhausted('The project read return budget was reached.');
    returnedBytes += sizeBytes;
    return value;
  }
  function cursorBytes(cursor: Cursor): number {
    return 36 + Buffer.byteLength(JSON.stringify(cursor));
  }
  function consume(token: string) {
    const cursor = cursors.get(token);
    if (cursor) retainedBytes -= cursorBytes(cursor);
    cursors.delete(token);
  }
  function retain(cursor: Cursor, additions: Map<string, Cursor>): string {
    if (cursors.size + additions.size >= limits.maxTokens)
      exhausted('The continuation token limit was reached.');
    let reservedBytes = 0;
    for (const value of additions.values()) reservedBytes += cursorBytes(value);
    if (cursorBytes(cursor) > limits.maxRetainedBytes - retainedBytes - reservedBytes)
      exhausted('The project read retained state limit was reached.');
    const token = randomUUID();
    additions.set(token, cursor);
    return token;
  }
  function commit(additions: Map<string, Cursor>) {
    if (cursors.size + additions.size > limits.maxTokens)
      exhausted('The continuation token limit was reached.');
    let addedBytes = 0;
    for (const cursor of additions.values()) addedBytes += cursorBytes(cursor);
    if (addedBytes > limits.maxRetainedBytes - retainedBytes)
      exhausted('The project read retained state limit was reached.');
    for (const [token, cursor] of additions) {
      cursors.set(token, cursor);
      retainedBytes += cursorBytes(cursor);
    }
  }
  function lookup(token: string): Cursor {
    const cursor = cursors.get(token);
    if (!cursor) precondition('The continuation token is unknown or was already consumed.');
    return cursor;
  }
  async function storage<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof BrainReadStoreError) {
        throw new ORPCError(error.code, { message: error.message, cause: error });
      }
      throw error;
    }
  }
  async function catalog(call?: BrainReadCallOptions) {
    const value = await storage(() => store.catalog());
    check(call);
    if (value.entries.length > limits.maxEntries) exhausted('The brain entry limit was reached.');
    return {
      revision: value.revision,
      entries: [...value.entries].sort((a, b) => {
        const left = `${a.path}\0${a.kind}`;
        const right = `${b.path}\0${b.kind}`;
        return left < right ? -1 : left > right ? 1 : 0;
      }),
    };
  }
  async function prefetch(documents: readonly { documentId: string }[]) {
    return (
      (await storage(async () =>
        store.prefetch?.(documents.map((request) => request.documentId)),
      )) ?? store
    );
  }
  async function prepareDocument(
    reader: Pick<BrainReadStore, 'read'>,
    request: DocumentTextRequest,
    call: BrainReadCallOptions | undefined,
  ): Promise<PreparedText> {
    let source = request.source === 'mirror-or-persisted' ? ('mirror' as const) : request.source;
    let row = await storage(() => reader.read({ ...request, source }));
    check(call);
    if (request.source === 'mirror-or-persisted' && row.status === 'mirror-unavailable') {
      source = 'persisted';
      row = await storage(() => reader.read({ documentId: request.documentId, source }));
    }
    await enter(call);
    if (row.status !== 'ok') {
      return { ...row, documentId: request.documentId };
    }
    const sizeBytes = Buffer.byteLength(row.text);
    if (sizeBytes > limits.maxDocumentBytes)
      exhausted('The document exceeds the project read byte limit.');
    if (sizeBytes > limits.maxReadBytes - acquiredBytes)
      exhausted('The project read acquisition budget was reached.');
    acquiredBytes += sizeBytes;
    if (request.maxBytes !== undefined && sizeBytes > request.maxBytes) {
      return {
        status: 'too-large',
        documentId: request.documentId,
        totalBytes: sizeBytes,
      };
    }
    const snapshot: TextSnapshot = {
      documentId: request.documentId,
      source,
      version: { ...row.version },
      bytes: Buffer.from(row.text),
      sha256: createHash('sha256').update(row.text, 'utf8').digest('hex'),
    };
    return { snapshot };
  }

  const engine: Omit<BrainReadService, 'streamDocumentTexts'> = {
    async listProjectEntries(raw, call) {
      await enter(call);
      const input = parse(ListBrainEntriesInputSchema, raw);
      const query = JSON.stringify({
        folderId: input.folderId,
        recursive: input.recursive,
        limit: input.limit,
      });
      const previous = input.cursor === undefined ? undefined : lookup(input.cursor);
      if (previous && (previous.kind !== 'list' || previous.query !== query))
        precondition('The listing cursor does not match this query.');
      if (input.cursor !== undefined) consume(input.cursor);
      const current = await catalog(call);
      if (previous && previous.revision !== current.revision)
        precondition('The brain listing changed. Restart from the first page.');
      let prefix = '';
      if (input.folderId !== undefined) {
        const folder = current.entries.find(
          (entry) => entry.kind === 'folder' && entry.folderId === input.folderId,
        );
        if (!folder) precondition('The requested folder no longer exists.');
        prefix = `${folder.path}/`;
      }
      const entries = current.entries.filter(
        (entry) =>
          entry.path.startsWith(prefix) &&
          entry.path !== prefix.slice(0, -1) &&
          (input.recursive || !entry.path.slice(prefix.length).includes('/')),
      );
      const offset = previous?.offset ?? 0;
      const page = entries.slice(offset, offset + input.limit);
      const additions = new Map<string, Cursor>();
      const nextCursor =
        offset + page.length < entries.length
          ? retain(
              { kind: 'list', query, revision: current.revision, offset: offset + page.length },
              additions,
            )
          : null;
      const output = response({ entries: page, revision: current.revision, nextCursor });
      commit(additions);
      return output;
    },
    async readDocumentTexts(raw, call) {
      await enter(call);
      const input = parse(ReadDocumentTextsInputSchema, raw);
      const reader = await prefetch(input.documents);
      check(call);
      const documents: DocumentTextResult[] = [];
      let preparedBytes = 0;
      for (const request of input.documents) {
        const prepared = await prepareDocument(reader, request, call);
        if (!('snapshot' in prepared)) {
          documents.push(prepared);
          continue;
        }
        const { snapshot } = prepared;
        preparedBytes += snapshot.bytes.length;
        if (preparedBytes >= limits.maxResponseBytes)
          exhausted('The response exceeds the project read byte limit.');
        documents.push({
          status: 'ok',
          documentId: snapshot.documentId,
          source: snapshot.source,
          version: snapshot.version,
          text: snapshot.bytes.toString('utf8'),
          totalBytes: snapshot.bytes.length,
          sha256: snapshot.sha256,
        });
      }
      return response({ documents });
    },
    async getDocumentMetadata(raw, call) {
      await enter(call);
      const input = parse(GetDocumentMetadataInputSchema, raw);
      const documents = await storage(() => store.metadata(input.documentIds));
      check(call);
      return response({ documents });
    },
    async findDocumentsPossiblyContainingText(raw, call) {
      await enter(call);
      const input = parse(FindDocumentsPossiblyContainingTextInputSchema, raw);
      const query = JSON.stringify({ texts: input.texts, limit: input.limit });
      const previous = input.cursor === undefined ? undefined : lookup(input.cursor);
      if (previous && (previous.kind !== 'candidates' || previous.query !== query))
        precondition('The candidate cursor does not match this query.');
      if (input.cursor !== undefined) consume(input.cursor);
      const current = await catalog(call);
      if (previous && previous.revision !== current.revision)
        precondition('The brain changed. Restart the candidate scan.');
      const candidates =
        previous ??
        (await storage(() =>
          store.candidates({
            texts: input.texts,
            revision: current.revision,
            documentIds: current.entries.flatMap((entry) =>
              entry.kind === 'document' ? [entry.documentId] : [],
            ),
          }),
        ));
      check(call);
      if (candidates.revision !== current.revision)
        precondition('The brain changed during the candidate scan.');
      if ('coverage' in candidates && candidates.coverage === 'incomplete')
        return response({
          documentIds: [],
          revision: current.revision,
          coverage: 'incomplete' as const,
          nextCursor: null,
        });
      if (candidates.documentIds.length > limits.maxEntries)
        exhausted('The candidate limit was reached.');
      const offset = previous?.offset ?? 0;
      const documentIds = candidates.documentIds.slice(offset, offset + input.limit);
      const additions = new Map<string, Cursor>();
      const nextCursor =
        offset + documentIds.length < candidates.documentIds.length
          ? retain(
              {
                kind: 'candidates',
                query,
                revision: current.revision,
                offset: offset + documentIds.length,
                documentIds: [...candidates.documentIds],
              },
              additions,
            )
          : null;
      const output = response({
        documentIds,
        revision: current.revision,
        coverage: 'complete' as const,
        nextCursor,
      });
      commit(additions);
      return output;
    },
  };
  function queued(call: BrainReadCallOptions | undefined) {
    const signal = AbortSignal.any([lifetime.signal, ...(call?.signal ? [call.signal] : [])]);
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener('abort', abandon);
        resolve();
      };
      const abandon = () => {
        const index = waitingRequests.indexOf(wake);
        if (index !== -1) waitingRequests.splice(index, 1);
        pendingRequests--;
        reject(
          new ORPCError('PRECONDITION_FAILED', {
            message: 'The project read lifetime is no longer active.',
          }),
        );
      };
      waitingRequests.push(wake);
      if (signal.aborted) abandon();
      else signal.addEventListener('abort', abandon, { once: true });
    });
  }
  async function admit(input: object, call: BrainReadCallOptions | undefined) {
    check(call);
    let requestBytes: number;
    try {
      requestBytes = Buffer.byteLength(JSON.stringify(input));
    } catch {
      throw new ORPCError('BAD_REQUEST', {
        message: 'The project read request must be JSON serializable.',
      });
    }
    if (requestBytes > limits.maxRequestBytes)
      exhausted('The project read request byte limit was reached.');
    if (pendingRequests >= limits.maxPendingRequests)
      exhausted('The project read pending request limit was reached.');
    pendingRequests++;
    if (runningRequests >= limits.maxConcurrentRequests) await queued(call);
    else runningRequests++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waitingRequests.shift();
      if (next) next();
      else runningRequests--;
      pendingRequests--;
    };
  }
  async function run<T>(
    input: object,
    call: BrainReadCallOptions | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const release = await admit(input, call);
    try {
      check(call);
      return await operation();
    } finally {
      release();
    }
  }
  async function streamDocumentTexts(
    raw: BrainReadInputs['streamDocumentTexts'],
    call?: BrainReadCallOptions,
  ): Promise<AsyncGenerator<DocumentTextEvent, void, undefined>> {
    const release = await admit(raw, call);
    let input: ReturnType<typeof StreamDocumentTextsInputSchema.parse>;
    try {
      await enter(call);
      input = parse(StreamDocumentTextsInputSchema, raw);
    } catch (error) {
      release();
      throw error;
    }
    const pieceBytes = Math.max(
      4,
      Math.min(limits.chunkBytes, Math.floor(limits.maxResponseBytes / 8)),
    );
    let started = false;
    const events = (async function* () {
      started = true;
      try {
        const reader = await prefetch(input.documents);
        check(call);
        for (const request of input.documents) {
          const prepared = await prepareDocument(reader, request, call);
          if (!('snapshot' in prepared)) {
            yield response<DocumentTextEvent>({ kind: 'result', document: prepared });
            continue;
          }
          const { snapshot } = prepared;
          yield response<DocumentTextEvent>({
            kind: 'begin',
            documentId: snapshot.documentId,
            source: snapshot.source,
            version: snapshot.version,
            totalBytes: snapshot.bytes.length,
          });
          for (let offset = 0; offset < snapshot.bytes.length; ) {
            check(call);
            const end = utf8Boundary(
              snapshot.bytes,
              offset,
              Math.min(offset + pieceBytes, snapshot.bytes.length),
            );
            if (end === offset) exhausted('The response cannot fit a document text code point.');
            yield response<DocumentTextEvent>({
              kind: 'chunk',
              documentId: snapshot.documentId,
              offsetBytes: offset,
              text: snapshot.bytes.subarray(offset, end).toString('utf8'),
            });
            offset = end;
          }
          yield response<DocumentTextEvent>({
            kind: 'end',
            documentId: snapshot.documentId,
            totalBytes: snapshot.bytes.length,
            sha256: snapshot.sha256,
          });
        }
      } finally {
        release();
      }
    })();
    const finish = events.return.bind(events);
    const fail = events.throw.bind(events);
    events.return = (value) => {
      if (!started) release();
      return finish(value);
    };
    events.throw = (error) => {
      if (!started) release();
      return fail(error);
    };
    return events;
  }
  const service: BrainReadService = {
    listProjectEntries: (input, call) =>
      run(input, call, () => engine.listProjectEntries(input, call)),
    readDocumentTexts: (input, call) =>
      run(input, call, () => engine.readDocumentTexts(input, call)),
    getDocumentMetadata: (input, call) =>
      run(input, call, () => engine.getDocumentMetadata(input, call)),
    findDocumentsPossiblyContainingText: (input, call) =>
      run(input, call, () => engine.findDocumentsPossiblyContainingText(input, call)),
    streamDocumentTexts,
  };
  return { service, close };
}

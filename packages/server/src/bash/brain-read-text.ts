import {
  type BrainReadClient,
  type BrainReadInputs,
  createCompleteBrainReadClient,
  type DocumentTextResult,
  FindDocumentsPossiblyContainingTextInputSchema,
  MAX_DOCUMENTS_PER_TEXT_READ,
  streamDocumentTexts,
} from '@inkeep/openknowledge-core/brain-reads';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { ORPCError } from '@orpc/server';
import { stringBytes } from '../brain-reads/cached-text-copy.ts';
import type { DocId } from '../storage/doc-id.ts';
import type { StoredHeadVersion, StoredTextAt } from '../storage/providers.ts';
import type { BrainCommandInput } from './brain-shell.ts';

const MAX_QUEUED_TEXT_READS = 5_000;
const RECALLED_TEXT_BYTES = 16 * 1024 * 1024;

type TextAtVersion = { readonly content: string; readonly version: StoredHeadVersion };

export type RecalledTexts = {
  remember(name: DocumentPath, text: TextAtVersion): void;
  recall(name: DocumentPath, version: StoredHeadVersion): TextAtVersion | undefined;
};

export function recalledTexts(maxBytes = RECALLED_TEXT_BYTES): RecalledTexts {
  const texts = new Map<DocumentPath, TextAtVersion>();
  let bytes = 0;
  return {
    remember(name, text) {
      const size = stringBytes(text.content);
      if (texts.has(name) || bytes + size > maxBytes) return;
      texts.set(name, text);
      bytes += size;
    },
    recall(name, version) {
      const text = texts.get(name);
      return text?.version.epoch === version.epoch && text.version.seq === version.seq
        ? text
        : undefined;
    },
  };
}

function storedText(row: DocumentTextResult | undefined) {
  if (row === undefined) return { kind: 'absent' } as const;
  switch (row.status) {
    case 'ok':
      return { kind: 'text', content: row.text, version: row.version } as const;
    case 'version-unavailable':
      return { kind: 'version-unavailable' } as const;
    case 'too-large':
    case 'not-found':
    case 'mirror-unavailable':
      return { kind: 'absent' } as const;
    default:
      return row satisfies never;
  }
}

export function withBrainReadTexts(
  store: BrainCommandInput['store'],
  client: BrainReadClient,
  signal: AbortSignal,
  options: { readonly maxBatchDocuments?: number; readonly recalled?: RecalledTexts } = {},
): BrainCommandInput['store'] {
  const maxBatchDocuments = options.maxBatchDocuments ?? 8;
  if (
    !Number.isSafeInteger(maxBatchDocuments) ||
    maxBatchDocuments < 1 ||
    maxBatchDocuments > MAX_DOCUMENTS_PER_TEXT_READ
  )
    throw new RangeError(
      `The document batch size must be between 1 and ${MAX_DOCUMENTS_PER_TEXT_READ}.`,
    );
  const reads = createCompleteBrainReadClient(client);
  let documentIds: Map<DocumentPath, DocId> | undefined;
  function catalogByName() {
    if (documentIds) return documentIds;
    const index = new Map<DocumentPath, DocId>();
    for (const { path, id } of store.registry.catalogSnapshot()) index.set(path, id);
    documentIds = index;
    return index;
  }
  type Selector = Extract<
    BrainReadInputs['readDocumentTexts'],
    { documents: unknown }
  >['documents'][number];
  const pending: {
    request: Selector;
    resolve(value: DocumentTextResult | undefined): void;
    reject(error: unknown): void;
  }[] = [];
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function flush() {
    if (active) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    active = true;
    try {
      while (pending.length > 0) {
        const batch = pending.splice(0, maxBatchDocuments);
        let delivered = 0;
        try {
          signal.throwIfAborted();
          for await (const document of streamDocumentTexts(
            reads,
            { documents: batch.map((entry) => entry.request) },
            { signal },
          )) {
            batch[delivered]?.resolve(document);
            delivered++;
          }
          for (const entry of batch.slice(delivered))
            entry.reject(
              new ORPCError('BAD_GATEWAY', {
                message: 'The project read ended before every document arrived.',
              }),
            );
        } catch (error) {
          for (const entry of batch.slice(delivered)) entry.reject(error);
        }
      }
    } finally {
      active = false;
    }
  }
  async function text(
    name: DocumentPath,
    source: 'mirror' | 'persisted',
    version?: StoredHeadVersion,
  ) {
    const row = await unrecalledText(name, source, version);
    if (row?.status === 'ok')
      options.recalled?.remember(name, { content: row.text, version: row.version });
    return row;
  }
  async function unrecalledText(
    name: DocumentPath,
    source: 'mirror' | 'persisted',
    version?: StoredHeadVersion,
  ) {
    const documentId = catalogByName().get(name);
    if (documentId === undefined) return undefined;
    signal.throwIfAborted();
    const request: Selector =
      source === 'mirror'
        ? { documentId, source: 'mirror-or-persisted' }
        : { documentId, source, ...(version === undefined ? {} : { version }) };
    if (version !== undefined)
      return (await reads.readDocumentTexts({ documents: [request] }, { signal })).documents[0];
    if (pending.length >= MAX_QUEUED_TEXT_READS)
      throw new ORPCError('RESOURCE_EXHAUSTED', { message: 'The shell read queue is full.' });
    return new Promise<DocumentTextResult | undefined>((resolve, reject) => {
      pending.push({ request, resolve, reject });
      if (pending.length >= maxBatchDocuments) void flush();
      else if (!active && timer === undefined)
        timer = setTimeout(() => {
          void flush();
        }, 0);
    });
  }
  return {
    ...store,
    corpus: {
      ...store.corpus,
      async mirroredHeadsMentioning(texts) {
        if (!FindDocumentsPossiblyContainingTextInputSchema.safeParse({ texts }).success)
          return undefined;
        const ids = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await reads.findDocumentsPossiblyContainingText(
            { texts: [...texts], limit: 200, ...(cursor ? { cursor } : {}) },
            { signal },
          );
          if (page.coverage !== 'complete') return undefined;
          for (const id of page.documentIds) ids.add(id);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        const matches = new Map<DocumentPath, boolean>();
        for (const [name, id] of catalogByName()) matches.set(name, ids.has(id));
        return matches;
      },
      async readMirroredHead(name) {
        const row = storedText(await text(name, 'mirror'));
        return row.kind === 'text'
          ? { ok: true, content: row.content, version: row.version }
          : { ok: false, reason: 'not-mirrored' };
      },
    },
    ledger: {
      ...store.ledger,
      async readStoredHead(name) {
        const row = storedText(await text(name, 'persisted'));
        return row.kind === 'text'
          ? { ok: true, content: row.content, version: row.version }
          : { ok: false, reason: 'not-found' };
      },
      async readStoredTextAt(name, version): Promise<StoredTextAt> {
        const recalled =
          version === undefined ? undefined : options.recalled?.recall(name, version);
        if (recalled !== undefined) return { ok: true, ...recalled };
        const row = storedText(await text(name, 'persisted', version));
        if (row.kind === 'text') return { ok: true, content: row.content, version: row.version };
        if (row.kind === 'version-unavailable')
          return { ok: false, reason: 'version-unreadable', cause: 'gap' };
        return { ok: false, reason: 'not-found' };
      },
    },
  };
}

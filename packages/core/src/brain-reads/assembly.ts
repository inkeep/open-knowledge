import { ORPCError } from '@orpc/client';
import type { BrainReadClient, DocumentTextEvent } from './contract.ts';

const completeClients = new WeakMap<
  BrainReadClient,
  { readonly raw: BrainReadClient; readonly maxAssembledBytes: number }
>();

type DocumentTextsRequest = Parameters<BrainReadClient['readDocumentTexts']>[0];
type ReadDocumentTextsCall = Parameters<BrainReadClient['readDocumentTexts']>[1];
type DocumentText = Awaited<ReturnType<BrainReadClient['readDocumentTexts']>>['documents'][number];

function assemblyLimit(maxAssembledBytes: number): number {
  if (!Number.isSafeInteger(maxAssembledBytes) || maxAssembledBytes < 1)
    throw new TypeError('The client assembly limit must be a positive safe integer.');
  return maxAssembledBytes;
}

export function rawBrainReadClient(client: BrainReadClient): BrainReadClient {
  return completeClients.get(client)?.raw ?? client;
}

type DocumentTextRequest = DocumentTextsRequest['documents'][number];
type ReadableDocument = Pick<Extract<DocumentText, { status: 'ok' }>, 'source' | 'version'>;

function badGateway(message: string): never {
  throw new ORPCError('BAD_GATEWAY', { message });
}

function servesRequest(requested: DocumentTextRequest, document: ReadableDocument): boolean {
  return (
    (requested.source === 'mirror-or-persisted' ||
      document.source === (requested.source ?? 'persisted')) &&
    !(
      'version' in requested &&
      requested.version !== undefined &&
      (document.version.epoch !== requested.version.epoch ||
        document.version.seq !== requested.version.seq)
    )
  );
}

function checkAssemblySize(
  requested: DocumentTextRequest,
  totalBytes: number,
  remainingBytes: number,
): void {
  if (
    totalBytes > remainingBytes ||
    (requested.maxBytes !== undefined && totalBytes > requested.maxBytes)
  )
    throw new ORPCError('RESOURCE_EXHAUSTED', {
      message: 'The document exceeds the client assembly limit.',
    });
}

async function verifiedText(parts: string[], totalBytes: number, sha256: string) {
  const text = parts.join('');
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength !== totalBytes) badGateway('The project read document is incomplete.');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  if (actual !== sha256) badGateway('The project read document failed its integrity check.');
  return text;
}

async function* streamedDocumentTexts(
  raw: BrainReadClient,
  input: DocumentTextsRequest,
  call: ReadDocumentTextsCall,
  maxAssembledBytes: number,
): AsyncGenerator<DocumentText, void, undefined> {
  const iterator = (await raw.streamDocumentTexts(input, call))[Symbol.asyncIterator]();
  const next = async (): Promise<DocumentTextEvent | undefined> => {
    const step = await iterator.next();
    return step.done ? undefined : step.value;
  };
  let assembled = 0;
  try {
    for (const requested of input.documents) {
      call?.signal?.throwIfAborted();
      const first = await next();
      if (first?.kind === 'result') {
        const { document } = first;
        if (document.documentId !== requested.documentId)
          badGateway('The streamed project read does not match the requested documents.');
        yield document;
        continue;
      }
      if (first?.kind !== 'begin' || first.documentId !== requested.documentId)
        badGateway('The streamed project read does not match the requested documents.');
      if (!servesRequest(requested, first))
        badGateway('The project read response does not match the requested source or version.');
      checkAssemblySize(requested, first.totalBytes, maxAssembledBytes - assembled);
      const parts: string[] = [];
      let bytes = 0;
      for (;;) {
        const event = await next();
        if (event?.kind === 'chunk' && event.documentId === first.documentId) {
          const added = new TextEncoder().encode(event.text).byteLength;
          if (event.offsetBytes !== bytes || bytes + added > first.totalBytes)
            badGateway('The streamed project read made invalid progress.');
          parts.push(event.text);
          bytes += added;
          continue;
        }
        if (
          event?.kind !== 'end' ||
          event.documentId !== first.documentId ||
          event.totalBytes !== first.totalBytes
        )
          badGateway('The streamed project read does not match its document.');
        const text = await verifiedText(parts, first.totalBytes, event.sha256);
        assembled += bytes;
        call?.signal?.throwIfAborted();
        yield {
          status: 'ok',
          documentId: first.documentId,
          source: first.source,
          version: first.version,
          text,
          totalBytes: first.totalBytes,
          sha256: event.sha256,
        };
        break;
      }
    }
    if ((await next()) !== undefined)
      badGateway('The streamed project read sent more documents than were requested.');
  } finally {
    await iterator.return?.();
  }
}

export async function* streamDocumentTexts(
  client: BrainReadClient,
  input: DocumentTextsRequest,
  call?: ReadDocumentTextsCall,
  options: { readonly maxAssembledBytes?: number } = {},
): AsyncGenerator<DocumentText, void, undefined> {
  const complete = completeClients.get(client);
  const maxAssembledBytes = assemblyLimit(
    options.maxAssembledBytes ?? complete?.maxAssembledBytes ?? 64 * 1024 * 1024,
  );
  yield* streamedDocumentTexts(complete?.raw ?? client, input, call, maxAssembledBytes);
}

export function createCompleteBrainReadClient(
  client: BrainReadClient,
  options: { readonly maxAssembledBytes?: number } = {},
): BrainReadClient {
  const maxAssembledBytes = assemblyLimit(options.maxAssembledBytes ?? 64 * 1024 * 1024);
  const existing = completeClients.get(client);
  if (existing !== undefined && existing.maxAssembledBytes <= maxAssembledBytes) return client;
  const raw = existing?.raw ?? client;
  const readDocumentTexts: BrainReadClient['readDocumentTexts'] = async (input, call) => {
    const documents: DocumentText[] = [];
    for await (const document of streamDocumentTexts(raw, input, call, { maxAssembledBytes }))
      documents.push(document);
    return { documents };
  };
  const complete: BrainReadClient = {
    listProjectEntries: raw.listProjectEntries,
    getDocumentMetadata: raw.getDocumentMetadata,
    findDocumentsPossiblyContainingText: raw.findDocumentsPossiblyContainingText,
    streamDocumentTexts: raw.streamDocumentTexts,
    readDocumentTexts,
  };
  completeClients.set(complete, { raw, maxAssembledBytes });
  return complete;
}

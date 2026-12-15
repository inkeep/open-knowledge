import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { filePathToDocName } from '@/lib/doc-hash';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';

const documentIds = new Map<string, string>();
const documentNames = new Map<string, string>();

export function documentIdOf(docName: string): string {
  const held = documentIds.get(docName);
  if (held !== undefined) return held;
  const minted = generateResourceId('document');
  documentIds.set(docName, minted);
  documentNames.set(minted, docName);
  return minted;
}

export function documentMetadata(path: string) {
  const docName = filePathToDocName(path);
  return {
    kind: 'document',
    id: documentIdOf(docName),
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
    path,
    title: docName.slice(docName.lastIndexOf('/') + 1),
    documentType: docName === path ? 'text' : 'markdown',
    size: 0,
    version: 'e1.1',
    executable: false,
    createdAt: '2026-10-07T00:00:00.000Z',
    updatedAt: '2026-10-07T00:00:00.000Z',
  } as const;
}

export function documentMetadataAnswer(input: RequestInfo | URL): Response | null {
  if (brainApiRoute(input) !== 'documents/lookup') return null;
  const path = brainApiQuery(input).get('path');
  if (path === null) return null;
  return Response.json(documentMetadata(path));
}

export function documentContent(path: string, content: string | undefined) {
  const document = documentMetadata(path);
  return { document, content, etag: `"sha256-${document.id}"` };
}

const HEADINGS_ROUTE = /^documents\/([^/]+)\/headings$/;

export function headingsDocName(input: RequestInfo | URL): string | null {
  const match = HEADINGS_ROUTE.exec(brainApiRoute(input) ?? '');
  if (match === null) return null;
  return documentNames.get(decodeURIComponent(match[1] ?? '')) ?? null;
}

export function documentHeadingsAnswer(
  docName: string,
  items: readonly unknown[],
  nextCursor: string | null = null,
): Response {
  return Response.json({ document: documentMetadata(`${docName}.md`), items, nextCursor });
}

export type DocumentVersionsRequest =
  | { readonly kind: 'list'; readonly docName: string; readonly query: URLSearchParams }
  | { readonly kind: 'get'; readonly docName: string; readonly version: string }
  | { readonly kind: 'restore'; readonly docName: string; readonly version: string };

const VERSIONS_ROUTE = /^documents\/([^/]+)\/versions(?:\/([^/]+)(\/restore)?)?$/;

export function documentVersionsRequest(input: RequestInfo | URL): DocumentVersionsRequest | null {
  const match = VERSIONS_ROUTE.exec(brainApiRoute(input) ?? '');
  if (match === null) return null;
  const [, documentId = '', version, restore] = match;
  const docName = documentNames.get(decodeURIComponent(documentId));
  if (docName === undefined) return null;
  if (version === undefined) return { kind: 'list', docName, query: brainApiQuery(input) };
  return {
    kind: restore === undefined ? 'get' : 'restore',
    docName,
    version: decodeURIComponent(version),
  };
}

export function listsDocumentVersions(input: RequestInfo | URL): boolean {
  return documentVersionsRequest(input)?.kind === 'list';
}

export function readsDocumentVersion(input: RequestInfo | URL): string | null {
  const request = documentVersionsRequest(input);
  return request?.kind === 'get' ? request.version : null;
}

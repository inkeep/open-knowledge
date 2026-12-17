import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { isPagePath, pageExtensionOf } from '@/lib/listed-entry';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';

const documentIds = new Map<string, string>();
const documentPaths = new Map<string, string>();

export function documentIdOf(path: string): string {
  const held = documentIds.get(path);
  if (held !== undefined) return held;
  const minted = generateResourceId('document');
  documentIds.set(path, minted);
  documentPaths.set(minted, path);
  return minted;
}

export function documentMetadata(path: string) {
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  return {
    kind: 'document',
    id: documentIdOf(path),
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
    path,
    title: leaf.slice(0, leaf.length - pageExtensionOf(leaf).length),
    documentType: isPagePath(path) ? 'markdown' : 'text',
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

export function headingsPath(input: RequestInfo | URL): string | null {
  const match = HEADINGS_ROUTE.exec(brainApiRoute(input) ?? '');
  if (match === null) return null;
  return documentPaths.get(decodeURIComponent(match[1] ?? '')) ?? null;
}

export function documentHeadingsAnswer(
  path: string,
  items: readonly unknown[],
  nextCursor: string | null = null,
): Response {
  return Response.json({ document: documentMetadata(path), items, nextCursor });
}

export type DocumentVersionsRequest =
  | { readonly kind: 'list'; readonly documentPath: string; readonly query: URLSearchParams }
  | { readonly kind: 'get'; readonly documentPath: string; readonly version: string }
  | { readonly kind: 'restore'; readonly documentPath: string; readonly version: string };

const VERSIONS_ROUTE = /^documents\/([^/]+)\/versions(?:\/([^/]+)(\/restore)?)?$/;

export function documentVersionsRequest(input: RequestInfo | URL): DocumentVersionsRequest | null {
  const match = VERSIONS_ROUTE.exec(brainApiRoute(input) ?? '');
  if (match === null) return null;
  const [, documentId = '', version, restore] = match;
  const path = documentPaths.get(decodeURIComponent(documentId));
  if (path === undefined) return null;
  if (version === undefined)
    return { kind: 'list', documentPath: path, query: brainApiQuery(input) };
  return {
    kind: restore === undefined ? 'get' : 'restore',
    documentPath: path,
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

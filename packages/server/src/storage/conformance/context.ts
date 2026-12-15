import { randomUUID } from 'node:crypto';
import {
  FILE_LIST_MAX_LIMIT,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import type {
  CapabilityProfile,
  ConformanceContext,
  ConformanceProbes,
  ConformanceTransport,
  HttpResult,
} from './types.ts';

const CONFORMANCE_ACTOR = 'conformance-agent';
const CREATED_PAGE_EXTENSION = '.md';

async function toResult(res: Response): Promise<HttpResult> {
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

function listedPathOf(body: unknown, docName: string): string | null {
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const entry = item as { kind?: unknown; path?: unknown; documentType?: unknown };
    if (entry.kind !== 'document' || typeof entry.path !== 'string') continue;
    const name =
      entry.documentType === 'markdown' ? entry.path.replace(/\.mdx?$/i, '') : entry.path;
    if (name === docName) return entry.path;
  }
  return null;
}

function versionOfListedItem(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const version = (body as { version?: unknown }).version;
  return typeof version === 'string' && version.length > 0 ? version : null;
}

export function createConformanceContext(
  transport: ConformanceTransport,
  profile: CapabilityProfile,
  probes: ConformanceProbes,
): ConformanceContext {
  const { baseUrl, projectApiUrl: brainApiUrl, request } = transport;
  const documents = `${brainApiUrl}/documents`;
  const postJson = (url: string, body: unknown) =>
    request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SESSION_ID_HEADER]: CONFORMANCE_ACTOR,
        [SESSION_NAME_HEADER]: CONFORMANCE_ACTOR,
      },
      body: JSON.stringify(body),
    });
  const pathOf = (docName: string): string => `${docName}${CREATED_PAGE_EXTENSION}`;
  const byPath = (route: string, path: string): Promise<HttpResult> =>
    request(`${documents}/${route}?${new URLSearchParams({ path }).toString()}`).then(toResult);
  const byId = (documentId: string, route = ''): Promise<HttpResult> =>
    request(`${documents}/${encodeURIComponent(documentId)}${route}`).then(toResult);
  const lookupMeta = (path: string): Promise<HttpResult> => byPath('lookup', path);
  const documentOf = async (docName: string): Promise<string> => {
    const { status, body } = await lookupMeta(pathOf(docName));
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string')
      throw new Error(`reading the document ID of ${docName} failed: ${status}`);
    return `${documents}/${encodeURIComponent(id)}`;
  };
  const versionsOf = async (docName: string): Promise<string> =>
    `${await documentOf(docName)}/versions`;
  return {
    baseUrl,
    projectApiUrl: brainApiUrl,
    profile,
    request,
    assetStore: probes.assetStore,
    isDocLoaded: probes.isDocLoaded,
    readStoredHeads: probes.readStoredHeads,
    readStoredHead: probes.readStoredHead,
    contentGeneration: probes.contentGeneration,
    async createDoc(): Promise<string> {
      const path = pathOf(`conformance-${randomUUID()}`);
      const res = await postJson(documents, { path, content: '' });
      if (!res.ok) {
        throw new Error(`creating ${path} failed: ${res.status} ${await res.text()}`);
      }
      const created = (await res.json()) as { document: { path: string } };
      return created.document.path.slice(0, -CREATED_PAGE_EXTENSION.length);
    },
    async editDoc(docName, markdown): Promise<HttpResult> {
      return toResult(
        await postJson(`${await documentOf(docName)}/content/write`, {
          content: markdown,
          mode: 'replace',
        }),
      );
    },
    async listHistory(docName, query): Promise<HttpResult> {
      const params = new URLSearchParams(query);
      return toResult(await request(`${await versionsOf(docName)}?${params.toString()}`));
    },
    async readVersion(docName, version): Promise<HttpResult> {
      return toResult(await request(`${await versionsOf(docName)}/${encodeURIComponent(version)}`));
    },
    async newestVersion(docName): Promise<string | null> {
      const params = new URLSearchParams({ limit: '1' });
      const { body } = await toResult(
        await request(`${await versionsOf(docName)}?${params.toString()}`),
      );
      const items = (body as { items?: unknown } | null)?.items;
      return Array.isArray(items) ? versionOfListedItem(items[0]) : null;
    },
    async restore(docName, version): Promise<HttpResult> {
      return toResult(
        await postJson(`${await versionsOf(docName)}/${encodeURIComponent(version)}/restore`, {}),
      );
    },
    pathOf,
    readContent: (path) => byPath('content', path),
    readContentById: (documentId) => byId(documentId, '/content'),
    lookupMeta,
    async lookupMetaOfName(docName): Promise<HttpResult> {
      const slash = docName.lastIndexOf('/');
      const params = new URLSearchParams({
        kind: 'document',
        folderPath: slash < 0 ? '' : docName.slice(0, slash),
        limit: String(FILE_LIST_MAX_LIMIT),
      });
      const listing = await toResult(await request(`${brainApiUrl}/files?${params.toString()}`));
      if (listing.status !== 200) return listing;
      const path = listedPathOf(listing.body, docName);
      return path === null ? { status: 404, body: null } : lookupMeta(path);
    },
    readMeta: (documentId) => byId(documentId),
  };
}

import { randomUUID } from 'node:crypto';
import { newPagePath } from '@inkeep/openknowledge-core/document-path';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import type {
  CapabilityProfile,
  ConformanceContext,
  ConformanceProbes,
  ConformanceTransport,
  HttpResult,
} from './types.ts';

const CONFORMANCE_ACTOR = 'conformance-agent';

async function toResult(res: Response): Promise<HttpResult> {
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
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
  const byPath = (route: string, path: string): Promise<HttpResult> =>
    request(`${documents}/${route}?${new URLSearchParams({ path }).toString()}`).then(toResult);
  const byId = (documentId: string, route = ''): Promise<HttpResult> =>
    request(`${documents}/${encodeURIComponent(documentId)}${route}`).then(toResult);
  const lookupMeta = (path: string): Promise<HttpResult> => byPath('lookup', path);
  const documentOf = async (path: string): Promise<string> => {
    const { status, body } = await lookupMeta(path);
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string')
      throw new Error(`reading the document ID of ${path} failed: ${status}`);
    return `${documents}/${encodeURIComponent(id)}`;
  };
  const versionsOf = async (path: string): Promise<string> => `${await documentOf(path)}/versions`;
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
      const path = newPagePath(`conformance-${randomUUID()}`);
      const res = await postJson(documents, { path, content: '' });
      if (!res.ok) {
        throw new Error(`creating ${path} failed: ${res.status} ${await res.text()}`);
      }
      const created = (await res.json()) as { document: { path: string } };
      return created.document.path;
    },
    async editDoc(path, markdown): Promise<HttpResult> {
      return toResult(
        await postJson(`${await documentOf(path)}/content/write`, {
          content: markdown,
          mode: 'replace',
        }),
      );
    },
    async listHistory(path, query): Promise<HttpResult> {
      const params = new URLSearchParams(query);
      return toResult(await request(`${await versionsOf(path)}?${params.toString()}`));
    },
    async readVersion(path, version): Promise<HttpResult> {
      return toResult(await request(`${await versionsOf(path)}/${encodeURIComponent(version)}`));
    },
    async newestVersion(path): Promise<string | null> {
      const params = new URLSearchParams({ limit: '1' });
      const { body } = await toResult(
        await request(`${await versionsOf(path)}?${params.toString()}`),
      );
      const items = (body as { items?: unknown } | null)?.items;
      return Array.isArray(items) ? versionOfListedItem(items[0]) : null;
    },
    async restore(path, version): Promise<HttpResult> {
      return toResult(
        await postJson(`${await versionsOf(path)}/${encodeURIComponent(version)}/restore`, {}),
      );
    },
    readContent: (path) => byPath('content', path),
    readContentById: (documentId) => byId(documentId, '/content'),
    lookupMeta,
    readMeta: (documentId) => byId(documentId),
  };
}

import { replyWarnings } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import type { DocumentItem } from '@inkeep/openknowledge-core/schemas/api';
import {
  createUploadClient,
  formatUploadEtag,
  type StorageUsage,
  sha256Hex,
  storageWarningOf,
  type UploadCompleted,
  type UploadCreated,
  type UploadCreateRequest,
  UploadCreateRequestSchema,
  type UploadDigest,
  type UploadExistingAsset,
  type UploadExistingDocument,
  type UploadFetch,
  type UploadLifecycleProblemType,
  uploadProblemAnswer,
  uploadProblemStatus,
} from '@inkeep/openknowledge-core/uploads';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { documentItem, uploadedAssetItem } from '@/test-utils/file-items.test-helper';
import type { CloudMarkdownImporter } from './cloud-markdown-import.ts';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadQueue,
  cloudUploadClient,
  createCloudUploadQueue,
} from './cloud-upload-queue.ts';

const TEST_BRAIN_ID = 'project-1';
export const TEST_UPLOADS = `/v1/brains/${TEST_BRAIN_ID}/uploads`;

const CONTROL_FIELDS = ['idempotencyKey'] as const;
const UPLOADS_COLLECTION = /^\/v1\/brains\/[^/]+\/uploads$/;
const UPLOAD_ACTION = /^\/v1\/brains\/[^/]+\/uploads\/(u\d+)\/(complete|end)$/;
const UPLOAD_ONE = /^\/v1\/brains\/[^/]+\/uploads\/(u\d+)$/;

function listedId(kind: 'upload' | 'asset', uploadId: string): string {
  const serial = uploadId.slice(1).padStart(12, '0');
  return resourceIdFromUuid(kind, `00000000-0000-4000-8000-${serial}`);
}

export function testAssetId(local: string): string {
  return listedId('asset', local);
}

const listedAssetId = testAssetId;
const localIdOf = new Map<string, string>();

export function testUploadId(local: string): string {
  const listed = listedId('upload', local);
  localIdOf.set(listed, local);
  return listed;
}

const listedUploadId = testUploadId;

export function localUploadIds(text: string): string {
  return text.replace(/upl_[0-9a-z]{26}/g, (listed) => localIdOf.get(listed) ?? listed);
}

export function createdUploadAnswer(
  uploadId: string,
  fields: { readonly path: string; readonly name: string; readonly size: number },
): UploadCreated {
  return {
    kind: 'upload',
    id: uploadId,
    brainId: TEST_BRAIN_ID,
    status: 'uploading',
    reason: null,
    path: fields.path,
    name: fields.name,
    size: fields.size,
    mode: 'single',
    partSize: fields.size,
    partCount: 1,
    partsReceived: [],
    expiresAt: '2026-10-02T00:00:00.000Z',
    requestId: null,
    createdBy: { userId: 'usr-test', name: '', image: null, email: '' },
    createdAt: '2026-10-01T00:00:00.000Z',
    result: null,
    maxConcurrentParts: 2,
    pageUrl: null,
  };
}

export function existingAssetAnswer(
  asset: UploadExistingAsset['asset'],
  fields: Partial<Pick<UploadExistingAsset, 'uploadId' | 'requestId' | 'pageUrl'>> = {},
): UploadExistingAsset {
  return {
    kind: 'existing_asset',
    asset,
    uploadId: null,
    requestId: null,
    pageUrl: null,
    ...fields,
  };
}

export function existingDocumentAnswer(
  document: DocumentItem,
  fields: Partial<Pick<UploadExistingDocument, 'requestId' | 'pageUrl'>> = {},
): UploadExistingDocument {
  return { kind: 'existing_document', document, requestId: null, pageUrl: null, ...fields };
}

function digestSha256(digest: UploadDigest): string | null {
  return digest.kind === 'sha256' ? digest.value : null;
}

export function completedUploadAnswer(
  uploadId: string,
  fields: {
    readonly path: string;
    readonly name: string;
    readonly size: number;
    readonly digest: UploadDigest;
    readonly etag?: string;
  },
): UploadCompleted {
  const { kind: _kind, ...upload } = createdUploadAnswer(uploadId, fields);
  return {
    ...upload,
    status: 'complete',
    result: {
      kind: 'asset',
      asset: uploadedAssetItem(fields.path, {
        id: listedAssetId(localUploadIds(uploadId)),
        size: fields.size,
        sha256: digestSha256(fields.digest),
        etag: fields.etag ?? formatUploadEtag(fields.digest),
      }),
      digest: fields.digest,
      storedEtag: formatUploadEtag(fields.digest),
      deduped: false,
      storedAssetReason: null,
    },
  };
}

export function testUploadClient(fetch: UploadFetch) {
  return createUploadClient({
    connection: { connectionType: 'browser' },
    fetch,
    uploadsUrl: () => TEST_UPLOADS,
  });
}

export function uploadRefusal(
  type: UploadLifecycleProblemType,
  fields: Record<string, unknown> = {},
): Response {
  const { code, data } = uploadProblemAnswer({ type, ...fields });
  const retryAfter = fields.retryAfterSeconds;
  return Response.json(
    { defined: true, code, message: 'Refused', ...(data === undefined ? {} : { data }) },
    {
      status: uploadProblemStatus(type),
      ...(typeof retryAfter === 'number' ? { headers: { 'retry-after': String(retryAfter) } } : {}),
    },
  );
}

function controlPathOf(input: RequestInfo | URL): string {
  const { pathname } = urlOf(input);
  const at = pathname.indexOf('/v1/');
  return at === -1 ? pathname : pathname.slice(at);
}

export function uploadRoute(input: RequestInfo | URL, init: RequestInit = {}): string {
  const url = urlOf(input);
  const path = controlPathOf(input);
  return `${init.method ?? 'GET'} ${path}${url.search}`;
}

export function createFields(init: RequestInit): {
  readonly request: Record<string, unknown>;
  readonly control: Record<string, unknown>;
} {
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  const request: Record<string, unknown> = { ...body };
  const control: Record<string, unknown> = {};
  for (const field of CONTROL_FIELDS) {
    if (field in request) control[field] = request[field];
    delete request[field];
  }
  return { request, control };
}

const ASSET_HEADS = {
  png: [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89,
  ],
  jpeg: [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00],
  mp4: [0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d],
} as const;

export function assetBytes(
  kind: keyof typeof ASSET_HEADS,
  size: number = ASSET_HEADS[kind].length,
): Uint8Array<ArrayBuffer> {
  const head: readonly number[] = ASSET_HEADS[kind];
  return Uint8Array.from({ length: size }, (_, index) => head[index] ?? (index * 7 + 1) % 251);
}

export function installTestCloudUploadQueue(
  markdown?: CloudMarkdownImporter,
  importsMarkdown?: () => boolean,
): CloudUploadQueue {
  setBrowserBrainId(TEST_BRAIN_ID);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  const queue = createCloudUploadQueue({
    client: cloudUploadClient,
    sleep: async () => undefined,
    ...(markdown === undefined ? {} : { markdown }),
    ...(importsMarkdown === undefined ? {} : { importsMarkdown }),
  });
  __resetCloudUploadQueueForTests(queue);
  return queue;
}

export interface OfflineCloudUploadQueue {
  readonly queue: CloudUploadQueue;
  goOnline(): void;
  onlineListeners(): number;
}

export function installOfflineCloudUploadQueue(
  fetch: UploadFetch = (input, init) => globalThis.fetch(input, init),
): OfflineCloudUploadQueue {
  let online = false;
  const listeners = new Set<() => void>();
  const queue = createCloudUploadQueue({
    client: createUploadClient({
      connection: { connectionType: 'browser' },
      uploadsUrl: () => TEST_UPLOADS,
      fetch: (input, init) =>
        online ? fetch(input, init) : Promise.reject(new TypeError('Failed to fetch')),
    }),
    sleep: async () => undefined,
    probeIntervalMs: 60_000,
    connectivity: {
      isOnline: () => online,
      onOnline: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  });
  __resetCloudUploadQueueForTests(queue);
  return {
    queue,
    goOnline: () => {
      online = true;
      for (const listener of listeners) listener();
    },
    onlineListeners: () => listeners.size,
  };
}

export interface LifecycleCloud {
  readonly fetch: typeof fetch;
  readonly routes: string[];
  readonly createBodies: UploadCreateRequest[];
}

export interface LifecycleCloudOptions {
  readonly folder?: string;
  readonly refuseCreate?: () => Response | undefined;
  readonly holdsSameBytesAtName?: boolean;
  readonly storesPagesAsDocuments?: boolean;
  readonly storageWarning?: (request: UploadCreateRequest) => StorageUsage | undefined;
}

function urlOf(input: RequestInfo | URL): URL {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, 'https://project.test');
}

export function lifecycleCloud(options: LifecycleCloudOptions = {}): LifecycleCloud {
  const folder = options.folder ?? 'docs';
  const parts = new Map<string, Uint8Array>();
  const paths = new Map<string, string>();
  const requests = new Map<string, string>();
  const completed = new Map<string, string>();
  let uploads = 0;
  const local = localUploadIds;
  const described = async (
    uploadId: string,
    ending: { readonly status: 'incomplete'; readonly reason: 'abandoned' } | undefined = undefined,
  ) => {
    const uploadPath = paths.get(uploadId) ?? '';
    const bytes = parts.get(uploadId);
    const assetId = completed.get(uploadId);
    const requestId = [...requests].find(([, id]) => id === uploadId)?.[0] ?? null;
    const sha256 = await sha256Hex(new Uint8Array(bytes ?? new Uint8Array()));
    return {
      id: listedUploadId(uploadId),
      brainId: TEST_BRAIN_ID,
      status: ending?.status ?? (assetId === undefined ? 'uploading' : 'complete'),
      reason: ending?.reason ?? null,
      path: uploadPath,
      name: uploadPath.split('/').pop() ?? uploadPath,
      size: bytes?.byteLength ?? 0,
      mode: 'single',
      partSize: bytes?.byteLength ?? 0,
      partCount: 1,
      partsReceived: bytes === undefined ? [] : [1],
      expiresAt: '2026-10-02T00:00:00.000Z',
      requestId,
      createdBy: { userId: 'usr-test', name: '', image: null, email: '' },
      createdAt: '2026-10-01T00:00:00.000Z',
      result:
        assetId === undefined || ending !== undefined
          ? null
          : options.storesPagesAsDocuments && /\.mdx?$/i.test(uploadPath)
            ? {
                kind: 'document',
                document: documentItem(uploadPath),
                deduped: false,
              }
            : {
                kind: 'asset',
                asset: uploadedAssetItem(uploadPath, {
                  id: listedAssetId(uploadId),
                  size: bytes?.byteLength ?? 0,
                  sha256,
                  etag: '"sha256-etag"',
                }),
                digest: { kind: 'sha256', value: sha256 },
                storedEtag: '"sha256-etag"',
                deduped: false,
                storedAssetReason: null,
              },
      maxConcurrentParts: 2,
    };
  };
  const cloud: LifecycleCloud = {
    routes: [],
    createBodies: [],
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = urlOf(input);
      const path = local(controlPathOf(input));
      const method = init.method ?? 'GET';
      cloud.routes.push(local(uploadRoute(input, init)));
      if (method === 'POST' && UPLOADS_COLLECTION.test(path)) {
        const body = UploadCreateRequestSchema.parse(createFields(init).request);
        cloud.createBodies.push(body);
        const refused = options.refuseCreate?.();
        if (refused !== undefined) return refused;
        if (body.target.kind === 'replace') return new Response(null, { status: 501 });
        const { name } = body.target;
        const path = folder === '' ? name : `${folder}/${name}`;
        if (options.holdsSameBytesAtName) {
          return Response.json(
            existingAssetAnswer(
              uploadedAssetItem(path, {
                id: listedAssetId('u0'),
                size: body.size,
                sha256: body.sha256 ?? null,
                etag: '"asset-existing"',
              }),
            ),
            { status: 200 },
          );
        }
        uploads++;
        const uploadId = `u${uploads}`;
        paths.set(uploadId, path);
        if (body.requestId !== undefined) requests.set(body.requestId, uploadId);
        const storageWarning = options.storageWarning?.(body);
        return Response.json(
          {
            ...createdUploadAnswer(listedUploadId(uploadId), {
              path,
              name,
              size: body.size,
            }),
            requestId: body.requestId ?? null,
            ...replyWarnings(
              storageWarning === undefined ? [] : [storageWarningOf(storageWarning)],
            ),
          },
          { status: 201 },
        );
      }
      const part = /^\/v1\/brains\/[^/]+\/uploads\/(u\d+)\/parts\/1$/.exec(local(url.pathname));
      if (method === 'PUT' && part) {
        const bytes = new Uint8Array(init.body as Uint8Array);
        parts.set(part[1] ?? '', bytes);
        return Response.json({ partNumber: 1, size: bytes.byteLength });
      }
      const action = UPLOAD_ACTION.exec(path);
      if (method === 'POST' && action?.[2] === 'complete') {
        const uploadId = action[1] ?? '';
        completed.set(uploadId, `asset-${uploadId}`);
        return Response.json(await described(uploadId));
      }
      const requestId = url.searchParams.get('requestId');
      if (method === 'GET' && UPLOADS_COLLECTION.test(path) && requestId !== null) {
        const uploadId = requests.get(requestId);
        if (uploadId === undefined) return Response.json({ items: [], nextCursor: null });
        return Response.json({ items: [await described(uploadId)], nextCursor: null });
      }
      if (method === 'POST' && action?.[2] === 'end')
        return Response.json({
          ...(await described(action[1] ?? '', { status: 'incomplete', reason: 'abandoned' })),
        });
      const discarded = UPLOAD_ONE.exec(path);
      if (method === 'DELETE' && discarded)
        return Response.json(await described(discarded[1] ?? ''));
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch,
  };
  return cloud;
}

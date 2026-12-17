import {
  FILE_TRANSFER_IMPORT_ROUTES,
  type FileTransferImportOperation,
  fileTransferImportPath,
} from '@inkeep/openknowledge-core/public-api/file-transfer-routes';
import { parseRetryAfterMs } from '@inkeep/openknowledge-core/uploads';
import type { ConvertReceipt } from '../../../shared/convert-host-protocol.ts';

type CloudImportFetch = (url: string, init: RequestInit) => Promise<Response>;

export class CloudImportHttpError extends Error {
  override readonly name = 'CloudImportHttpError';
  readonly status: number;
  readonly code: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly retryAfterMs: number | undefined;
  constructor(
    status: number,
    code: string | null,
    message: string,
    data: Readonly<Record<string, unknown>> = {},
    retryAfterMs?: number,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
    this.retryAfterMs = retryAfterMs;
  }
}

interface CloudImportRegistered {
  readonly nextBatchNumber: number;
  readonly ownerPrincipalId: string;
}

interface CloudImportSealed {
  readonly receipt: ConvertReceipt;
  readonly assetRecords: readonly { readonly path: string; readonly assetId: string }[];
}

export interface CloudImportClient {
  register(importId: string, manifest: unknown): Promise<CloudImportRegistered>;
  batch(
    importId: string,
    batchNumber: number,
    batchJson: string,
  ): Promise<{ readonly nextBatchNumber: number }>;
  asset(
    importId: string,
    asset: {
      readonly relPath: string;
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly contentType: string;
      readonly skillFile?: true;
    },
  ): Promise<void>;
  seal(importId: string, expectedDigest: string): Promise<CloudImportSealed>;
  cancel(importId: string): Promise<void>;
}

export interface CloudImportClientOptions {
  readonly projectUrl: string;
  readonly brainId: string;
  readonly token: () => Promise<string>;
  readonly fetch: CloudImportFetch;
  readonly signal?: AbortSignal;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readBody(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return recordOf(JSON.parse(text));
  } catch {
    return null;
  }
}

function errorCode(body: Record<string, unknown> | null): string | null {
  return typeof body?.code === 'string' ? body.code : null;
}

function errorMessage(body: Record<string, unknown> | null, status: number): string {
  return typeof body?.message === 'string' && body.message.length > 0
    ? body.message
    : `Cloud import request failed with HTTP ${status}`;
}

function invalidResponse(message: string): never {
  throw new CloudImportHttpError(200, 'invalid-response', message);
}

function sealedAssetRecords(
  body: Record<string, unknown> | null,
): CloudImportSealed['assetRecords'] {
  const records = body?.assetRecords;
  if (!Array.isArray(records)) return [];
  return records.flatMap((record: unknown) => {
    if (typeof record !== 'object' || record === null) return [];
    const { path, assetId } = record as { path?: unknown; assetId?: unknown };
    return typeof path === 'string' && typeof assetId === 'string' ? [{ path, assetId }] : [];
  });
}

export function createCloudImportClient(options: CloudImportClientOptions): CloudImportClient {
  const origin = new URL(options.projectUrl).origin;

  async function call(
    operation: FileTransferImportOperation,
    target: { readonly importId: string; readonly batchNumber?: number; readonly query?: string },
    init: { body?: BodyInit; headers?: Record<string, string> },
  ): Promise<Record<string, unknown> | null> {
    const token = await options.token();
    const path = fileTransferImportPath(operation, { brainId: options.brainId, ...target });
    const response = await options.fetch(`${origin}${path}${target.query ?? ''}`, {
      method: FILE_TRANSFER_IMPORT_ROUTES[operation].method.toUpperCase(),
      ...(init.body === undefined ? {} : { body: init.body }),
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...init.headers,
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const body = await readBody(response);
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), Date.now());
      throw new CloudImportHttpError(
        response.status,
        errorCode(body),
        errorMessage(body, response.status),
        recordOf(body?.data) ?? {},
        retryAfterMs === undefined ? undefined : Math.min(retryAfterMs, 60_000),
      );
    }
    return body;
  }

  function json(value: unknown): { body: string; headers: Record<string, string> } {
    return { body: JSON.stringify(value), headers: { 'content-type': 'application/json' } };
  }

  function nextBatchNumber(body: Record<string, unknown> | null): number {
    const value = body?.nextBatchNumber;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      invalidResponse('Missing nextBatchNumber');
    return value;
  }

  return {
    async register(importId, manifest) {
      const body = await call('register', { importId }, json({ manifest }));
      const owner = body?.ownerPrincipalId;
      if (typeof owner !== 'string' || owner.length === 0)
        invalidResponse('Missing ownerPrincipalId');
      return { nextBatchNumber: nextBatchNumber(body), ownerPrincipalId: owner };
    },
    async batch(importId, batchNumber, batchJson) {
      return {
        nextBatchNumber: nextBatchNumber(
          await call(
            'batch',
            { importId, batchNumber },
            { body: `{"batch":${batchJson}}`, headers: { 'content-type': 'application/json' } },
          ),
        ),
      };
    },
    async asset(importId, asset) {
      const query = `?${new URLSearchParams({ path: asset.relPath }).toString()}`;
      await call(
        'asset',
        { importId, query },
        {
          body: asset.bytes as BodyInit,
          headers: {
            'content-type': asset.contentType,
            'content-length': String(asset.bytes.byteLength),
            'openknowledge-sha256': asset.sha256,
            ...(asset.skillFile ? { 'openknowledge-skill-file': '1' } : {}),
          },
        },
      );
    },
    async seal(importId, expectedDigest) {
      const body = await call('seal', { importId }, json({ expectedDigest }));
      const receipt = body?.receipt;
      if (typeof receipt !== 'object' || receipt === null) invalidResponse('Missing receipt');
      return { receipt: receipt as ConvertReceipt, assetRecords: sealedAssetRecords(body) };
    },
    async cancel(importId) {
      await call('cancel', { importId }, {});
    },
  };
}

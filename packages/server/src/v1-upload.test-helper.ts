import {
  brainUploadsUrl,
  createUploadClient,
  type RunUploadOutcome,
  runUpload,
  sha256Hex,
  type UploadCreateRequest,
  type UploadResult,
} from '@inkeep/openknowledge-core/uploads';

export type V1UploadTarget = UploadCreateRequest['target'];

export interface V1UploadOptions {
  readonly name?: string;
  readonly target?: V1UploadTarget;
  readonly parentDocumentPath?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly brainId?: string;
  readonly withSha256?: boolean;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export type V1Upload = RunUploadOutcome & { readonly path?: string };

function storedPathOf(result: UploadResult): string | undefined {
  if (result.kind === 'unknown') return undefined;
  return result.kind === 'asset' ? result.asset?.path : result.document?.path;
}

export async function uploadOverV1(
  baseUrl: string,
  bytes: Uint8Array,
  options: V1UploadOptions = {},
): Promise<V1Upload> {
  const headers = options.headers ?? {};
  const client = createUploadClient({
    connection: { connectionType: 'cli' },
    fetch: (url, init) => (options.fetch ?? fetch)(url, init),
    headers: () => headers,
    uploadsUrl: () => brainUploadsUrl(baseUrl, options.brainId ?? 'local'),
  });
  const body = Uint8Array.from(bytes);
  const target: V1UploadTarget = options.target ?? {
    kind: 'new',
    name: options.name ?? 'upload.bin',
    ...(options.parentDocumentPath === undefined
      ? {}
      : { parentDocumentPath: options.parentDocumentPath }),
  };
  const outcome = await runUpload({
    client,
    source: {
      size: body.byteLength,
      readPart: async ({ start, end }) => body.slice(start, end),
    },
    request: {
      target,
      size: body.byteLength,
      contentType: '',
      ...(options.withSha256 === false ? {} : { sha256: await sha256Hex(body) }),
    },
    retry: { maxAttempts: 1 },
  });
  if (outcome.kind === 'refused' && outcome.uploadId !== undefined)
    await client.end(outcome.uploadId);
  if (outcome.kind === 'completed')
    return { ...outcome, path: storedPathOf(outcome.completed.result) };
  if (outcome.kind === 'deduped') return { ...outcome, path: outcome.deduped.asset.path };
  return outcome;
}

export interface V1UploadAnswer {
  readonly status: number;
  readonly path?: string;
  readonly deduped?: boolean;
  readonly type?: string;
  readonly problem?: Readonly<Record<string, unknown>>;
}

export function v1UploadAnswer(outcome: V1Upload): V1UploadAnswer {
  if (outcome.kind === 'completed')
    return {
      status: 200,
      path: storedPathOf(outcome.completed.result),
      deduped:
        outcome.completed.result.kind === 'unknown' ? undefined : outcome.completed.result.deduped,
    };
  if (outcome.kind === 'deduped')
    return { status: 200, path: outcome.deduped.asset.path, deduped: true };
  if (outcome.kind === 'refused' && outcome.failure.kind === 'problem')
    return {
      status: outcome.failure.status,
      type: outcome.failure.problem.type,
      problem: outcome.failure.problem,
    };
  if (outcome.kind === 'refused' && outcome.failure.kind === 'unexpected')
    return { status: outcome.failure.status, problem: { body: outcome.failure.body } };
  throw new Error(`Unexpected upload outcome ${JSON.stringify(outcome)}`);
}

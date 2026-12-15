import {
  classifyPublicApiError,
  cloudBrainApiAddress,
  createPublicApiClient,
  type NotFoundResource,
  type PublicApiClientOptions,
  type PublicApiErrorClassification,
  publicApiNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import { DecodedFilePageSchema } from '@inkeep/openknowledge-core/schemas/api';

const CLOUD_DOCUMENTS_PROBE_TIMEOUT_MS = 15_000;
const CLOUD_DOCUMENTS_PROBE_PAGE = 200;

export interface CloudBrainDocumentsProbe {
  readonly projectUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetch: NonNullable<PublicApiClientOptions['fetch']>;
}

type AnsweredClassification = Extract<
  PublicApiErrorClassification,
  { readonly source: 'api' | 'gateway' | 'response' }
>;

type ProbeAnswer<Source, Kind> = Kind extends 'not-found'
  ? { readonly source: Source; readonly answer: Kind; readonly resource?: NotFoundResource }
  : { readonly source: Source; readonly answer: Kind; readonly resource?: never };

type ProbeAnswers<Answered> = Answered extends AnsweredClassification
  ? ProbeAnswer<Answered['source'], Answered['kind']>
  : never;

export type CloudDocumentsProbeAnswer = ProbeAnswers<AnsweredClassification>;

export type CloudDocumentsProbeFailure =
  | { readonly kind: 'not-sent'; readonly code: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'unreachable'; readonly code: string }
  | ({
      readonly kind: 'refused' | 'error-response';
      readonly code: string;
      readonly status: number | null;
    } & CloudDocumentsProbeAnswer)
  | { readonly kind: 'not-a-page' }
  | {
      readonly kind: 'unreadable';
      readonly issues: readonly { readonly path: string; readonly message: string }[];
    }
  | { readonly kind: 'unclassified'; readonly code: string };

class CloudDocumentsProbeError extends Error {
  readonly failure: CloudDocumentsProbeFailure;

  constructor(failure: CloudDocumentsProbeFailure) {
    super(failure.kind);
    this.name = 'CloudDocumentsProbeError';
    this.failure = failure;
  }
}

export async function cloudBrainHasDocuments(probe: CloudBrainDocumentsProbe): Promise<boolean> {
  const brain = cloudBrainApiAddress(probe.projectUrl);
  if (!brain) throw new CloudDocumentsProbeError({ kind: 'not-sent', code: 'invalid-link' });
  const api = createPublicApiClient({
    connection: { connectionType: 'folder_sync' },
    validation: 'except-outputs',
    origin: brain.origin,
    basePath: brain.basePath,
    headers: { ...probe.headers, accept: 'application/json' },
    fetch: (url, init) => probe.fetch(url, { ...init, redirect: 'error' }),
  });
  const signal = AbortSignal.timeout(CLOUD_DOCUMENTS_PROBE_TIMEOUT_MS);
  let cursor: string | undefined;
  for (;;) {
    let body: unknown;
    try {
      const answer = await api.brains.files.list(
        {
          params: { brainId: brain.projectId },
          query: {
            recursive: true,
            limit: CLOUD_DOCUMENTS_PROBE_PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          },
        },
        { signal },
      );
      body = answer.status === 200 ? answer.body : undefined;
    } catch (err) {
      if (!answeredWithoutAPage(err)) throw err;
      throw new CloudDocumentsProbeError({ kind: 'not-a-page' });
    }
    if (!isPlainObject(body)) throw new CloudDocumentsProbeError({ kind: 'not-a-page' });
    const page = DecodedFilePageSchema.loose().safeParse(body);
    if (!page.success) {
      throw new CloudDocumentsProbeError({
        kind: 'unreadable',
        issues: page.error.issues.map(({ path, message }) => ({
          path: path.map(String).join('.'),
          message,
        })),
      });
    }
    const { items, nextCursor } = page.data;
    if (items.some((item) => item.kind !== 'folder' && item.kind !== 'symlink')) return true;
    if (nextCursor === null) return false;
    if (items.length === 0) return true;
    cursor = nextCursor;
  }
}

export function documentsProbeFailure(err: unknown): CloudDocumentsProbeFailure {
  if (err instanceof CloudDocumentsProbeError) return err.failure;
  if (!(err instanceof Error)) return { kind: 'unclassified', code: typeof err };
  if (err.name === 'TimeoutError') return { kind: 'timeout' };
  if (err.name === 'ORPCError' || err.name === 'MalformedResponseError')
    return answeredFailure(err);
  if (err instanceof TypeError) {
    return err.cause instanceof Error
      ? { kind: 'unreachable', code: transportCode(err.cause) }
      : { kind: 'not-sent', code: err.name };
  }
  return { kind: 'unclassified', code: err.name };
}

function answeredWithoutAPage(err: unknown): boolean {
  if (err instanceof SyntaxError) return true;
  const { source, status } = classifyPublicApiError(err);
  return source === 'gateway' && status !== undefined && status < 300;
}

function answeredFailure(err: Error): CloudDocumentsProbeFailure {
  const classified = classifyPublicApiError(err);
  const gateway = classified.source === 'gateway';
  const code = stringCode(err) ?? (gateway ? classified.code : err.name);
  const status = gateway ? (classified.status ?? null) : responseStatus(err);
  const refused =
    code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || status === 401 || status === 403;
  const answered = { kind: refused ? 'refused' : 'error-response', code, status } as const;
  const answer = (probe: CloudDocumentsProbeAnswer): CloudDocumentsProbeFailure => ({
    ...answered,
    ...probe,
  });
  switch (classified.source) {
    case 'client':
      return { kind: 'not-sent', code };
    case 'transport':
    case 'unknown':
      return { kind: 'unclassified', code };
    case 'gateway':
      return answer({ source: 'gateway', answer: classified.kind });
    case 'response':
      return answer({ source: 'response', answer: classified.kind });
  }
  if (classified.kind !== 'not-found') return answer({ source: 'api', answer: classified.kind });
  const resource = publicApiNotFoundResource(err);
  const missing = { source: 'api', answer: classified.kind } as const;
  return answer(resource === undefined ? missing : { ...missing, resource });
}

function transportCode(cause: Error): string {
  return stringCode(cause) ?? (cause.message === 'unexpected redirect' ? 'redirect' : cause.name);
}

function isPlainObject(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

function stringCode(value: unknown): string | null {
  return typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'string'
    ? value.code
    : null;
}

function responseStatus(err: Error): number | null {
  const data = 'data' in err ? err.data : undefined;
  return typeof data === 'object' &&
    data !== null &&
    'status' in data &&
    typeof data.status === 'number'
    ? data.status
    : null;
}

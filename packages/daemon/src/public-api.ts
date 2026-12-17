import { randomUUID } from 'node:crypto';
import {
  classifyPublicApiError,
  createPublicApiClient,
  isPublicApiAnswerObject,
  type PublicApiClient,
  type PublicApiErrorClassification,
  paginate,
  publicApiBrainAddress,
  publicApiNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import { REQUEST_ID_HEADER } from '@inkeep/openknowledge-server/public-api-boundary';
import { failureErrnoCode } from './failure-classes.ts';
import { traceHeaders } from './telemetry.ts';
import { DaemonAuthenticationError, type DaemonTransport } from './transport.ts';

export interface DaemonPublicApi {
  readonly client: PublicApiClient;
  readonly projectId: string;
  readonly requestId: string;
}

export function daemonPublicApi(serverUrl: string, transport?: DaemonTransport): DaemonPublicApi {
  const send = transport?.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const { projectId: brainId, ...address } = publicApiBrainAddress(serverUrl);
  const requestId = randomUUID();
  const client = createPublicApiClient({
    connection: { connectionType: 'folder_sync' },
    validation: 'except-outputs',
    ...address,
    timeoutMs: transport?.apiTimeoutMs,
    fetch: (url, init) => {
      const headers = new Headers(init.headers);
      for (const [name, value] of Object.entries(traceHeaders())) headers.set(name, value);
      headers.set(REQUEST_ID_HEADER, requestId);
      return send(String(url), { ...init, headers, redirect: 'error' });
    },
  });
  return { client, projectId: brainId, requestId };
}

export function isMissingDocument(error: unknown): boolean {
  return publicApiNotFoundResource(error) === 'document';
}

function keepsItsIdentity(error: unknown, failure: PublicApiErrorClassification): boolean {
  if (error instanceof DaemonAuthenticationError) return true;
  if (failure.source !== 'transport') return false;
  const name = error instanceof Error ? error.name : undefined;
  return name === 'AbortError' || name === 'TimeoutError' || failureErrnoCode(error) !== null;
}

export function publicApiFailure(error: unknown, subject: string, requestId: string): unknown {
  const failure = classifyPublicApiError(error);
  if (keepsItsIdentity(error, failure)) return error;
  const request = `(request ${requestId})`;
  if (failure.status !== undefined) {
    const reason = error instanceof Error && error.message !== '' ? ` ${error.message}` : '';
    return new Error(`${subject} failed: ${failure.status}${reason} ${request}`);
  }
  if (failure.kind === 'malformed-response') {
    return new Error(`${subject} was invalid ${request}`, { cause: error });
  }
  return new Error(`${subject} failed ${request}`, { cause: error });
}

export async function preflightCloudBrain(
  serverUrl: string,
  transport: DaemonTransport,
): Promise<void> {
  const { client, projectId: brainId, requestId } = daemonPublicApi(serverUrl, transport);
  try {
    await client.brains.files.list({ params: { brainId }, query: { limit: 1 } });
  } catch (err) {
    throw publicApiFailure(err, 'Cloud project preflight', requestId);
  }
}

export interface ServerDocument {
  readonly content: string;
  readonly docId: string;
}

export async function readServerDocument(
  serverUrl: string,
  path: string,
  transport?: DaemonTransport,
): Promise<ServerDocument | null> {
  const { client, projectId: brainId, requestId } = daemonPublicApi(serverUrl, transport);
  let answer: unknown;
  try {
    answer = await client.brains.documents.content.lookup({ brainId, path });
  } catch (err) {
    if (isMissingDocument(err)) return null;
    throw publicApiFailure(err, `document read ${path}`, requestId);
  }
  const content = isPublicApiAnswerObject(answer) ? answer.content : undefined;
  if (typeof content !== 'string') {
    throw new Error(`document read ${path} was invalid: content (request ${requestId})`);
  }
  const document = isPublicApiAnswerObject(answer) ? answer.document : undefined;
  const docId = isPublicApiAnswerObject(document) ? document.id : undefined;
  if (typeof docId !== 'string' || docId === '') {
    throw new Error(`document read ${path} was invalid: document.id (request ${requestId})`);
  }
  return { content, docId };
}

export async function readServerText(
  serverUrl: string,
  path: string,
  transport?: DaemonTransport,
): Promise<string | null> {
  return (await readServerDocument(serverUrl, path, transport))?.content ?? null;
}

function isVersionUnreadable(error: unknown): boolean {
  const { source, code } = classifyPublicApiError(error);
  return source === 'api' && code === 'GONE';
}

export async function* documentVersionTexts(
  serverUrl: string,
  document: { readonly id: string; readonly path: string },
  transport?: DaemonTransport,
): AsyncGenerator<string> {
  const { client, projectId: brainId, requestId } = daemonPublicApi(serverUrl, transport);
  const subject = `document history read ${document.path}`;
  const documentId = document.id;
  const { versions } = client.brains.documents;
  const listed = paginate(
    async (input) => {
      try {
        return await versions.list(input);
      } catch (err) {
        throw publicApiFailure(err, subject, requestId);
      }
    },
    { brainId, documentId, limit: 100 },
  );
  for await (const { version } of listed) {
    let answer: unknown;
    try {
      answer = await versions.get({ brainId, documentId, version });
    } catch (err) {
      if (isVersionUnreadable(err)) continue;
      throw publicApiFailure(err, subject, requestId);
    }
    const content = isPublicApiAnswerObject(answer) ? answer.content : undefined;
    if (typeof content !== 'string') {
      throw new Error(`${subject} was invalid: content (request ${requestId})`);
    }
    yield content;
  }
}

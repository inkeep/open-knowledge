import { canonicalCloudBrainPath } from '../cloud-brain-url.ts';
import { brainBootstrapPath } from '../public-api/brain-bootstrap-path.ts';

export { CLOUD_STARTUP_ROUTE, cloudStartupPath } from '../public-api/cloud-startup-route.ts';

export const CLOUD_STARTUP_CONTENT_TYPE = 'application/x-ndjson';

export const CLOUD_STARTUP_ANSWER_WAIT_MS = 20_000;

export interface CloudStartupPart {
  readonly path: string;
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
  readonly usableForMs?: number;
}

export function brainStartupPathnames(brainId: string): readonly [string, string] {
  const base = canonicalCloudBrainPath(brainId);
  // oxlint-disable-next-line ok/no-hand-written-api-path -- startup prefetch builds the file-list URL under the project base before any client exists
  const brainApi = `${base}/v1/brains/${encodeURIComponent(brainId)}`;
  return [`${base}${brainBootstrapPath(brainId)}`, `${brainApi}/files`];
}

export function brainStartupPaths(brainId: string, listLimit: number): readonly [string, string] {
  const [config, files] = brainStartupPathnames(brainId);
  const listing = new URLSearchParams({ recursive: 'true', limit: String(listLimit) });
  return [config, `${files}?${listing}`];
}

function isHeaderPair(value: unknown): value is readonly [string, string] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string'
  );
}

export function parseCloudStartupPart(value: unknown): CloudStartupPart | null {
  if (typeof value !== 'object' || value === null) return null;
  const { path, status, headers, body, usableForMs } = value as Record<string, unknown>;
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  if (typeof status !== 'number' || !Number.isSafeInteger(status) || status < 200 || status > 599)
    return null;
  if (!Array.isArray(headers) || !headers.every(isHeaderPair)) return null;
  if (typeof body !== 'string') return null;
  return typeof usableForMs === 'number' && Number.isFinite(usableForMs) && usableForMs >= 0
    ? { path, status, headers, body, usableForMs }
    : { path, status, headers, body };
}

export function readyStartupBrainId(
  part: Pick<CloudStartupPart, 'status' | 'body'>,
): string | null {
  if (part.status !== 200) return null;
  let brain: unknown;
  try {
    brain = JSON.parse(part.body);
  } catch {
    return null;
  }
  if (typeof brain !== 'object' || brain === null) return null;
  const { id, status } = brain as Record<string, unknown>;
  return status === 'ready' && typeof id === 'string' && id !== '' ? id : null;
}

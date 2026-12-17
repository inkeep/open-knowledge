import type { ProblemType } from '@inkeep/openknowledge-core/schemas/api';

const BRAIN_OPEN_FAILED = 'urn:openknowledge:error:brain-open-failed' satisfies ProblemType;

interface RfcProblemBody {
  type?: unknown;
  committed?: unknown;
  contentControlAdmission?: unknown;
  title?: unknown;
  detail?: unknown;
  strandedDocs?: unknown;
  assetPath?: unknown;
}

export function isFailedOpenRefusal(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  return (body as RfcProblemBody).type === BRAIN_OPEN_FAILED;
}

const NAME_TAKEN_TYPES: ReadonlySet<unknown> = new Set([
  'urn:openknowledge:error:document-already-exists' satisfies ProblemType,
  'urn:openknowledge:error:name-collision' satisfies ProblemType,
]);

export function isNameTakenRefusal(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  return NAME_TAKEN_TYPES.has((body as RfcProblemBody).type);
}

export function refusedBeforeApplying(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  const { type, committed } = body as RfcProblemBody;
  return committed === false || type === BRAIN_OPEN_FAILED;
}

export function appliedBeforeFailing(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  return (body as RfcProblemBody).committed === true;
}

export function parseApiError(body: unknown, includeDetail = false): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const candidate = body as RfcProblemBody;
  if (typeof candidate.title === 'string' && candidate.title.length > 0) {
    if (
      includeDetail &&
      candidate.type === 'urn:openknowledge:error:invalid-request' &&
      candidate.contentControlAdmission === true &&
      typeof candidate.detail === 'string' &&
      candidate.detail.length > 0
    ) {
      return `${candidate.title} (${candidate.detail})`;
    }
    return candidate.title;
  }
  return undefined;
}

export interface StrandedAssetReferences {
  readonly assetPath: string;
  readonly docs: readonly string[];
}

export function parseStrandedDocs(body: unknown): StrandedAssetReferences | null {
  if (body === null || typeof body !== 'object') return null;
  const { strandedDocs, assetPath } = body as RfcProblemBody;
  if (!Array.isArray(strandedDocs) || typeof assetPath !== 'string' || assetPath === '')
    return null;
  const docs = strandedDocs.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
  return docs.length === 0 ? null : { assetPath, docs };
}

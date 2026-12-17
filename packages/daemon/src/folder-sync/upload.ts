import { createHash } from 'node:crypto';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import {
  type FolderSyncAssetPublicationOperation,
  type FolderSyncUploadAssociation,
  folderSyncUploadRequest,
  publicApiBrainAddress,
} from '@inkeep/openknowledge-core/public-api';
import {
  brainUploadsUrl,
  createUploadClient,
  type FolderSyncStagingRefusal,
  type UploadCallFailure,
  uploadDigestOf,
  uploadPartRange,
} from '@inkeep/openknowledge-core/uploads';
import {
  clampRetryAfter,
  UPLOAD_FAILURE_HANDLING,
  type UploadCreateOutcome,
} from '../asset-http.ts';
import {
  type CloudEtag,
  type DaemonUploadChannel,
  etagOf,
  executableBitOf,
} from '../asset-model.ts';
import { openContainedFile } from '../doc-target.ts';
import { traceHeaders } from '../telemetry.ts';
import {
  type FolderSyncRefusalNotice,
  folderSyncRefusalOfBody,
  withRequestAdmission,
} from '../transport.ts';
import { AdmissionCheck } from './admission-check.ts';
import type { FolderSyncFailure } from './api.ts';
import { FolderSyncContentStop, type Readmission } from './executor.ts';
import { type FolderSyncBindingIdentity, identityHeaderValue } from './identity.ts';

export type UploadRefusal =
  | Extract<
      UploadCreateOutcome,
      {
        readonly kind:
          | 'too-large'
          | 'unsupported'
          | 'storage-full'
          | 'over-quota'
          | 'storage-limit'
          | 'throttled'
          | 'name-refused'
          | 'lost-access'
          | 'not-uploader'
          | 'key-reused'
          | 'unserved';
      }
    >
  | { readonly kind: 'path-refused' };

export type UploadAttempt =
  | {
      readonly kind: 'uploaded';
      readonly uploadId: string;
      readonly parts: number;
      readonly etag: CloudEtag;
    }
  | { readonly kind: 'changed' }
  | { readonly kind: 'refused'; readonly refusal: UploadRefusal }
  | { readonly kind: 'staging-refused'; readonly refusal: FolderSyncStagingRefusal }
  | { readonly kind: 'identity-refused'; readonly cause: string }
  | { readonly kind: 'client-outdated' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'transient' };

interface UploadRefusalReactions {
  cloudRefused(failure: FolderSyncFailure): void;
  folderSyncRefused(notice: FolderSyncRefusalNotice): void;
}

const BINDING_STAGING_REFUSALS = {
  binding_not_found: 'binding-not-found',
  binding_revoked: 'binding-revoked',
  stale_incarnation: 'stale-incarnation',
} as const satisfies Partial<Record<FolderSyncStagingRefusal, string>>;

export function stagingStop(
  attempt: Extract<
    UploadAttempt,
    { readonly kind: 'staging-refused' | 'identity-refused' | 'client-outdated' }
  >,
  operation: FolderSyncAssetPublicationOperation,
  identity: FolderSyncBindingIdentity,
  session: UploadRefusalReactions,
): FolderSyncContentStop {
  switch (attempt.kind) {
    case 'client-outdated':
      session.cloudRefused({ kind: 'client-outdated' });
      return new FolderSyncContentStop({ kind: 'client-outdated' });
    case 'identity-refused':
      return new FolderSyncContentStop({
        kind: 'failed',
        message: `the cloud refused this folder sync identity for the upload (${attempt.cause})`,
      });
    case 'staging-refused':
      break;
  }
  const { refusal } = attempt;
  if (refusal === 'not_supported') {
    session.cloudRefused({ kind: 'not-supported', operations: [operation.kind] });
    return new FolderSyncContentStop({ kind: 'not-supported', operations: [operation.kind] });
  }
  if (Object.hasOwn(BINDING_STAGING_REFUSALS, refusal))
    session.folderSyncRefused({
      kind: 'binding-not-current',
      cause: BINDING_STAGING_REFUSALS[refusal as keyof typeof BINDING_STAGING_REFUSALS],
      binding: identityHeaderValue(identity),
    });
  return new FolderSyncContentStop({
    kind: 'failed',
    message: `the cloud refused to stage the bytes of ${operation.path} (${refusal})`,
  });
}

export interface AssetUploadInput {
  readonly serverUrl: string;
  readonly fetch: FetchLike;
  readonly boundFolder: string;
  readonly relPath: string;
  readonly assertAdmitted: () => void;
  readonly readmit?: () => Promise<Readmission>;
  readonly operation: FolderSyncAssetPublicationOperation;
  readonly association: FolderSyncUploadAssociation;
  readonly idempotencyKey: string;
  readonly channel: DaemonUploadChannel;
  readonly signal?: AbortSignal;
  readonly onCreated?: (uploadId: string, parts: number) => void;
}

function parsedBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function refused(refusal: UploadRefusal): UploadAttempt {
  return { kind: 'refused', refusal };
}

function problemRefusal(failure: Extract<UploadCallFailure, { kind: 'problem' }>): UploadAttempt {
  const { problem } = failure;
  if (problem.folderSyncStagingRefusal !== undefined)
    return { kind: 'staging-refused', refusal: problem.folderSyncStagingRefusal };
  switch (problem.type) {
    case 'urn:openknowledge:error:file-too-large':
      return refused({ kind: 'too-large' });
    case 'urn:openknowledge:error:unsupported-asset-type':
      return refused({ kind: 'unsupported' });
    case 'urn:openknowledge:error:storage-full':
      return refused({ kind: 'storage-full' });
    case 'urn:openknowledge:error:storage-quota-exceeded':
      return refused({ kind: 'over-quota', limitBytes: problem.limitBytes ?? null });
    case 'urn:openknowledge:error:storage-limit-reached':
      return refused({ kind: 'storage-limit' });
    case 'urn:openknowledge:error:asset-name-refused':
    case 'urn:openknowledge:error:not-a-folder':
    case 'urn:openknowledge:error:reserved-document-name':
    case 'urn:openknowledge:error:document-already-exists':
    case 'urn:openknowledge:error:name-collision':
      return refused({ kind: 'name-refused' });
    case 'urn:openknowledge:error:idempotency-key-reused':
      return refused({ kind: 'key-reused' });
    case 'urn:openknowledge:error:content-mismatch':
      return { kind: 'changed' };
    case 'urn:openknowledge:error:upgrade-required':
    case 'urn:openknowledge:error:folder-sync-binding-not-current':
    case 'urn:openknowledge:error:folder-sync-operation-required':
      return identityRefusal(problem);
  }
  switch (UPLOAD_FAILURE_HANDLING[problem.type]) {
    case 'lost-access':
      return refused({ kind: 'lost-access' });
    case 'not-uploader':
      return refused({ kind: 'not-uploader' });
    case 'backoff':
      return refused({ kind: 'throttled', retryAfterMs: clampRetryAfter(failure.retryAfterMs) });
    case 'retry-auth':
    case 'principal-mismatch':
    case 'operation':
      return { kind: 'transient' };
  }
}

function identityRefusal(body: unknown): UploadAttempt {
  const refusal = folderSyncRefusalOfBody(body);
  return refusal === null
    ? { kind: 'transient' }
    : { kind: 'identity-refused', cause: refusal.cause ?? refusal.kind };
}

function unexpectedRefusal(
  failure: Extract<UploadCallFailure, { kind: 'unexpected' }>,
): UploadAttempt {
  if (failure.clientOutdated !== undefined) return { kind: 'client-outdated' };
  switch (failure.status) {
    case 409:
      return identityRefusal(parsedBody(failure.body));
    case 429:
      return refused({ kind: 'throttled', retryAfterMs: clampRetryAfter(failure.retryAfterMs) });
    case 507:
      return refused({ kind: 'storage-full' });
    default:
      return { kind: 'transient' };
  }
}

function refusalOf(failure: UploadCallFailure): UploadAttempt {
  switch (failure.kind) {
    case 'problem':
      return problemRefusal(failure);
    case 'unexpected':
      return unexpectedRefusal(failure);
    case 'unserved':
      return refused({ kind: 'unserved' });
    case 'network':
      return {
        kind:
          failure.error instanceof Error &&
          ['AbortError', 'TimeoutError'].includes(failure.error.name)
            ? 'transient'
            : 'unreachable',
      };
  }
}

export async function uploadAssetBytes(input: AssetUploadInput): Promise<UploadAttempt> {
  const base = input.serverUrl.endsWith('/') ? input.serverUrl.slice(0, -1) : input.serverUrl;
  const uploadsUrl = brainUploadsUrl(base, publicApiBrainAddress(base).projectId);
  const admission = new AdmissionCheck(input.assertAdmitted);
  const admittedFetch = withRequestAdmission(input.fetch, admission.assert);
  const clientFor = (cleanup: boolean) =>
    createUploadClient({
      connection: { connectionType: 'folder_sync' },
      uploadsUrl: () => uploadsUrl,
      fetch: (url, init) => {
        const bytes = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
        const deadline = AbortSignal.timeout(30_000 + Math.ceil(bytes / (64 * 1024)) * 1000);
        const signal = init?.signal;
        return (cleanup ? input.fetch : admittedFetch)(url, {
          ...init,
          signal: signal == null ? deadline : AbortSignal.any([signal, deadline]),
        });
      },
      headers: () => traceHeaders({}),
    });
  const client = clientFor(false);
  const { content } = input.operation;
  const opened = await openContainedFile(
    input.boundFolder,
    input.relPath,
    undefined,
    admission.assert,
  );
  if (opened.kind === 'absent') return { kind: 'changed' };
  if (opened.kind === 'refused') return refused({ kind: 'path-refused' });
  if (opened.kind === 'undetermined') throw opened.cause;
  const { handle } = opened;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size !== content.length) return { kind: 'changed' };
    const { executable } = input.operation;
    if (executable !== undefined && executableBitOf(stats.mode, process.platform) !== executable)
      return { kind: 'changed' };
    if ((await input.readmit?.())?.kind === 'changed') return { kind: 'changed' };
    const created = await client.create(
      folderSyncUploadRequest(input.operation, input.association),
      {
        idempotencyKey: input.idempotencyKey,
        channel: input.channel,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    );
    admission.throwIfFailed();
    if (!created.ok) return refusalOf(created);
    if (created.value.kind === 'unknown') return { kind: 'client-outdated' };
    if (created.value.kind !== 'upload') return { kind: 'transient' };
    const { id: uploadId, mode, partSize, partCount, maxConcurrentParts } = created.value;
    const discard = () =>
      clientFor(true)
        .delete(uploadId)
        .catch(() => null);
    try {
      input.onCreated?.(uploadId, partCount);
    } catch (error) {
      await discard();
      throw error;
    }
    const stopParts = new AbortController();
    const partSignal =
      input.signal === undefined
        ? stopParts.signal
        : AbortSignal.any([input.signal, stopParts.signal]);
    const sending = new Set<Promise<void>>();
    const refusals: UploadCallFailure[] = [];
    const send = (partNumber: number, bytes: Uint8Array<ArrayBuffer>, sha256: string): void => {
      const sent: Promise<void> = client
        .putPart(uploadId, partNumber, bytes, { sha256, signal: partSignal })
        .then((answer) => {
          if (answer.ok) return;
          refusals.push(answer);
          stopParts.abort();
        })
        .finally(() => sending.delete(sent));
      sending.add(sent);
    };
    const abandon = async () => {
      stopParts.abort();
      await Promise.all(sending);
      return discard();
    };
    try {
      const whole = createHash('sha256');
      const partSha256s: string[] = [];
      for (let partNumber = 1; partNumber <= partCount && refusals.length === 0; partNumber += 1) {
        const range = uploadPartRange(
          { mode, size: content.length, partSize, partCount },
          partNumber,
        );
        if (range === undefined) {
          await abandon();
          return { kind: 'transient' };
        }
        const bytes = new Uint8Array(range.end - range.start);
        const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, range.start);
        if (bytesRead !== bytes.byteLength || (await input.readmit?.())?.kind === 'changed') {
          await abandon();
          return { kind: 'changed' };
        }
        admission.assert();
        whole.update(bytes);
        const partSha256 = createHash('sha256').update(bytes).digest('hex');
        partSha256s.push(partSha256);
        send(partNumber, bytes, partSha256);
        while (sending.size >= maxConcurrentParts) await Promise.race(sending);
      }
      await Promise.all(sending);
      admission.throwIfFailed();
      const [refusal] = refusals;
      if (refusal !== undefined) {
        const discarded = await discard();
        return discarded?.ok === false && discarded.kind === 'unserved'
          ? refused({ kind: 'unserved' })
          : refusalOf(refusal);
      }
      if (`sha256:${whole.digest('hex')}` !== content.digest) {
        await discard();
        return { kind: 'changed' };
      }
      const etag = etagOf(await uploadDigestOf(mode, partSha256s, partSize));
      return { kind: 'uploaded', uploadId, parts: partCount, etag };
    } catch (error) {
      await abandon();
      throw error;
    }
  } finally {
    await handle.close();
  }
}

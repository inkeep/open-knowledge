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
import { FolderSyncContentStop } from './executor.ts';
import { type FolderSyncBindingIdentity, identityHeaderValue } from './identity.ts';

type UploadRefusal =
  | 'too-large'
  | 'unsupported'
  | 'storage-full'
  | 'over-quota'
  | 'storage-limit'
  | 'throttled'
  | 'name-refused'
  | 'lost-access'
  | 'path-refused'
  | 'key-reused';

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

function refusalOf(failure: UploadCallFailure): UploadAttempt {
  if (failure.kind === 'problem' && failure.problem.folderSyncStagingRefusal !== undefined)
    return { kind: 'staging-refused', refusal: failure.problem.folderSyncStagingRefusal };
  if (failure.kind === 'unexpected' && failure.clientOutdated !== undefined)
    return { kind: 'client-outdated' };
  if (failure.kind === 'unexpected' && failure.status === 409) {
    const refused = folderSyncRefusalOfBody(parsedBody(failure.body));
    if (refused !== null) return { kind: 'identity-refused', cause: refused.cause ?? refused.kind };
  }
  if (failure.kind === 'problem') {
    switch (failure.problem.type) {
      case 'urn:openknowledge:error:file-too-large':
        return { kind: 'refused', refusal: 'too-large' };
      case 'urn:openknowledge:error:unsupported-asset-type':
        return { kind: 'refused', refusal: 'unsupported' };
      case 'urn:openknowledge:error:storage-full':
        return { kind: 'refused', refusal: 'storage-full' };
      case 'urn:openknowledge:error:storage-quota-exceeded':
        return { kind: 'refused', refusal: 'over-quota' };
      case 'urn:openknowledge:error:storage-limit-reached':
        return { kind: 'refused', refusal: 'storage-limit' };
      case 'urn:openknowledge:error:rate-limited':
        return { kind: 'refused', refusal: 'throttled' };
      case 'urn:openknowledge:error:asset-name-refused':
      case 'urn:openknowledge:error:name-collision':
        return { kind: 'refused', refusal: 'name-refused' };
      case 'urn:openknowledge:error:idempotency-key-reused':
        return { kind: 'refused', refusal: 'key-reused' };
      case 'urn:openknowledge:error:content-mismatch':
        return { kind: 'changed' };
      case 'urn:openknowledge:error:forbidden':
        return { kind: 'refused', refusal: 'lost-access' };
      default:
        return { kind: 'transient' };
    }
  }
  if (failure.kind === 'unexpected' && failure.status === 507)
    return { kind: 'refused', refusal: 'storage-full' };
  if (failure.kind === 'unexpected' && failure.status === 429)
    return { kind: 'refused', refusal: 'throttled' };
  if (failure.kind === 'network')
    return {
      kind:
        failure.error instanceof Error &&
        ['AbortError', 'TimeoutError'].includes(failure.error.name)
          ? 'transient'
          : 'unreachable',
    };
  return { kind: 'transient' };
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
  if (opened.kind === 'refused') return { kind: 'refused', refusal: 'path-refused' };
  if (opened.kind === 'undetermined') throw opened.cause;
  const { handle } = opened;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size !== content.length) return { kind: 'changed' };
    const { executable } = input.operation;
    if (executable !== undefined && executableBitOf(stats.mode, process.platform) !== executable)
      return { kind: 'changed' };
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
    if (created.value.kind !== 'upload') return { kind: 'transient' };
    const { id: uploadId, mode, partSize, partCount } = created.value;
    const discard = async (): Promise<void> => {
      await clientFor(true)
        .delete(uploadId)
        .catch(() => undefined);
    };
    try {
      input.onCreated?.(uploadId, partCount);
    } catch (error) {
      await discard();
      throw error;
    }
    try {
      const whole = createHash('sha256');
      const partSha256s: string[] = [];
      for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
        const range = uploadPartRange(
          { mode, size: content.length, partSize, partCount },
          partNumber,
        );
        if (range === undefined) {
          await discard();
          return { kind: 'transient' };
        }
        const bytes = new Uint8Array(range.end - range.start);
        admission.assert();
        const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, range.start);
        if (bytesRead !== bytes.byteLength) {
          await discard();
          return { kind: 'changed' };
        }
        whole.update(bytes);
        const partSha256 = createHash('sha256').update(bytes).digest('hex');
        partSha256s.push(partSha256);
        const sent = await client.putPart(uploadId, partNumber, bytes, {
          sha256: partSha256,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        admission.throwIfFailed();
        if (!sent.ok) {
          await discard();
          return refusalOf(sent);
        }
      }
      if (`sha256:${whole.digest('hex')}` !== content.digest) {
        await discard();
        return { kind: 'changed' };
      }
      const etag = etagOf(await uploadDigestOf(mode, partSha256s, partSize));
      return { kind: 'uploaded', uploadId, parts: partCount, etag };
    } catch (error) {
      await discard();
      throw error;
    }
  } finally {
    await handle.close();
  }
}

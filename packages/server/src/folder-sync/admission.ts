import {
  FOLDER_SYNC_IDENTITY_REFUSALS,
  FOLDER_SYNC_PROTOCOL,
  type FolderSyncAdmissionRefusal,
  type FolderSyncIdentity,
  isOfficialDaemonUserAgent,
  readFolderSyncIdentity,
} from '@inkeep/openknowledge-core/public-api';
import { FolderSyncIncarnationIdSchema } from '@inkeep/openknowledge-core/resource-ids';
import { getLogger } from '../runtime-logger.ts';
import type {
  FolderSyncBindingLookup,
  FolderSyncBindingRecord,
  FolderSyncStore,
} from '../storage/folder-sync-store.ts';

const FOLDER_SYNC_ENFORCEMENT_MODES = ['off', 'enforce'] as const;

export type FolderSyncEnforcement = (typeof FOLDER_SYNC_ENFORCEMENT_MODES)[number];

const FOLDER_SYNC_UPGRADE_REASONS = [
  ...FOLDER_SYNC_IDENTITY_REFUSALS,
  'binding-not-found',
  'binding-revoked',
  'stale-incarnation',
  'evidence-missing',
] as const satisfies readonly FolderSyncAdmissionRefusal[];

type FolderSyncUpgradeReason = (typeof FOLDER_SYNC_UPGRADE_REASONS)[number];

export type { FolderSyncAdmissionRefusal };

export type FolderSyncConnectionEvidence =
  | { readonly purpose: 'other' }
  | { readonly purpose: 'unverified' }
  | { readonly purpose: 'daemon-legacy'; readonly reason: FolderSyncUpgradeReason }
  | ({ readonly purpose: 'daemon-folder-sync' } & FolderSyncIdentity);

export type FolderSyncAdmittedEvidence = Exclude<
  FolderSyncConnectionEvidence,
  { readonly purpose: 'unverified' }
>;

declare const boundFolderIdentityBrand: unique symbol;

export type BoundFolderIdentity = FolderSyncIdentity & {
  readonly [boundFolderIdentityBrand]: 'BoundFolderIdentity';
};

export type BoundFolderEvidence =
  | Exclude<FolderSyncAdmittedEvidence, { readonly purpose: 'daemon-folder-sync' }>
  | ({ readonly purpose: 'daemon-folder-sync' } & BoundFolderIdentity);

export interface FolderSyncConnectionRecord {
  readonly enforcement: FolderSyncEnforcement;
  readonly evidence: FolderSyncAdmittedEvidence;
}

export type FolderSyncRestoration =
  | { readonly outcome: 'resume'; readonly evidence: FolderSyncConnectionEvidence }
  | { readonly outcome: 'reconnect' }
  | { readonly outcome: 'refused'; readonly refusal: FolderSyncAdmissionRefusal };

type FolderSyncMutationSurface =
  | 'document-socket'
  | 'legacy-path'
  | 'asset-publication'
  | 'asset-links';

interface HeaderReader {
  get(name: string): string | null;
}

export interface FolderSyncBindingReader {
  readBinding(lookup: FolderSyncBindingLookup): Promise<FolderSyncBindingRecord | undefined>;
}

export interface FolderSyncAdmission {
  readonly enforcement: FolderSyncEnforcement;
  readonly syncClients: ReadonlySet<string>;
  classify(
    headers: HeaderReader,
    principalId: string | undefined,
  ): Promise<FolderSyncAdmittedEvidence>;
  revalidate(
    evidence: FolderSyncConnectionEvidence,
    principalId: string | undefined,
  ): Promise<FolderSyncConnectionEvidence>;
  refusal(
    evidence: FolderSyncConnectionEvidence,
    surface: FolderSyncMutationSurface,
  ): FolderSyncAdmissionRefusal | undefined;
  admitRequest(
    headers: HeaderReader,
    principalId: string | undefined,
    surface: FolderSyncMutationSurface,
  ): Promise<FolderSyncAdmissionRefusal | undefined>;
  admitStaging(
    headers: HeaderReader,
    principalId: string | undefined,
    association: { readonly bindingId: string } | undefined,
  ): Promise<FolderSyncAdmissionRefusal | undefined>;
  restore(
    record: FolderSyncConnectionRecord | undefined,
    principalId: string | undefined,
  ): Promise<FolderSyncRestoration>;
  revision(): number;
  bindingsRevoked(): void;
}

const OTHER = Object.freeze({ purpose: 'other' as const });

function legacy(reason: FolderSyncUpgradeReason): FolderSyncAdmittedEvidence {
  return { purpose: 'daemon-legacy', reason };
}

function isAdmittedEvidence(value: unknown): value is FolderSyncAdmittedEvidence {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  switch (candidate.purpose) {
    case 'other':
      return Object.keys(candidate).length === 1;
    case 'daemon-legacy':
      return (
        Object.keys(candidate).length === 2 &&
        (FOLDER_SYNC_UPGRADE_REASONS as readonly unknown[]).includes(candidate.reason)
      );
    case 'daemon-folder-sync':
      return (
        Object.keys(candidate).length === 4 &&
        candidate.protocol === FOLDER_SYNC_PROTOCOL &&
        typeof candidate.bindingId === 'string' &&
        FolderSyncIncarnationIdSchema.safeParse(candidate.incarnationId).success
      );
    default:
      return false;
  }
}

export function isFolderSyncConnectionRecord(value: unknown): value is FolderSyncConnectionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Object.keys(candidate).length === 2 &&
    (FOLDER_SYNC_ENFORCEMENT_MODES as readonly unknown[]).includes(candidate.enforcement) &&
    isAdmittedEvidence(candidate.evidence)
  );
}

export interface FolderSyncCredential {
  readonly principalId: string | undefined;
  readonly sessionId?: string | undefined;
  readonly clientId?: string | undefined;
  readonly effectiveActor: 'principal' | 'agent';
}

const boundFolderAdmissions = new WeakSet<FolderSyncAdmission>();

function heldBySyncClient(
  syncClients: ReadonlySet<string>,
  credential: FolderSyncCredential,
): boolean {
  return (
    credential.sessionId === undefined &&
    credential.clientId !== undefined &&
    syncClients.has(credential.clientId)
  );
}

export async function boundFolderEvidence(
  admission: FolderSyncAdmission | undefined,
  headers: HeaderReader,
  credential: FolderSyncCredential,
): Promise<BoundFolderEvidence> {
  if (
    admission === undefined ||
    !boundFolderAdmissions.has(admission) ||
    credential.effectiveActor !== 'principal' ||
    !heldBySyncClient(admission.syncClients, credential)
  )
    return OTHER;
  const evidence = await admission.classify(headers, credential.principalId);
  // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- the one minting site: classify ran only for a bearer the sync client holds
  return evidence as BoundFolderEvidence;
}

export async function boundFolderIdentityOf(
  admission: FolderSyncAdmission | undefined,
  headers: HeaderReader,
  credential: FolderSyncCredential,
): Promise<BoundFolderIdentity | undefined> {
  const evidence = await boundFolderEvidence(admission, headers, credential);
  return evidence.purpose === 'daemon-folder-sync' ? evidence : undefined;
}

export function parseFolderSyncEnforcement(value: string | undefined): FolderSyncEnforcement {
  const trimmed = value?.trim();
  if (trimmed === 'enforce') return 'enforce';
  if (trimmed !== undefined && trimmed !== '' && trimmed !== 'off')
    getLogger('folder-sync').warn(
      { event: 'folder-sync.enforcement.unrecognized' },
      'OK_SERVER_FOLDER_SYNC_ENFORCEMENT is neither off nor enforce, so folder sync enforcement stays off',
    );
  return 'off';
}

export function createFolderSyncAdmission(options: {
  readonly enforcement?: FolderSyncEnforcement;
  readonly bindings?: FolderSyncBindingReader;
  readonly syncClients?: ReadonlySet<string>;
}): FolderSyncAdmission {
  const enforcement = options.enforcement ?? 'off';
  const syncClients = options.syncClients ?? new Set<string>();
  const { bindings } = options;
  const log = getLogger('folder-sync');
  let revision = 0;
  const validate = async (
    identity: FolderSyncIdentity,
    principalId: string | undefined,
  ): Promise<FolderSyncAdmittedEvidence> => {
    const binding =
      principalId === undefined
        ? undefined
        : await bindings?.readBinding({ principalId, bindingId: identity.bindingId });
    if (binding === undefined) return legacy('binding-not-found');
    if (binding.status !== 'active') return legacy('binding-revoked');
    if (binding.incarnationId !== identity.incarnationId) return legacy('stale-incarnation');
    if (binding.protocol !== FOLDER_SYNC_PROTOCOL) return legacy('protocol-unsupported');
    return {
      purpose: 'daemon-folder-sync',
      protocol: FOLDER_SYNC_PROTOCOL,
      bindingId: binding.bindingId,
      incarnationId: binding.incarnationId,
    };
  };
  const classify = async (
    headers: HeaderReader,
    principalId: string | undefined,
  ): Promise<FolderSyncAdmittedEvidence> => {
    if (!isOfficialDaemonUserAgent(headers.get('user-agent'))) return OTHER;
    const reading = readFolderSyncIdentity(headers);
    if (reading.kind === 'refused') return legacy(reading.reason);
    return validate(reading.identity, principalId);
  };
  const refusalUnder = (
    mode: FolderSyncEnforcement,
    evidence: FolderSyncConnectionEvidence,
    surface: FolderSyncMutationSurface,
  ): FolderSyncAdmissionRefusal | undefined => {
    if (mode === 'off') return undefined;
    switch (evidence.purpose) {
      case 'other':
        return undefined;
      case 'unverified':
        return 'evidence-missing';
      case 'daemon-legacy':
        return evidence.reason;
      case 'daemon-folder-sync':
        return surface === 'legacy-path' || surface === 'asset-publication'
          ? 'operation-required'
          : undefined;
    }
    const unknown: never = evidence;
    throw new Error(`Unknown folder sync connection evidence ${JSON.stringify(unknown)}`);
  };
  const logRefusal = (surface: string, refused: FolderSyncAdmissionRefusal | undefined) => {
    if (refused !== undefined)
      log.warn(
        { event: 'folder-sync.request.refused', surface, reason: refused },
        'A folder sync client was refused a change it may not make through this route',
      );
    return refused;
  };
  const refusal = (evidence: FolderSyncConnectionEvidence, surface: FolderSyncMutationSurface) =>
    refusalUnder(enforcement, evidence, surface);
  const revalidate = (
    evidence: FolderSyncConnectionEvidence,
    principalId: string | undefined,
  ): Promise<FolderSyncConnectionEvidence> =>
    evidence.purpose === 'daemon-folder-sync'
      ? validate(evidence, principalId)
      : Promise.resolve(evidence);
  const admission: FolderSyncAdmission = {
    enforcement,
    syncClients,
    classify,
    revalidate,
    refusal,
    async admitRequest(headers, principalId, surface) {
      if (enforcement === 'off' || !isOfficialDaemonUserAgent(headers.get('user-agent')))
        return undefined;
      return logRefusal(surface, refusal(await classify(headers, principalId), surface));
    },
    async admitStaging(headers, principalId, association) {
      if (enforcement === 'off' || !isOfficialDaemonUserAgent(headers.get('user-agent')))
        return undefined;
      const evidence = await classify(headers, principalId);
      if (evidence.purpose !== 'daemon-folder-sync')
        return logRefusal('asset-staging', refusal(evidence, 'asset-publication'));
      return logRefusal(
        'asset-staging',
        association?.bindingId === evidence.bindingId ? undefined : 'operation-required',
      );
    },
    async restore(record, principalId) {
      if (record === undefined)
        return enforcement === 'enforce'
          ? { outcome: 'reconnect' }
          : { outcome: 'resume', evidence: { purpose: 'unverified' } };
      const evidence = await revalidate(record.evidence, principalId);
      const refused = refusal(evidence, 'document-socket');
      if (refused === undefined) return { outcome: 'resume', evidence };
      const wasWritable =
        refusalUnder(record.enforcement, record.evidence, 'document-socket') === undefined;
      return wasWritable
        ? { outcome: 'refused', refusal: refused }
        : { outcome: 'resume', evidence };
    },
    revision: () => revision,
    bindingsRevoked() {
      revision += 1;
    },
  };
  boundFolderAdmissions.add(admission);
  return admission;
}

export function observeFolderSyncRevocations(
  store: FolderSyncStore,
  admission: Pick<FolderSyncAdmission, 'bindingsRevoked'>,
): FolderSyncStore {
  return {
    ...store,
    async replaceBinding(replacement) {
      const result = await store.replaceBinding(replacement);
      if (result.ok) admission.bindingsRevoked();
      return result;
    },
  };
}

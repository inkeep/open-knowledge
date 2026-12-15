import type { UploadDigest } from '../schemas/api/uploads.ts';
import type { FolderSyncOperationKind } from './families/folder-sync.ts';
import type { FolderSyncTerminalSummary } from './folder-sync-protocol.ts';
import { readSnakeCaseEnumValue } from './response-enum.ts';

const LAUNCH_OPERATION_KINDS = {
  document_create: 'document-create',
  document_update: 'document-update',
  document_rename: 'document-rename',
  document_delete: 'document-delete',
  asset_create: 'asset-create',
  asset_update: 'asset-update',
  asset_rename: 'asset-rename',
  asset_delete: 'asset-delete',
  symlink_create: 'symlink-create',
  symlink_delete: 'symlink-delete',
  folder_delete: 'folder-delete',
  document_mode: 'document_mode',
} as const satisfies Record<FolderSyncOperationKind, string>;

const PUBLISHED_OPERATION_KINDS = Object.keys(LAUNCH_OPERATION_KINDS);

const LAUNCH_EXPECTATION_KINDS: ReadonlyMap<string, string> = new Map([
  ['after_operation', 'afterOperation'],
]);

const LAUNCH_PARENT_KINDS: ReadonlyMap<string, string> = new Map([['new_folder', 'new-folder']]);

function reversed(spellings: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  return new Map([...spellings].map(([published, launch]) => [launch, published]));
}

interface Spellings {
  readonly operationKind: (kind: string) => string | undefined;
  readonly expectationKinds: ReadonlyMap<string, string>;
  readonly parentKinds: ReadonlyMap<string, string>;
}

const LAUNCH_OPERATION_KIND_SPELLINGS: ReadonlyMap<string, string> = new Map(
  Object.entries(LAUNCH_OPERATION_KINDS),
);

const TO_LAUNCH: Spellings = {
  operationKind: (kind) => LAUNCH_OPERATION_KIND_SPELLINGS.get(kind),
  expectationKinds: LAUNCH_EXPECTATION_KINDS,
  parentKinds: LAUNCH_PARENT_KINDS,
};

const TO_PUBLISHED: Spellings = {
  operationKind: (kind) => readSnakeCaseEnumValue(PUBLISHED_OPERATION_KINDS, kind),
  expectationKinds: reversed(LAUNCH_EXPECTATION_KINDS),
  parentKinds: reversed(LAUNCH_PARENT_KINDS),
};

type PlainRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function respelled(value: unknown, field: string, spellings: ReadonlyMap<string, string>): unknown {
  if (!isRecord(value)) return value;
  const current = value[field];
  const next = typeof current === 'string' ? spellings.get(current) : undefined;
  return next === undefined ? value : { ...value, [field]: next };
}

function spelledResource(resource: unknown, spellings: Spellings): unknown {
  if (!isRecord(resource) || resource.kind !== 'path') return resource;
  return { ...resource, parent: respelled(resource.parent, 'kind', spellings.parentKinds) };
}

function spelledGuard(guard: unknown, spellings: Spellings): unknown {
  if (!isRecord(guard)) return guard;
  return {
    ...guard,
    resource: spelledResource(guard.resource, spellings),
    expected: respelled(guard.expected, 'kind', spellings.expectationKinds),
  };
}

const GUARD_FIELDS = ['item', 'destination', 'symlink', 'folder'] as const;

function spelledOperation(operation: unknown, spellings: Spellings): unknown {
  if (!isRecord(operation)) return operation;
  const kind =
    typeof operation.kind === 'string' ? spellings.operationKind(operation.kind) : undefined;
  const spelled: Record<string, unknown> =
    kind === undefined ? { ...operation } : { ...operation, kind };
  if (Array.isArray(operation.guards))
    spelled.guards = operation.guards.map((guard: unknown) => spelledGuard(guard, spellings));
  for (const field of GUARD_FIELDS)
    if (Object.hasOwn(operation, field)) spelled[field] = spelledGuard(operation[field], spellings);
  return spelled;
}

function spelledReceipt(receipt: unknown, spellings: Spellings): unknown {
  if (!isRecord(receipt) || !Array.isArray(receipt.produced)) return receipt;
  return {
    ...receipt,
    produced: receipt.produced.map((production: unknown) =>
      isRecord(production)
        ? { ...production, resource: spelledResource(production.resource, spellings) }
        : production,
    ),
  };
}

export function earlierSpelledFolderSyncOperationKind(kind: FolderSyncOperationKind): string {
  return LAUNCH_OPERATION_KINDS[kind];
}

export function earlierSpelledFolderSyncOperation(operation: unknown): unknown {
  return spelledOperation(operation, TO_LAUNCH);
}

export function earlierSpelledFolderSyncReceipt(receipt: unknown): unknown {
  return spelledReceipt(receipt, TO_LAUNCH);
}

export type StoredAssetDigest =
  | Extract<UploadDigest, { readonly kind: 'sha256' }>
  | (Omit<Extract<UploadDigest, { readonly kind: 'sha256_parts' }>, 'kind'> & {
      readonly kind: 'sha256-parts';
    });

export function earlierSpelledAssetDigest(digest: UploadDigest): StoredAssetDigest {
  return digest.kind === 'sha256_parts' ? { ...digest, kind: 'sha256-parts' } : digest;
}

export function earlierSpelledFolderSyncSummary(summary: FolderSyncTerminalSummary): unknown {
  return {
    ...summary,
    operations: summary.operations.map((outcome) =>
      outcome.state === 'applied'
        ? { ...outcome, receipt: spelledReceipt(outcome.receipt, TO_LAUNCH) }
        : outcome,
    ),
  };
}

export function storedFolderSyncOperation(stored: unknown): unknown {
  return spelledOperation(stored, TO_PUBLISHED);
}

export function storedFolderSyncReceipt(stored: unknown): unknown {
  return spelledReceipt(stored, TO_PUBLISHED);
}

const STORED_ASSET_DIGEST_KINDS: ReadonlyMap<string, string> = new Map([
  ['sha256-parts', 'sha256_parts'],
]);

export function storedAssetDigest(stored: unknown): unknown {
  return respelled(stored, 'kind', STORED_ASSET_DIGEST_KINDS);
}

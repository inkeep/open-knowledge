import { createHash } from 'node:crypto';
import { isTextDocumentName } from '@inkeep/openknowledge-core';
import { conflictCopyName } from '@inkeep/openknowledge-core/asset-naming';
import { SKILL_FILE_ASSET_EXT } from '@inkeep/openknowledge-core/asset-type';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { personActor, SYSTEM_ACTOR } from './identity/resolve-actor.ts';
import { classifyOperationError } from './operation-tracing.ts';
import { STORED_TEXT_FILE_MIGRATION_SESSION } from './own-entry-sessions.ts';
import { getLogger } from './runtime-logger.ts';
import type { DocId } from './storage/doc-id.ts';
import type { DocRegistry, FolderNode } from './storage/providers.ts';
import type {
  StoredFileToDocumentRequest,
  StoredFileToDocumentResult,
} from './stored-file-to-document.ts';
import type { StoredFileCaller, StoredFileWrite, StoredFileWriteResult } from './stored-files.ts';

const log = getLogger('stored-text-file-migration');

export const STORED_TEXT_FILE_MIGRATION_MARKER = 'stored-text-file-migration-v1';
export const STORED_TEXT_FILE_MIGRATION_FAILURES = 'stored-text-file-migration-failures-v1';
export const STORED_SKILL_TEXT_FILE_MIGRATION_MARKER = 'stored-skill-text-file-migration-v1';
export const STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES =
  'stored-skill-text-file-migration-failures-v1';

const DOCUMENTS_CONVERTED_TO_FILES_SESSION = 'text-document-migration';

const MIGRATION_ATTRIBUTION = {
  actor: 'openknowledge-service',
  session: STORED_TEXT_FILE_MIGRATION_SESSION,
  summary: undefined,
  writer: SYSTEM_ACTOR,
} as const;

function heldEditAttribution(held: HeldStoredFileEdit | undefined) {
  return held?.principalId === undefined
    ? MIGRATION_ATTRIBUTION
    : { ...MIGRATION_ATTRIBUTION, actor: held.principalId, writer: personActor(held.principalId) };
}

function heldEditCaller(held: HeldStoredFileEdit): StoredFileCaller {
  return { attribution: heldEditAttribution(held) };
}

export interface HeldStoredFileEdit {
  readonly text: string;
  readonly baseEtag: string;
  readonly principalId?: string;
  readonly conflictCopy?: HeldStoredFileConflictCopy;
}

export interface HeldStoredFileConflictCopy {
  readonly version: 1;
  readonly intentId: string;
  readonly sourcePath: string;
  readonly outputPath: string;
}

type HeldStoredFileEditReservationResult =
  | { readonly kind: 'reserved'; readonly edit: HeldStoredFileEdit }
  | { readonly kind: 'changed' }
  | { readonly kind: 'invalid' };

type HeldStoredFileEditRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'valid'; readonly edit: HeldStoredFileEdit }
  | { readonly kind: 'invalid' };

export interface HeldStoredFileEdits {
  readonly read: (assetId: string) => Promise<HeldStoredFileEditRead>;
  readonly reserveConflictCopy: (
    assetId: string,
    expected: HeldStoredFileEdit,
    conflictCopy: HeldStoredFileConflictCopy,
  ) => Promise<HeldStoredFileEditReservationResult>;
  readonly clearConflictCopy: (
    assetId: string,
    expected: HeldStoredFileEdit,
  ) => Promise<'cleared' | 'changed' | 'invalid'>;
  readonly drop: (assetId: string) => Promise<void>;
  readonly heldAssetIds: () => readonly string[];
}

export interface MigrationMarkers {
  get(key: StoredTextFileMigrationMarkerKey): unknown;
  put<Key extends StoredTextFileMigrationMarkerKey>(
    key: Key,
    value: StoredTextFileMigrationMarkerValues[Key],
  ): void;
}

interface StoredTextFileMigrationHost {
  readonly projectId: string;
  readonly markers: MigrationMarkers;
  readonly registry: Pick<DocRegistry, 'folderGraph'> &
    Required<Pick<DocRegistry, 'catalogEventsOfSession'>>;
  readonly heldEdits: HeldStoredFileEdits;
  readonly storedFileAt: (
    path: string,
  ) => { readonly assetId: string; readonly sha256: string } | undefined;
  readonly swap: (request: StoredFileToDocumentRequest) => Promise<StoredFileToDocumentResult>;
  readonly writeStoredFile: (
    write: StoredFileWrite,
    caller: StoredFileCaller,
  ) => Promise<StoredFileWriteResult>;
}

export interface StoredTextFileMigrationCounts {
  readonly restored: number;
  readonly converted: number;
  readonly notRestorable: number;
  readonly keptAsFile: number;
  readonly ineligible: number;
  readonly failed: number;
}

export interface StoredSkillTextFileMigrationCounts {
  readonly converted: number;
  readonly keptAsFile: number;
  readonly failed: number;
}

interface StoredTextFileMigrationMarkerValues {
  readonly [STORED_TEXT_FILE_MIGRATION_MARKER]: StoredTextFileMigrationCounts;
  readonly [STORED_TEXT_FILE_MIGRATION_FAILURES]: readonly string[];
  readonly [STORED_SKILL_TEXT_FILE_MIGRATION_MARKER]: StoredSkillTextFileMigrationCounts;
  readonly [STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES]: readonly string[];
}

type StoredTextFileMigrationMarkerKey = keyof StoredTextFileMigrationMarkerValues;

export class InvalidStoredTextFileMigrationMarkerError extends Error {
  readonly marker: StoredTextFileMigrationMarkerKey;

  constructor(marker: StoredTextFileMigrationMarkerKey) {
    super(`Stored text file migration marker ${marker} is invalid`);
    this.name = 'InvalidStoredTextFileMigrationMarkerError';
    this.marker = marker;
  }
}

function isMigrationCounts(value: unknown): value is StoredTextFileMigrationCounts {
  if (typeof value !== 'object' || value === null) return false;
  return ['restored', 'converted', 'notRestorable', 'keptAsFile', 'ineligible', 'failed'].every(
    (field) => {
      const count = Reflect.get(value, field);
      return typeof count === 'number' && Number.isInteger(count) && count >= 0;
    },
  );
}

function readMigrationCompletion(
  markers: MigrationMarkers,
): StoredTextFileMigrationCounts | undefined {
  const value = markers.get(STORED_TEXT_FILE_MIGRATION_MARKER);
  if (value === undefined) return undefined;
  if (!isMigrationCounts(value) || value.failed !== 0)
    throw new InvalidStoredTextFileMigrationMarkerError(STORED_TEXT_FILE_MIGRATION_MARKER);
  return value;
}

function persistedFailedAssetIds(
  markers: MigrationMarkers,
  key:
    | typeof STORED_TEXT_FILE_MIGRATION_FAILURES
    | typeof STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES,
): readonly string[] {
  const value = markers.get(key);
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string'))
    throw new InvalidStoredTextFileMigrationMarkerError(key);
  return value;
}

export function failedStoredTextFileMigrationAssetIds(
  markers: MigrationMarkers | undefined,
): ReadonlySet<string> {
  if (markers === undefined) return new Set();
  return new Set([
    ...persistedFailedAssetIds(markers, STORED_TEXT_FILE_MIGRATION_FAILURES),
    ...persistedFailedAssetIds(markers, STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES),
  ]);
}

export type StoredTextFileMigrationRun =
  | { readonly kind: 'already-done' }
  | { readonly kind: 'ran'; readonly counts: StoredTextFileMigrationCounts };

type StoredTextFileMigrationFailureReason =
  | 'changed'
  | 'conflict-copy-busy'
  | 'conflict-copy-output-changed'
  | 'conflict-copy-output-unowned'
  | 'conflict-copy-refused'
  | 'conflict-copy-reservation-changed'
  | 'conflict-copy-reservation-invalid'
  | 'error'
  | 'held-edit-busy'
  | 'held-edit-refused'
  | 'invalid-held-edit'
  | 'not-found'
  | 'not-restorable';

type FileOutcome =
  | 'restored'
  | 'converted'
  | 'not-restorable'
  | 'kept-as-file'
  | 'ineligible'
  | { readonly kind: 'failed'; readonly reason: StoredTextFileMigrationFailureReason };

type StoredTextFileMigrationStage = 'held-read' | 'held-drop' | 'conflict-copy' | 'place';

interface StoredTextFile {
  readonly path: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly etag: string;
  readonly storedLeaf: string;
}

async function documentsConvertedToFiles(
  registry: StoredTextFileMigrationHost['registry'],
): Promise<ReadonlyMap<string, DocId>> {
  const events = await registry.catalogEventsOfSession(DOCUMENTS_CONVERTED_TO_FILES_SESSION);
  const deleted = new Map<string, DocId[]>();
  const created = new Map<string, string[]>();
  for (const event of events) {
    if (event.op === 'delete' && event.docId !== null && event.fromName !== null)
      deleted.set(event.fromName, [...(deleted.get(event.fromName) ?? []), event.docId]);
    else if (event.op === 'create' && event.assetId !== null && event.toName !== null)
      created.set(event.toName, [...(created.get(event.toName) ?? []), event.assetId]);
  }
  const byFile = new Map<string, DocId>();
  for (const [path, docIds] of deleted) {
    const assetIds = created.get(path) ?? [];
    docIds.forEach((docId, index) => {
      const assetId = assetIds[index];
      if (assetId !== undefined) byFile.set(assetId, docId);
    });
  }
  return byFile;
}

function storedTextFiles(graph: readonly FolderNode[]): StoredTextFile[] {
  const files: StoredTextFile[] = [];
  for (const folder of graph)
    for (const asset of folder.assets ?? []) {
      if (asset.state !== undefined || !isTextDocumentName(asset.path)) continue;
      const { assetId, sha256, etag, storedLeaf } = asset;
      if (
        assetId === undefined ||
        sha256 === undefined ||
        etag === undefined ||
        storedLeaf === undefined
      )
        continue;
      files.push({ path: asset.path, assetId, sha256, etag, storedLeaf });
    }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function failed(reason: StoredTextFileMigrationFailureReason): Extract<FileOutcome, object> {
  return { kind: 'failed', reason };
}

function conflictActorOf(held: HeldStoredFileEdit): string {
  return held.principalId === undefined
    ? MIGRATION_ATTRIBUTION.actor
    : createHash('sha256').update(held.principalId).digest('hex').slice(0, 8);
}

function heldTextSha256(held: HeldStoredFileEdit): string {
  return createHash('sha256').update(held.text).digest('hex');
}

function conflictCopyIntent(file: StoredTextFile, held: HeldStoredFileEdit): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        1,
        file.assetId,
        file.path,
        heldTextSha256(held),
        held.baseEtag,
        held.principalId ?? null,
      ]),
    )
    .digest('hex');
}

function matchingConflictCopy(
  file: StoredTextFile,
  held: HeldStoredFileEdit,
): HeldStoredFileConflictCopy | undefined {
  const conflictCopy = held.conflictCopy;
  return conflictCopy?.version === 1 &&
    conflictCopy.sourcePath === file.path &&
    conflictCopy.intentId === conflictCopyIntent(file, held)
    ? conflictCopy
    : undefined;
}

async function reservedConflictCopy(
  host: StoredTextFileMigrationHost,
  file: StoredTextFile,
  held: HeldStoredFileEdit,
): Promise<HeldStoredFileEditReservationResult | { readonly kind: 'occupied' }> {
  if (held.conflictCopy !== undefined) {
    return matchingConflictCopy(file, held) === undefined
      ? { kind: 'changed' }
      : { kind: 'reserved', edit: held };
  }
  const outputPath = conflictCopyName(file.path, new Date(), conflictActorOf(held));
  if (host.storedFileAt(outputPath) !== undefined) return { kind: 'occupied' };
  return host.heldEdits.reserveConflictCopy(file.assetId, held, {
    version: 1,
    intentId: conflictCopyIntent(file, held),
    sourcePath: file.path,
    outputPath,
  });
}

function migrationCreatedAsset(
  events: readonly {
    readonly op: string;
    readonly assetId: string | null;
    readonly toName: string | null;
  }[],
  assetId: string,
  path: string,
): boolean {
  return events.some(
    (event) => event.op === 'create' && event.assetId === assetId && event.toName === path,
  );
}

async function keepAsConflictCopy(
  host: StoredTextFileMigrationHost,
  file: StoredTextFile,
  held: HeldStoredFileEdit,
  migrationEvents: readonly {
    readonly op: string;
    readonly assetId: string | null;
    readonly toName: string | null;
  }[],
): Promise<FileOutcome | undefined> {
  const reservation = await reservedConflictCopy(host, file, held);
  if (reservation.kind === 'invalid') return failed('conflict-copy-reservation-invalid');
  if (reservation.kind === 'changed') return failed('conflict-copy-reservation-changed');
  if (reservation.kind === 'occupied') return failed('conflict-copy-output-changed');
  const reserved = reservation.edit;
  const conflictCopy = matchingConflictCopy(file, reserved);
  if (conflictCopy === undefined) return failed('conflict-copy-reservation-changed');
  const expectedSha256 = heldTextSha256(reserved);
  const existing = host.storedFileAt(conflictCopy.outputPath);
  if (existing !== undefined) {
    if (existing.sha256 !== expectedSha256) return failed('conflict-copy-output-changed');
    if (!migrationCreatedAsset(migrationEvents, existing.assetId, conflictCopy.outputPath))
      return failed('conflict-copy-output-unowned');
    await host.heldEdits.drop(file.assetId);
    return undefined;
  }
  const copied = await host.writeStoredFile(
    {
      path: conflictCopy.outputPath,
      bytes: new TextEncoder().encode(reserved.text),
    },
    heldEditCaller(reserved),
  );
  if (!copied.ok) {
    const cleared = await host.heldEdits.clearConflictCopy(file.assetId, reserved);
    if (cleared === 'invalid') return failed('conflict-copy-reservation-invalid');
    if (cleared === 'changed') return failed('conflict-copy-reservation-changed');
    return failed(`conflict-copy-${copied.reason}`);
  }
  await host.heldEdits.drop(file.assetId);
  return undefined;
}

async function saveHeldEdit(
  host: StoredTextFileMigrationHost,
  file: StoredTextFile,
  held: HeldStoredFileEdit,
): Promise<FileOutcome> {
  const saved = await host.writeStoredFile(
    {
      path: file.path,
      bytes: new TextEncoder().encode(held.text),
      replaces: { sha256: file.sha256 },
    },
    heldEditCaller(held),
  );
  if (!saved.ok) return failed(`held-edit-${saved.reason}`);
  await host.heldEdits.drop(file.assetId);
  return 'kept-as-file';
}

function convertedWithoutRestoring(): 'not-restorable' {
  return 'not-restorable';
}

function staysStored(
  reason: Extract<StoredFileToDocumentResult, { readonly ok: false }>['reason'],
): reason is 'ineligible' | 'not-utf8' | 'too-large' {
  return reason === 'ineligible' || reason === 'not-utf8' || reason === 'too-large';
}

async function placeFile(
  host: StoredTextFileMigrationHost,
  file: StoredTextFile,
  held: HeldStoredFileEdit | undefined,
  converted: ReadonlyMap<string, DocId>,
): Promise<FileOutcome> {
  const request: StoredFileToDocumentRequest = {
    path: storedDocumentPath(file.path),
    attribution: heldEditAttribution(held),
    ...(held === undefined ? {} : { heldText: held.text }),
  };
  const restores = converted.get(file.assetId);
  let swapped = await host.swap(restores === undefined ? request : { ...request, restores });
  const unrestorable =
    restores !== undefined && !swapped.ok && swapped.reason === 'not-restorable'
      ? restores
      : undefined;
  if (unrestorable !== undefined) swapped = await host.swap(request);
  if (!swapped.ok) {
    if (staysStored(swapped.reason))
      return held === undefined ? 'ineligible' : saveHeldEdit(host, file, held);
    if (swapped.reason !== 'page-sibling' && swapped.reason !== 'occupied')
      return failed(swapped.reason);
    return held === undefined ? 'kept-as-file' : saveHeldEdit(host, file, held);
  }
  if (held !== undefined) await host.heldEdits.drop(file.assetId);
  if (swapped.state === 'restored') return 'restored';
  return unrestorable === undefined ? 'converted' : convertedWithoutRestoring();
}

async function migrateFile(
  host: StoredTextFileMigrationHost,
  file: StoredTextFile,
  converted: ReadonlyMap<string, DocId>,
  migrationEvents: readonly {
    readonly op: string;
    readonly assetId: string | null;
    readonly toName: string | null;
  }[],
): Promise<FileOutcome> {
  let stage: StoredTextFileMigrationStage = 'held-read';
  try {
    const reading = await host.heldEdits.read(file.assetId);
    if (reading.kind === 'invalid') return failed('invalid-held-edit');
    const held = reading.kind === 'valid' ? reading.edit : undefined;
    if (held === undefined || held.baseEtag === file.etag) {
      stage = 'place';
      return await placeFile(host, file, held, converted);
    }
    if (heldTextSha256(held) === file.sha256) {
      stage = 'held-drop';
      await host.heldEdits.drop(file.assetId);
      stage = 'place';
      return await placeFile(host, file, undefined, converted);
    }
    stage = 'conflict-copy';
    const copyFailure = await keepAsConflictCopy(host, file, held, migrationEvents);
    if (copyFailure !== undefined) return copyFailure;
    stage = 'place';
    return await placeFile(host, file, undefined, converted);
  } catch (error) {
    log.warn(
      {
        event: 'storage.stored_text_file_migration_file_failed',
        brainId: host.projectId,
        stage,
        error_kind: classifyOperationError(error),
      },
      'a stored text file could not be migrated to a document; it stays a stored file and the migration retries it at the next cold start',
    );
    return failed('error');
  }
}

async function dropEditsHeldForRetiredFiles(host: StoredTextFileMigrationHost): Promise<void> {
  const { heldEdits } = host;
  const stored = new Set<string>();
  for (const folder of host.registry.folderGraph())
    for (const asset of folder.assets ?? [])
      if (asset.assetId !== undefined) stored.add(asset.assetId);
  for (const assetId of heldEdits.heldAssetIds())
    if (!stored.has(assetId)) await heldEdits.drop(assetId);
}

export async function migrateStoredTextFilesToDocuments(
  host: StoredTextFileMigrationHost,
): Promise<StoredTextFileMigrationRun> {
  if (readMigrationCompletion(host.markers) !== undefined) return { kind: 'already-done' };
  const [converted, migrationEvents] = await Promise.all([
    documentsConvertedToFiles(host.registry),
    host.registry.catalogEventsOfSession(STORED_TEXT_FILE_MIGRATION_SESSION),
  ]);
  const tally = {
    restored: 0,
    converted: 0,
    'not-restorable': 0,
    'kept-as-file': 0,
    ineligible: 0,
  };
  const failureReasons: Record<StoredTextFileMigrationFailureReason, number> = {
    changed: 0,
    'conflict-copy-busy': 0,
    'conflict-copy-output-changed': 0,
    'conflict-copy-output-unowned': 0,
    'conflict-copy-refused': 0,
    'conflict-copy-reservation-changed': 0,
    'conflict-copy-reservation-invalid': 0,
    error: 0,
    'held-edit-busy': 0,
    'held-edit-refused': 0,
    'invalid-held-edit': 0,
    'not-found': 0,
    'not-restorable': 0,
  };
  const failedAssetIds: string[] = [];
  for (const file of storedTextFiles(host.registry.folderGraph())) {
    const outcome = await migrateFile(host, file, converted, migrationEvents);
    if (typeof outcome === 'string') tally[outcome] += 1;
    else {
      failureReasons[outcome.reason] += 1;
      failedAssetIds.push(file.assetId);
    }
  }
  host.markers.put(STORED_TEXT_FILE_MIGRATION_FAILURES, failedAssetIds);
  await dropEditsHeldForRetiredFiles(host);
  const counts: StoredTextFileMigrationCounts = {
    restored: tally.restored,
    converted: tally.converted,
    notRestorable: tally['not-restorable'],
    keptAsFile: tally['kept-as-file'],
    ineligible: tally.ineligible,
    failed: failedAssetIds.length,
  };
  log[counts.failed === 0 ? 'info' : 'warn'](
    {
      event: 'storage.stored_text_file_migration',
      brainId: host.projectId,
      ...counts,
      failureReasons,
    },
    'the one-time migration of stored text files to documents ran',
  );
  if (counts.failed === 0) host.markers.put(STORED_TEXT_FILE_MIGRATION_MARKER, counts);
  return { kind: 'ran', counts };
}

function storedSkillTextFiles(
  graph: readonly FolderNode[],
): { readonly path: string; readonly assetId: string }[] {
  return graph
    .flatMap((folder) => folder.assets ?? [])
    .flatMap(({ state, ext, path, assetId }) =>
      state === undefined &&
      ext === SKILL_FILE_ASSET_EXT &&
      isTextDocumentName(path) &&
      assetId !== undefined
        ? [{ path, assetId }]
        : [],
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function convertStoredSkillTextFile(
  host: Pick<StoredTextFileMigrationHost, 'projectId' | 'swap'>,
  path: string,
): Promise<'converted' | 'kept-as-file' | 'failed'> {
  try {
    const swapped = await host.swap({
      path: storedDocumentPath(path),
      attribution: MIGRATION_ATTRIBUTION,
    });
    if (swapped.ok) return 'converted';
    if (
      staysStored(swapped.reason) ||
      swapped.reason === 'page-sibling' ||
      swapped.reason === 'occupied'
    )
      return 'kept-as-file';
    log.warn(
      {
        event: 'storage.stored_skill_text_file_migration_file_refused',
        brainId: host.projectId,
        reason: swapped.reason,
      },
      'a stored skill text file could not be migrated to a document; it stays a stored file and the migration retries it at the next cold start',
    );
    return 'failed';
  } catch (error) {
    log.warn(
      {
        event: 'storage.stored_skill_text_file_migration_file_failed',
        brainId: host.projectId,
        error_kind: classifyOperationError(error),
      },
      'a stored skill text file could not be migrated to a document; it stays a stored file and the migration retries it at the next cold start',
    );
    return 'failed';
  }
}

export async function migrateStoredSkillTextFilesToDocuments(
  host: Pick<StoredTextFileMigrationHost, 'projectId' | 'markers' | 'swap'> & {
    readonly registry: Pick<DocRegistry, 'folderGraph'>;
  },
): Promise<'already-done' | StoredSkillTextFileMigrationCounts> {
  if (host.markers.get(STORED_SKILL_TEXT_FILE_MIGRATION_MARKER) !== undefined)
    return 'already-done';
  const tally = { converted: 0, 'kept-as-file': 0 };
  const failedAssetIds: string[] = [];
  for (const { path, assetId } of storedSkillTextFiles(host.registry.folderGraph())) {
    const outcome = await convertStoredSkillTextFile(host, path);
    if (outcome === 'failed') failedAssetIds.push(assetId);
    else tally[outcome] += 1;
  }
  host.markers.put(STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES, failedAssetIds);
  const counts = {
    converted: tally.converted,
    keptAsFile: tally['kept-as-file'],
    failed: failedAssetIds.length,
  };
  log[counts.failed === 0 ? 'info' : 'warn'](
    { event: 'storage.stored_skill_text_file_migration', brainId: host.projectId, ...counts },
    'the one-time migration of stored skill text files to documents ran',
  );
  if (counts.failed === 0) host.markers.put(STORED_SKILL_TEXT_FILE_MIGRATION_MARKER, counts);
  return counts;
}

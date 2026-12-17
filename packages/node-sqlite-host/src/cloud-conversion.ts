import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CLOUD_INTAKE_MAX_ASSET_BYTES, carryLocalPrincipalId } from '@inkeep/openknowledge-core';
import type {
  CloudConvertBlocker,
  CloudConvertInclude,
  CloudConvertListedBlockerReason,
  CloudConvertPathSample,
  CloudConvertStaysLocalItem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type CloudConversionSettings,
  chosenBrainSettings,
  liveDocuments as liveCloudDocuments,
  NO_CLOUD_EXCLUSIONS,
  pathSample,
  planCloudImport,
  preflightDocuments,
  principalFileClaimable,
  type ReplayedDocument,
  staysLocalItem,
  tooLargeFilesItem,
} from '@inkeep/openknowledge-local-brain';
import { isProcessAlive, readServerLock } from '@inkeep/openknowledge-server';
import { assetContentTypeForPath } from '@inkeep/openknowledge-server/asset-serving';
import {
  type BrainImportBatch,
  type BrainImportManifest,
  currentMigrationTag,
  readSourceMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { createBrainSettingsStore } from '@inkeep/openknowledge-sqlite-storage/brain-settings-store';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  applyLocalBrainMigrations,
  type NodeBrainDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { writeJsonAtomically } from './json-file.ts';
import { type NamedBrain, type NamedBrainOptions, openNamedBrain } from './named-brain.ts';
import {
  type BrainMetadata,
  brainDirectory,
  type NamedBrainConversion,
  NamedBrainConversionSchema,
  type NamedBrainConversionTarget,
  NamedBrainConvertedError,
  readMetadata,
  readNamedBrainConversion,
} from './named-brain-metadata.ts';
import { type NativeBindingOptions, nativeBindingFor } from './native-binding.ts';

export interface NamedCloudBrainOptions extends NamedBrainOptions, NativeBindingOptions {
  readonly name: string;
}

export interface NamedCloudInventory {
  readonly projectName: string;
  readonly projectDescription: string;
  readonly kind: 'app-only';
  readonly localBrainId: string;
  readonly counts: {
    readonly documents: number;
    readonly historyEntries: number;
    readonly comments: number;
    readonly attachments: number;
  };
  readonly privateCommentsFromOthers: number;
  readonly readOnlyPages: CloudConvertPathSample;
  readonly staysLocal: readonly CloudConvertStaysLocalItem[];
  readonly blockers: readonly CloudConvertBlocker[];
  readonly settings: CloudConversionSettings;
}

export interface NamedCloudAttachment {
  readonly relPath: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly contentType: string;
}

export interface NamedCloudExport {
  readonly localBrainId: string;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly BrainImportBatch[];
  readonly attachments: readonly NamedCloudAttachment[];
  readonly settings: CloudConversionSettings;
}

export interface NamedOwnerLocalIds {
  readonly ids: string[];
}

function readSettings(db: BrainDb, brainId: string): Promise<CloudConversionSettings> {
  return chosenBrainSettings(createBrainSettingsStore({ db, brainId }));
}

async function readSettingsWithoutUpgrade(
  db: BrainDb,
  brainId: string,
): Promise<CloudConversionSettings> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('brain_settings', 'brain_config', 'project_config')",
  );
  const tables = new Set(rows.map((row) => row.name));
  if (tables.has('brain_settings')) return readSettings(db, brainId);
  const names = await readStoredBrainNames(db);
  if (!tables.has(names.brainConfig)) return {};
  const legacy = await db.query<{ value: string }>(
    `SELECT overrides -> '$.validation.links' AS value FROM ${names.brainConfig}
     WHERE ${names.brainId} = $1 AND overrides -> '$.validation.links' IS NOT NULL`,
    [brainId],
  );
  const values = Object.fromEntries(
    legacy.rows.map((row) => ['validation.links', JSON.parse(row.value) as unknown]),
  );
  return chosenBrainSettings({
    async load() {
      return { kind: 'stored', values };
    },
  });
}

async function openForReading(brain: NamedBrain, options: NamedCloudBrainOptions) {
  const db = openNodeSqliteDb(brain.databasePath, {
    fileMustExist: true,
    nativeBinding: nativeBindingFor(options),
  });
  try {
    await db.query('PRAGMA query_only = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function blocker(reason: CloudConvertListedBlockerReason, items: readonly string[]) {
  return items.length > 0 ? [{ reason, items: [...items] }] : [];
}

async function namedOwnerIds(
  brain: NamedBrain,
  ownerLocalIds: readonly string[] | undefined,
): Promise<Set<string>> {
  if (ownerLocalIds) return new Set(ownerLocalIds);
  return new Set((await readNamedBrainOwnerLocalIdsForCloud({ name: brain.name, brain })).ids);
}

export async function inventoryNamedBrainForCloud(
  options: NamedCloudBrainOptions & { readonly ownerLocalIds?: readonly string[] },
): Promise<NamedCloudInventory> {
  const brain = await openNamedBrain(options.name, { ...options, allowConverting: true });
  const owners = await namedOwnerIds(brain, options.ownerLocalIds);
  const db = await openForReading(brain, options);
  try {
    const source = await readSourceMigrationTag(db);
    const current = currentMigrationTag();
    const newerSchema =
      source.tag !== current.tag && source.count > current.count ? [source.tag] : [];
    const pages = await preflightDocuments(
      db,
      await liveCloudDocuments(db),
      owners,
      CLOUD_INTAKE_MAX_ASSET_BYTES,
    );
    return {
      projectName: brain.name,
      projectDescription: '',
      kind: 'app-only',
      localBrainId: brain.brainId,
      counts: {
        documents: pages.stats.documents,
        historyEntries: pages.stats.historyEntries,
        comments: pages.stats.commentThreads,
        attachments: 0,
      },
      privateCommentsFromOthers: pages.stats.privateThreadsFromOthers,
      readOnlyPages: pathSample(pages.readOnlyPages),
      staysLocal: [
        ...tooLargeFilesItem(pages.tooLargePages, CLOUD_INTAKE_MAX_ASSET_BYTES),
        ...staysLocalItem('oversized-history', pages.pagesWithOversizedHistory),
        ...staysLocalItem('oversized-comments', pages.pagesWithOversizedComments),
      ],
      blockers: blocker('schema-mismatch', newerSchema),
      settings: await readSettingsWithoutUpgrade(db, brain.brainId),
    };
  } finally {
    db.close();
  }
}

function readOnlyPageFile(page: ReplayedDocument): NamedCloudAttachment {
  const bytes = new TextEncoder().encode(page.source);
  return {
    relPath: page.document.path,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    contentType: assetContentTypeForPath(page.document.path) ?? 'application/octet-stream',
  };
}

function assertNotServed(brain: NamedBrain): void {
  const lock = readServerLock(brain.lockDir);
  if (lock && lock.pid !== process.pid && isProcessAlive(lock.pid))
    throw new Error(`SQLite brain '${brain.name}' is still being served (pid ${lock.pid})`);
}

export async function exportNamedBrainForCloud(
  options: NamedCloudBrainOptions & {
    readonly ownerLocalIds: readonly string[];
    readonly include: CloudConvertInclude;
  },
): Promise<NamedCloudExport> {
  const brain = await openNamedBrain(options.name, { ...options, allowConverting: true });
  assertNotServed(brain);
  const db: NodeBrainDb = openNodeSqliteDb(brain.databasePath, {
    fileMustExist: true,
    nativeBinding: nativeBindingFor(options),
  });
  try {
    await applyLocalBrainMigrations(db);
    const plan = await planCloudImport(db, {
      documents: await liveCloudDocuments(db),
      exclusions: NO_CLOUD_EXCLUSIONS,
      ownerLocalIds: options.ownerLocalIds,
      include: options.include,
    });
    return {
      localBrainId: brain.brainId,
      manifest: plan.manifest,
      batches: plan.batches,
      attachments: plan.readOnlyPages
        .map(readOnlyPageFile)
        .filter((file) => file.bytes.byteLength <= CLOUD_INTAKE_MAX_ASSET_BYTES),
      settings: options.include.settings ? await readSettings(db, brain.brainId) : {},
    };
  } finally {
    db.close();
  }
}

export async function readNamedBrainOwnerLocalIdsForCloud(options: {
  readonly name: string;
  readonly brainsRoot?: string;
  readonly brain?: NamedBrain;
}): Promise<NamedOwnerLocalIds> {
  const brain =
    options.brain ??
    (await openNamedBrain(options.name, {
      ...(options.brainsRoot !== undefined ? { brainsRoot: options.brainsRoot } : {}),
      allowConverting: true,
    }));
  const path = join(brain.lockDir, 'principal.json');
  let id: string | null = null;
  try {
    const stored = JSON.parse(await readFile(path, 'utf8')) as { id?: unknown };
    id = typeof stored.id === 'string' ? carryLocalPrincipalId(stored.id) : null;
  } catch {
    return { ids: [] };
  }
  if (id === null) return { ids: [] };
  return (await principalFileClaimable(brain.directory, path)) ? { ids: [id] } : { ids: [] };
}

async function rewriteConversion(
  name: string,
  options: NamedBrainOptions,
  conversion: NamedBrainConversion | null,
): Promise<void> {
  const { metadataPath, metadata } = await readMetadata(name, options);
  const next: BrainMetadata = conversion
    ? { version: 2, name: metadata.name, projectId: metadata.projectId, conversion }
    : { version: 1, name: metadata.name, projectId: metadata.projectId };
  await writeJsonAtomically(metadataPath, next);
}

async function markNamedBrainConversion(
  name: string,
  state: NamedBrainConversion['state'],
  options: NamedBrainOptions & NamedBrainConversionTarget,
): Promise<NamedBrainConversion> {
  const current = await readNamedBrainConversion(name, options);
  if (current?.state === 'converted' && state === 'converting')
    throw new NamedBrainConvertedError(name, brainDirectory(name, options), current);
  const conversion = NamedBrainConversionSchema.parse({
    state,
    projectUrl: options.projectUrl,
    cloudProjectId: options.cloudProjectId,
    attemptId: options.attemptId,
    at: new Date().toISOString(),
  });
  await rewriteConversion(name, options, conversion);
  return conversion;
}

export function markNamedBrainConverting(
  name: string,
  options: NamedBrainOptions & NamedBrainConversionTarget,
): Promise<NamedBrainConversion> {
  return markNamedBrainConversion(name, 'converting', options);
}

export function markNamedBrainConverted(
  name: string,
  options: NamedBrainOptions & NamedBrainConversionTarget,
): Promise<NamedBrainConversion> {
  return markNamedBrainConversion(name, 'converted', options);
}

export async function clearNamedBrainConversion(
  name: string,
  options: NamedBrainOptions = {},
): Promise<void> {
  await rewriteConversion(name, options, null);
}

export { readNamedBrainConversion } from './named-brain-metadata.ts';

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  boundedCauseCode,
  cloudMoveMessage,
  isBrainOpenRefusedError,
} from '@inkeep/openknowledge-core';
import {
  localBrainsFolder,
  lookupCloudFolderBinding,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  LOCATOR_VERSION_CEILING,
  type LocatorVersionCeiling,
} from '@inkeep/openknowledge-core/server';
import {
  isFilesystemRoot,
  isHomeDir,
  liveServerLockFromText,
  lockBaseUrl,
  readServerLock,
  resolveLockDir,
  type ServerLockMetadata,
} from '@inkeep/openknowledge-server';
import {
  nativeBindingRefusalReason,
  resolveCurrentNativeBinding,
  SqliteNativeBindingError,
} from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import {
  type InspectedBinding,
  inspectLocalStore,
} from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import {
  type BrainDirectoryComparison,
  compareRecordedDirectory,
  readBrainDirectoryIdentity,
} from './brain-directory-identity.ts';
import {
  aliasClaimOwner,
  LOCAL_BRAIN_SCOPE,
  readImportedMetadata,
  recordImportedBrain,
} from './brain-metadata.ts';
import { canonical } from './brain-root.ts';
import { conversionStatusSync, isConversionOf } from './conversion-read.ts';
import { earlierBrainRefusal } from './earlier-brain.ts';
import {
  errorDetail,
  hasExternalLocator,
  type ImportedBrainRoot,
  type ImportedFolderObservation,
  type ImportedFolderQuestion,
  isExternalFolderReplacement,
  observeImportedFolder,
  recordedFolderState,
} from './imported-folder-check.ts';
import { ImportedFolderReader } from './imported-folder-reader.ts';
import { type RootStat, rootIdentityOf } from './inventory.ts';
import {
  type BrainLocatorConversion,
  isBrainId,
  isMissingPathError,
  NewerBrainLocatorError,
  readBrainLocatorSync,
  UnrecognisedBrainIdError,
} from './locator.ts';
import { parseLocatorConversion } from './locator-read.ts';
import { importMappingPath, readImportMappingSync } from './mapping.ts';
import { BRAIN_DATABASE_FILE, isRegularFile, scanStateRoot } from './state-root.ts';

export interface ImportedLocalBrain {
  readonly kind: 'imported';
  readonly scope: typeof LOCAL_BRAIN_SCOPE;
  readonly alias: string;
  readonly projectId: string;
  readonly directory: string;
  readonly databasePath: string;
  readonly contentRoot: string;
  readonly projectRoot?: string;
  readonly lockDir?: string;
  readonly opening?: true;
  readonly name?: string;
  readonly description?: string;
  readonly lastOpenedAt?: number;
  readonly createdAt?: number;
}

type UnavailableReason =
  | 'newer-schema'
  | 'unreadable-database'
  | 'import-incomplete'
  | 'folder-missing'
  | 'folder-changed'
  | 'folder-unreadable'
  | 'marker-unreadable'
  | 'folder-newer-release'
  | 'not-yet-named'
  | 'unknown-layout'
  | 'database-busy'
  | 'not-answered'
  | 'legacy-database-only';

interface UnavailableEntryFields {
  readonly kind: 'unavailable';
  readonly directory: string;
  readonly alias?: string;
  readonly projectId?: string;
  readonly contentRoot?: string;
  readonly name?: string;
  readonly description?: string;
  readonly lastOpenedAt?: number;
  readonly createdAt?: number;
  readonly message: string;
}

interface EntryIdentity {
  readonly alias?: string;
  readonly projectId?: string;
  readonly contentRoot?: string;
  readonly name?: string;
  readonly description?: string;
  readonly lastOpenedAt?: number;
  readonly createdAt?: number;
}

export type UnavailableLocalBrain =
  | (UnavailableEntryFields & { readonly reason: UnavailableReason })
  | (UnavailableEntryFields & {
      readonly reason: 'converted';
      readonly projectUrl: string;
      readonly conversionState: BrainLocatorConversion['state'];
    });

export type LocalBrainEntry = ImportedLocalBrain | UnavailableLocalBrain;

interface RecordedIdentity {
  readonly projectId: string;
  readonly contentRoot: string;
  readonly alias?: string;
  readonly name?: string;
  readonly description?: string;
  readonly lastOpenedAt?: number;
  readonly createdAt?: number;
}

export interface RecordedLocalBrain extends RecordedIdentity {
  readonly kind: 'recorded';
  readonly directory: string;
}

export type LocalBrainRecord = LocalBrainEntry | RecordedLocalBrain;

export type LocalBrainLookup =
  | {
      readonly kind: 'imported';
      readonly projectId: string;
      readonly contentRoot: string;
      readonly alias?: string;
    }
  | {
      readonly kind: 'converted';
      readonly projectId: string;
      readonly alias: string;
      readonly directory: string;
      readonly conversion: BrainLocatorConversion;
    }
  | {
      readonly kind: 'legacy-database-only';
      readonly projectId: string;
      readonly alias: string;
      readonly directory: string;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unbound' }
  | { readonly kind: 'unreadable'; readonly detail: string };

export type LocalBrainFolderCheck =
  | {
      readonly kind: 'present';
      readonly contentRoot: string;
      readonly directoryIdentity: BrainDirectoryComparison;
      readonly identity: {
        readonly device: string;
        readonly inode: string;
        readonly birth: string;
      };
    }
  | { readonly kind: 'missing'; readonly contentRoot: string }
  | { readonly kind: 'changed'; readonly contentRoot: string }
  | { readonly kind: 'unreadable'; readonly contentRoot: string; readonly detail: string }
  | { readonly kind: 'no-folder' };

export interface DiscoverLocalBrainsOptions {
  readonly stateRoot?: string;
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
  readonly onNativeBindingError?: (message: string) => void;
}

export interface ListLocalBrainRecordsOptions extends DiscoverLocalBrainsOptions {
  readonly whenDatabaseBusy?: 'answer-at-once';
}

export interface LocalBrainEntryOptions extends DiscoverLocalBrainsOptions {
  readonly whenDatabaseBusy?: 'answer-after-wait';
}

type DatabaseBusy =
  | ListLocalBrainRecordsOptions['whenDatabaseBusy']
  | LocalBrainEntryOptions['whenDatabaseBusy'];

export type FolderOwnerLookup =
  | { readonly kind: 'untied'; readonly asked: string }
  | {
      readonly kind: 'local-brain';
      readonly projectId: string;
      readonly folder: string;
      readonly asked: string;
    }
  | {
      readonly kind: 'cloud-folder';
      readonly projectUrl: string;
      readonly folder: string;
      readonly asked: string;
    }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'unreadable'; readonly detail: string };

type DiscoveryBinding =
  | { readonly kind: 'default' }
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'refused'; readonly cause: string };

interface DiscoveryOptions {
  readonly stateRoot?: string;
  readonly binding: DiscoveryBinding;
  readonly whenDatabaseBusy?: DatabaseBusy;
}

type UsableBinding = Exclude<DiscoveryBinding, { readonly kind: 'refused' }>;

const resolvedBindings = new Map<string, UsableBinding>();
const reportedRefusals = new Map<string, string>();

function packagedBinding(
  root: string,
  report: ((message: string) => void) | undefined,
): DiscoveryBinding {
  const known = resolvedBindings.get(root);
  if (known !== undefined) return known;
  try {
    const binding = { kind: 'path', path: resolveCurrentNativeBinding(root) } as const;
    resolvedBindings.set(root, binding);
    reportedRefusals.delete(root);
    return binding;
  } catch (error) {
    const binding = { kind: 'refused', cause: nativeBindingRefusalReason(error) } as const;
    const detail = error instanceof SqliteNativeBindingError ? error.cause : error;
    const raw = detail instanceof Error ? detail.message : String(detail);
    if (reportedRefusals.get(root) !== raw) {
      reportedRefusals.set(root, raw);
      report?.(raw);
    }
    return binding;
  }
}

function withNativeBinding(
  options: DiscoverLocalBrainsOptions & { readonly whenDatabaseBusy?: DatabaseBusy },
): DiscoveryOptions {
  const { nativeBinding, nativeBindingRoot, stateRoot } = options;
  if (nativeBinding && nativeBindingRoot) throw new Error('Choose one native binding source');
  const binding: DiscoveryBinding = nativeBindingRoot
    ? packagedBinding(nativeBindingRoot, options.onNativeBindingError)
    : nativeBinding
      ? { kind: 'path', path: nativeBinding }
      : { kind: 'default' };
  return {
    binding,
    ...(stateRoot === undefined ? {} : { stateRoot }),
    ...(options.whenDatabaseBusy === undefined
      ? {}
      : { whenDatabaseBusy: options.whenDatabaseBusy }),
  };
}

const inspectOptions = (binding: UsableBinding) =>
  binding.kind === 'path' ? { nativeBinding: binding.path } : {};

const listingInspectOptions = (binding: UsableBinding, options: DiscoveryOptions) => ({
  ...inspectOptions(binding),
  includeRootIdentity: true,
  ...(options.whenDatabaseBusy === undefined ? {} : { whenBusy: options.whenDatabaseBusy }),
});

export function localBrainsRoot(stateRoot?: string): string {
  return localBrainsFolder(resolve(stateRoot ?? scanStateRoot()));
}

function unavailable(
  directory: string,
  reason: UnavailableReason,
  message: string,
  identity: EntryIdentity = {},
): UnavailableLocalBrain {
  return { kind: 'unavailable', directory, reason, message, ...identity };
}

function convertedEntry(
  directory: string,
  label: string,
  conversion: BrainLocatorConversion,
  identity: EntryIdentity,
): UnavailableLocalBrain {
  return {
    kind: 'unavailable',
    directory,
    reason: 'converted',
    message: cloudMoveMessage(label, conversion),
    ...identity,
    projectUrl: conversion.projectUrl,
    conversionState: conversion.state,
  };
}

function lockServing(lock: ServerLockMetadata | null): boolean {
  return lock !== null && lock.draining !== true && lockBaseUrl(lock) !== null;
}

export function folderHostServing(brainRoot: string): boolean {
  return lockServing(readServerLock(resolveLockDir(brainRoot)));
}

function newerReleaseEntry(
  directory: string,
  message: string,
  identity: EntryIdentity,
): UnavailableLocalBrain {
  return unavailable(directory, 'folder-newer-release', message, identity);
}

type ImportedRecord =
  | { readonly kind: 'decided'; readonly entry: UnavailableLocalBrain }
  | {
      readonly kind: 'recorded';
      readonly metadataAlias?: string;
      readonly binding: InspectedBinding;
      readonly located: RecordedIdentity;
    };

type RecordedImport = Extract<ImportedRecord, { readonly kind: 'recorded' }>;

function settledAlias(
  brainsRoot: string,
  brainId: string,
  alias: string | undefined,
): string | undefined {
  return alias !== undefined && aliasClaimOwner(brainsRoot, alias) === brainId ? alias : undefined;
}

function importedRecord(
  brainsRoot: string,
  directory: string,
  brainId: string,
  options: DiscoveryOptions,
): ImportedRecord {
  const databasePath = join(directory, BRAIN_DATABASE_FILE);
  const metadata = readImportedMetadata(brainsRoot, brainId);
  const identity = { projectId: brainId, ...(metadata?.alias ? { alias: metadata.alias } : {}) };
  const decided = (entry: UnavailableLocalBrain): ImportedRecord => ({ kind: 'decided', entry });
  if (options.binding.kind === 'refused')
    return decided(
      unavailable(
        directory,
        'unreadable-database',
        `Local brain \`${identity.alias ?? brainId}\` cannot be opened because the packaged SQLite binding was refused (${options.binding.cause}); update or reinstall OpenKnowledge to use it.`,
        identity,
      ),
    );
  const inspection = inspectLocalStore(
    databasePath,
    listingInspectOptions(options.binding, options),
  );
  if (!inspection.ok)
    return decided(
      inspection.reason === 'newer-schema'
        ? unavailable(
            directory,
            'newer-schema',
            'A local brain was written by a newer OpenKnowledge version; update OpenKnowledge to use it.',
            identity,
          )
        : inspection.reason === 'busy'
          ? unavailable(
              directory,
              'database-busy',
              `Local brain \`${identity.alias ?? brainId}\` is busy right now; try again in a moment.`,
              identity,
            )
          : unavailable(
              directory,
              'unreadable-database',
              `A local brain database could not be read (${inspection.detail}).`,
              identity,
            ),
    );
  const stored = inspection.brains.find((brain) => brain.brainId === brainId);
  const storedIdentity = {
    ...identity,
    ...(stored === undefined
      ? {}
      : { name: stored.name, description: stored.description, createdAt: stored.createdAt }),
  };
  const binding = inspection.bindings.find((candidate) => candidate.projectId === brainId);
  if (!binding)
    return decided(
      unavailable(
        directory,
        'unknown-layout',
        'A local brain store has no folder binding; it is not listed.',
        storedIdentity,
      ),
    );
  const lastOpenedAt = inspection.lastOpens.find((open) => open.brainId === brainId)?.lastOpenedAt;
  return {
    kind: 'recorded',
    ...(metadata?.alias ? { metadataAlias: metadata.alias } : {}),
    binding,
    located: {
      ...storedIdentity,
      contentRoot: binding.rootPath,
      ...(lastOpenedAt === undefined ? {} : { lastOpenedAt }),
    },
  };
}

function importedEntryFrom(
  brainsRoot: string,
  directory: string,
  brainId: string,
  { binding, located, metadataAlias }: RecordedImport,
  observed: ImportedFolderObservation,
): LocalBrainEntry {
  const incomplete = () =>
    unavailable(
      directory,
      'import-incomplete',
      `The folder ${binding.rootPath} has not finished importing; open it in OpenKnowledge to finish.`,
      located,
    );
  let root: ImportedBrainRoot | undefined;
  let opening = false;
  switch (observed.kind) {
    case 'newer-release':
      return newerReleaseEntry(directory, observed.message, located);
    case 'converted':
      return convertedEntry(
        directory,
        `The folder ${binding.rootPath}`,
        observed.conversion,
        located,
      );
    case 'inactive':
      return incomplete();
    case 'preparing':
      if (
        observed.root === undefined ||
        observed.lockText === null ||
        !lockServing(liveServerLockFromText(observed.lockText))
      )
        return incomplete();
      root = observed.root;
      opening = true;
      break;
    case 'active': {
      const folder =
        observed.folder.kind === 'present'
          ? checkRecordedDirectory(binding, observed.folder.stat)
          : observed.folder;
      switch (folder.kind) {
        case 'present':
          break;
        case 'missing':
          return unavailable(
            directory,
            'folder-missing',
            `The folder ${binding.rootPath} is missing; if it moved, open it in OpenKnowledge from its new location to reconnect its brain.`,
            located,
          );
        case 'changed':
          return unavailable(
            directory,
            'folder-changed',
            `The folder at ${binding.rootPath} is no longer the imported brain; if the brain's folder moved, open it in OpenKnowledge from its new location to reconnect it.`,
            located,
          );
        case 'unstatable':
          return unavailable(
            directory,
            'folder-unreadable',
            `The folder ${binding.rootPath} could not be checked (${folder.detail}); its brain is listed again once it can be.`,
            located,
          );
        case 'unreadable':
          return folder.newerRelease
            ? newerReleaseEntry(directory, folder.detail, located)
            : unavailable(
                directory,
                'marker-unreadable',
                `What OpenKnowledge recorded in the folder ${binding.rootPath} could not be read (${folder.detail}); its brain is listed again once it can be.`,
                located,
              );
        default: {
          const unhandled: never = folder;
          return unhandled;
        }
      }
      root = observed.root;
      break;
    }
    default: {
      const unhandled: never = observed;
      return unhandled;
    }
  }
  const alias = settledAlias(brainsRoot, brainId, metadataAlias);
  if (alias === undefined)
    return unavailable(
      directory,
      'not-yet-named',
      `The folder ${binding.rootPath} has no brain name yet; OpenKnowledge names its brain as soon as it can.`,
      located,
    );
  return {
    kind: 'imported',
    scope: LOCAL_BRAIN_SCOPE,
    alias,
    projectId: brainId,
    directory,
    databasePath: join(directory, BRAIN_DATABASE_FILE),
    contentRoot: binding.rootPath,
    ...(located.name === undefined ? {} : { name: located.name }),
    ...(located.description === undefined ? {} : { description: located.description }),
    ...root,
    ...(opening ? { opening: true as const } : {}),
    ...(located.lastOpenedAt === undefined ? {} : { lastOpenedAt: located.lastOpenedAt }),
    ...(located.createdAt === undefined ? {} : { createdAt: located.createdAt }),
  };
}

export interface CheckedLocalBrain {
  readonly entry: LocalBrainEntry;
  readonly binding?: InspectedBinding;
}

function importedCheck(
  brainsRoot: string,
  directory: string,
  brainId: string,
  options: DiscoveryOptions,
): CheckedLocalBrain {
  const record = importedRecord(brainsRoot, directory, brainId, options);
  if (record.kind === 'decided') return { entry: record.entry };
  return {
    entry: importedEntryFrom(
      brainsRoot,
      directory,
      brainId,
      record,
      observeImportedFolder({
        projectId: brainId,
        binding: record.binding,
        stateRoot: dirname(brainsRoot),
        ceiling: LOCATOR_VERSION_CEILING,
      }),
    ),
    binding: record.binding,
  };
}

const LEGACY_NAMED_METADATA_FILE = 'project.json';

interface LegacyNamedMetadata {
  readonly projectId: string;
  readonly alias: string;
  readonly conversion?: BrainLocatorConversion;
}

type LegacyNamedMetadataRead =
  | { readonly kind: 'ok'; readonly metadata: LegacyNamedMetadata }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly detail: string; readonly projectId?: string };

function readLegacyNamedMetadata(directory: string, name: string): LegacyNamedMetadataRead {
  let text: string;
  try {
    text = readFileSync(join(directory, LEGACY_NAMED_METADATA_FILE), 'utf8');
  } catch (error) {
    return isMissingPathError(error)
      ? { kind: 'absent' }
      : { kind: 'unreadable', detail: errorDetail(error) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { kind: 'unreadable', detail: errorDetail(error) };
  }
  if (typeof raw !== 'object' || raw === null)
    return { kind: 'unreadable', detail: 'Legacy brain metadata is not an object.' };
  const value = raw as Record<string, unknown>;
  const brainId =
    typeof value.projectId === 'string' && isBrainId(value.projectId) ? value.projectId : undefined;
  if (value.version !== 1 && value.version !== 2)
    return {
      kind: 'unreadable',
      detail: 'Legacy brain metadata has an unsupported version.',
      ...(brainId === undefined ? {} : { projectId: brainId }),
    };
  if (brainId === undefined)
    return { kind: 'unreadable', detail: 'Legacy brain metadata has an invalid brain ID.' };
  if (typeof value.name !== 'string' || value.name !== name)
    return {
      kind: 'unreadable',
      detail: 'Legacy brain metadata name does not match its directory.',
      projectId: brainId,
    };
  if (value.version === 2) {
    const conversion = parseLocatorConversion(value.conversion);
    if (conversion === null)
      return {
        kind: 'unreadable',
        detail: 'Legacy version 2 brain metadata is missing a valid conversion record.',
        projectId: brainId,
      };
    return {
      kind: 'ok',
      metadata: {
        projectId: brainId,
        alias: value.name,
        conversion,
      },
    };
  }
  return { kind: 'ok', metadata: { projectId: brainId, alias: value.name } };
}

function legacyNamedEntry(directory: string, name: string): UnavailableLocalBrain {
  const read = readLegacyNamedMetadata(directory, name);
  if (read.kind === 'unreadable') {
    return {
      kind: 'unavailable',
      reason: 'marker-unreadable',
      directory,
      alias: name,
      message: `Legacy brain metadata for "${name}" could not be read (${read.detail}).`,
    };
  }
  const meta = read.kind === 'ok' ? read.metadata : undefined;
  const alias = meta?.alias ?? name;
  if (meta?.conversion !== undefined) {
    return {
      kind: 'unavailable',
      reason: 'converted',
      directory,
      alias,
      projectId: meta.projectId,
      projectUrl: meta.conversion.projectUrl,
      conversionState: meta.conversion.state,
      message: cloudMoveMessage(`Local brain "${alias}"`, meta.conversion),
    };
  }
  return {
    kind: 'unavailable',
    reason: 'legacy-database-only',
    directory,
    alias,
    ...(meta === undefined ? {} : { projectId: meta.projectId }),
    message: `Database-only local brain "${alias}" is no longer supported. Its database files remain untouched at ${directory}.`,
  };
}

type RecordRead =
  | { readonly kind: 'imported' | 'legacy-named' | 'none' }
  | { readonly kind: 'unreadable'; readonly error: unknown };

function readRecord(directory: string, name: string): RecordRead {
  try {
    if (!lstatSync(directory).isDirectory() || basename(realpathSync.native(directory)) !== name)
      return { kind: 'none' };
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'none' } : { kind: 'unreadable', error };
  }
  try {
    if (isRegularFile(join(directory, LEGACY_NAMED_METADATA_FILE))) return { kind: 'legacy-named' };
  } catch (error) {
    return { kind: 'unreadable', error };
  }
  if (!isBrainId(name)) return { kind: 'none' };
  try {
    return isRegularFile(join(directory, BRAIN_DATABASE_FILE))
      ? { kind: 'imported' }
      : { kind: 'none' };
  } catch (error) {
    return { kind: 'unreadable', error };
  }
}

function recordKind(directory: string, name: string): 'imported' | 'legacy-named' | undefined {
  const record = readRecord(directory, name);
  return record.kind === 'imported' || record.kind === 'legacy-named' ? record.kind : undefined;
}

function recordFor(
  brainsRoot: string,
  name: string,
  options: DiscoveryOptions,
): LocalBrainRecord | undefined {
  const directory = join(brainsRoot, name);
  const kind = recordKind(directory, name);
  if (kind === 'legacy-named') return legacyNamedEntry(directory, name);
  if (kind !== 'imported') return undefined;
  const record = importedRecord(brainsRoot, directory, name, options);
  return record.kind === 'decided'
    ? record.entry
    : { kind: 'recorded', directory, ...record.located };
}

function checkFor(
  brainsRoot: string,
  name: string,
  options: DiscoveryOptions,
  record: RecordRead = readRecord(join(brainsRoot, name), name),
): CheckedLocalBrain | undefined {
  const directory = join(brainsRoot, name);
  if (record.kind === 'legacy-named') return { entry: legacyNamedEntry(directory, name) };
  return record.kind === 'imported'
    ? importedCheck(brainsRoot, directory, name, options)
    : undefined;
}

function entryFor(
  brainsRoot: string,
  name: string,
  options: DiscoveryOptions,
): LocalBrainEntry | undefined {
  return checkFor(brainsRoot, name, options)?.entry;
}

type StoredBinding =
  | { readonly kind: 'bound'; readonly binding: InspectedBinding }
  | { readonly kind: 'unbound' }
  | { readonly kind: 'unreadable'; readonly detail: string };

function storedBinding(
  brainsRoot: string,
  brainId: string,
  binding: DiscoveryBinding,
  { includeRootIdentity = false } = {},
): StoredBinding {
  if (binding.kind === 'refused')
    return {
      kind: 'unreadable',
      detail: `the packaged SQLite binding was refused (${binding.cause}); update or reinstall OpenKnowledge to use it`,
    };
  const inspection = inspectLocalStore(join(brainsRoot, brainId, BRAIN_DATABASE_FILE), {
    ...inspectOptions(binding),
    includeRootIdentity,
  });
  if (!inspection.ok)
    return {
      kind: 'unreadable',
      detail:
        inspection.reason === 'newer-schema'
          ? 'it was written by a newer OpenKnowledge version; update OpenKnowledge to use it'
          : inspection.detail,
    };
  const row = inspection.bindings.find((candidate) => candidate.projectId === brainId);
  return row === undefined ? { kind: 'unbound' } : { kind: 'bound', binding: row };
}

function importedLookup(
  brainsRoot: string,
  brainId: string,
  binding: DiscoveryBinding,
): LocalBrainLookup {
  const stored = storedBinding(brainsRoot, brainId, binding);
  if (stored.kind !== 'bound') return stored;
  const alias = readImportedMetadata(brainsRoot, brainId)?.alias;
  return {
    kind: 'imported',
    projectId: brainId,
    contentRoot: stored.binding.rootPath,
    ...(alias === undefined ? {} : { alias }),
  };
}

function legacySearchRoots(
  brainsRoot: string,
  stateRoot?: string,
): { readonly roots: string[]; readonly unreadableDetail?: string } {
  const candidates = stateRoot
    ? [brainsRoot, join(stateRoot, 'brains'), join(stateRoot, 'projects')]
    : [brainsRoot];
  const seen = new Set<string>();
  const roots: string[] = [];
  let unreadableDetail: string | undefined;
  for (const candidate of candidates) {
    let key: string;
    try {
      key = realpathSync.native(candidate);
    } catch (error) {
      if (!isMissingPathError(error)) unreadableDetail ??= errorDetail(error);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(candidate);
  }
  return unreadableDetail === undefined ? { roots } : { roots, unreadableDetail };
}

function legacyNamedLookup(
  brainsRoot: string,
  brainId: string,
  stateRoot?: string,
):
  | Extract<
      LocalBrainLookup,
      { readonly kind: 'converted' | 'legacy-database-only' | 'unreadable' }
    >
  | undefined {
  const searched = legacySearchRoots(brainsRoot, stateRoot);
  let unreadableDetail: string | undefined = searched.unreadableDetail;
  let matchingUnreadableDetail: string | undefined;
  for (const root of searched.roots) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch (error) {
      if (!isMissingPathError(error)) unreadableDetail ??= errorDetail(error);
      continue;
    }
    for (const name of names.sort()) {
      if (name.startsWith('.')) continue;
      const directory = join(root, name);
      const record = readRecord(directory, name);
      if (record.kind === 'unreadable') {
        unreadableDetail ??= errorDetail(record.error);
        continue;
      }
      if (record.kind !== 'legacy-named') continue;
      const read = readLegacyNamedMetadata(directory, name);
      if (read.kind === 'unreadable') {
        if (read.projectId === brainId) matchingUnreadableDetail ??= read.detail;
        else if (read.projectId === undefined) unreadableDetail ??= read.detail;
        continue;
      }
      if (read.kind !== 'ok' || read.metadata.projectId !== brainId) continue;
      const meta = read.metadata;
      return meta.conversion !== undefined
        ? {
            kind: 'converted',
            projectId: brainId,
            alias: meta.alias,
            directory,
            conversion: meta.conversion,
          }
        : {
            kind: 'legacy-database-only',
            projectId: brainId,
            alias: meta.alias,
            directory,
          };
    }
  }
  const detail = matchingUnreadableDetail ?? unreadableDetail;
  return detail === undefined ? undefined : { kind: 'unreadable', detail };
}

export function lookupLocalBrain(
  brainId: string,
  options: DiscoverLocalBrainsOptions = {},
): LocalBrainLookup {
  if (!isBrainId(brainId)) return { kind: 'absent' };
  const discovery = withNativeBinding(options);
  const brainsRoot = localBrainsRoot(discovery.stateRoot);
  const record = readRecord(join(brainsRoot, brainId), brainId);
  switch (record.kind) {
    case 'imported':
      return importedLookup(brainsRoot, brainId, discovery.binding);
    case 'unreadable':
      return { kind: 'unreadable', detail: errorDetail(record.error) };
    case 'legacy-named':
    case 'none':
      return legacyNamedLookup(brainsRoot, brainId, discovery.stateRoot) ?? { kind: 'absent' };
  }
}

function checkRecordedFolder(
  binding: InspectedBinding,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
) {
  const folder = recordedFolderState(binding, stateRoot, ceiling);
  return folder.kind === 'present' ? checkRecordedDirectory(binding, folder.stat) : folder;
}

function checkRecordedDirectory(binding: InspectedBinding, stat: RootStat) {
  const recorded = binding.rootIdentity;
  const current = rootIdentityOf(binding.rootPath, stat);
  const directoryIdentity =
    recorded === undefined
      ? 'cannot-tell'
      : compareRecordedDirectory({
          recorded,
          current: readBrainDirectoryIdentity(current),
        });
  if (
    recorded &&
    isExternalFolderReplacement(recorded.inode, current.inode, directoryIdentity) &&
    hasExternalLocator(binding.rootPath)
  )
    return { kind: 'changed' } as const;
  return {
    kind: 'present',
    directoryIdentity,
    identity: {
      device: current.device,
      inode: current.inode,
      birth: String(stat.birthtimeNs),
    },
  } as const;
}

export function checkLocalBrainFolder(
  brainId: string,
  options: DiscoverLocalBrainsOptions = {},
): LocalBrainFolderCheck {
  if (!isBrainId(brainId)) return { kind: 'no-folder' };
  const discovery = withNativeBinding(options);
  const brainsRoot = localBrainsRoot(discovery.stateRoot);
  if (recordKind(join(brainsRoot, brainId), brainId) !== 'imported') return { kind: 'no-folder' };
  const stored = storedBinding(brainsRoot, brainId, discovery.binding, {
    includeRootIdentity: true,
  });
  if (stored.kind !== 'bound') return { kind: 'no-folder' };
  const contentRoot = stored.binding.rootPath;
  const folder = checkRecordedFolder(stored.binding, dirname(brainsRoot), LOCATOR_VERSION_CEILING);
  switch (folder.kind) {
    case 'present':
      return { ...folder, contentRoot };
    case 'missing':
    case 'changed':
      return { kind: folder.kind, contentRoot };
    case 'unstatable':
    case 'unreadable':
      return {
        kind: 'unreadable',
        contentRoot,
        detail:
          folder.error instanceof NewerBrainLocatorError
            ? 'it was opened by a newer OpenKnowledge version; update OpenKnowledge to use it'
            : errorDetail(folder.error),
      };
  }
}

type PlaceOwner =
  | { readonly kind: 'none' }
  | { readonly kind: 'local-brain'; readonly projectId: string; readonly folder: string }
  | Extract<FolderOwnerLookup, { readonly kind: 'refused' | 'unreadable' }>;

function brainRecordedAt(
  place: string,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
): string | undefined {
  const marker = readBrainLocatorSync(place, ceiling);
  if (marker) return marker.projectId;
  const stat = lstatSync(place, { bigint: true });
  return readImportMappingSync(
    importMappingPath(stateRoot, {
      path: place,
      device: String(stat.dev),
      inode: String(stat.ino),
    }),
    ceiling,
  )?.projectId;
}

function recordedBrainRefusal(
  place: string,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
): string | undefined {
  const conversion = conversionStatusSync(place, stateRoot, ceiling);
  if (conversion !== null) return cloudMoveMessage(place, conversion);
  const stat = lstatSync(place, { bigint: true });
  const root = { path: place, device: String(stat.dev), inode: String(stat.ino) };
  return earlierBrainRefusal(root, stateRoot, ceiling)?.message;
}

function unreadableOwner(place: string, error: unknown): PlaceOwner {
  return {
    kind: 'unreadable',
    detail: `What is recorded for ${place} cannot be read: ${errorDetail(error)}`,
  };
}

function refusedOwner(
  place: string,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
  cause: UnrecognisedBrainIdError,
): PlaceOwner {
  let refusal: string | undefined;
  try {
    refusal = recordedBrainRefusal(place, stateRoot, ceiling);
  } catch (error) {
    if (!isBrainOpenRefusedError(error)) return unreadableOwner(place, error);
    refusal = error.message;
  }
  return refusal === undefined
    ? unreadableOwner(place, cause)
    : { kind: 'refused', message: refusal };
}

function localOwnerAt(place: string, brainsRoot: string, binding: DiscoveryBinding): PlaceOwner {
  const stateRoot = dirname(brainsRoot);
  const ceiling = LOCATOR_VERSION_CEILING;
  let brainId: string | undefined;
  try {
    brainId = brainRecordedAt(place, stateRoot, ceiling);
  } catch (error) {
    if (error instanceof UnrecognisedBrainIdError)
      return refusedOwner(place, stateRoot, ceiling, error);
    return unreadableOwner(place, error);
  }
  if (brainId === undefined) return { kind: 'none' };
  const record = readRecord(join(brainsRoot, brainId), brainId);
  if (record.kind === 'unreadable')
    return {
      kind: 'unreadable',
      detail: `The brain recorded for ${place} cannot be read: ${errorDetail(record.error)}`,
    };
  if (record.kind !== 'imported') {
    try {
      const conversion = conversionStatusSync(place, stateRoot, ceiling);
      if (conversion?.state === 'converted' && isConversionOf(conversion, brainId))
        return { kind: 'refused', message: cloudMoveMessage(place, conversion) };
    } catch (error) {
      return unreadableOwner(place, error);
    }
    return { kind: 'none' };
  }
  const stored = storedBinding(brainsRoot, brainId, binding, { includeRootIdentity: true });
  if (stored.kind === 'unreadable')
    return {
      kind: 'unreadable',
      detail: `The brain recorded for ${place} cannot be read: ${stored.detail}`,
    };
  if (stored.kind === 'unbound' || stored.binding.rootPath !== place) return { kind: 'none' };
  const folder = checkRecordedFolder(stored.binding, stateRoot, ceiling);
  switch (folder.kind) {
    case 'present':
      return { kind: 'local-brain', projectId: brainId, folder: place };
    case 'missing':
    case 'changed':
      return { kind: 'none' };
    case 'unstatable':
    case 'unreadable':
      return {
        kind: 'unreadable',
        detail: `What is recorded for ${place} cannot be read: ${errorDetail(folder.error)}`,
      };
  }
}

export async function lookupFolderOwner(
  folder: string,
  options: DiscoverLocalBrainsOptions = {},
): Promise<FolderOwnerLookup> {
  let asked: string;
  try {
    asked = realpathSync.native(folder);
    if (!lstatSync(asked).isDirectory())
      return { kind: 'unreadable', detail: `${asked} is not a folder` };
  } catch (error) {
    return { kind: 'unreadable', detail: errorDetail(error) };
  }
  const discovery = withNativeBinding(options);
  const brainsRoot = localBrainsRoot(discovery.stateRoot);
  const sync = lookupCloudFolderBinding(asked, dirname(brainsRoot));
  if (sync.kind === 'unreadable')
    return {
      kind: 'unreadable',
      detail: `Folder sync's list at ${sync.registryPath} cannot be read: ${sync.detail}`,
    };
  const synced = sync.kind === 'bound' ? sync.binding : undefined;
  for (let place = asked; !isHomeDir(place) && !isFilesystemRoot(place); place = dirname(place)) {
    if (synced?.folder === place)
      return { kind: 'cloud-folder', projectUrl: synced.projectUrl, folder: place, asked };
    const owner = localOwnerAt(place, brainsRoot, discovery.binding);
    if (owner.kind !== 'none') return owner.kind === 'local-brain' ? { ...owner, asked } : owner;
  }
  return synced
    ? { kind: 'cloud-folder', projectUrl: synced.projectUrl, folder: synced.folder, asked }
    : { kind: 'untied', asked };
}

export function discoverLocalBrains(requested: DiscoverLocalBrainsOptions = {}): LocalBrainEntry[] {
  return discoverWith(withNativeBinding(requested));
}

export function listLocalBrainRecords(
  requested: ListLocalBrainRecordsOptions = {},
): LocalBrainRecord[] {
  const options = withNativeBinding(requested);
  const brainsRoot = localBrainsRoot(options.stateRoot);
  return eachBrain(brainsRoot, (name) => recordFor(brainsRoot, name, options));
}

export interface LocalBrainNameCandidate {
  readonly projectId: string;
  readonly rootPath: string;
}

export function localBrainNameCandidates(
  requested: DiscoverLocalBrainsOptions = {},
): LocalBrainNameCandidate[] {
  const options = withNativeBinding(requested);
  if (options.binding.kind === 'refused') return [];
  return namingCandidates(localBrainsRoot(options.stateRoot), options).map(
    ({ projectId: brainId, record }) => ({ projectId: brainId, rootPath: record.binding.rootPath }),
  );
}

export function localBrainCheck(
  name: string,
  requested: LocalBrainEntryOptions = {},
): CheckedLocalBrain | undefined {
  const options = withNativeBinding(requested);
  const brainsRoot = localBrainsRoot(options.stateRoot);
  const directory = join(brainsRoot, name);
  const record = readRecord(directory, name);
  if (record.kind === 'unreadable')
    return {
      entry: unavailable(
        directory,
        'unreadable-database',
        `A local brain record could not be read (${errorDetail(record.error)}).`,
        isBrainId(name) ? { projectId: name } : {},
      ),
    };
  return checkFor(brainsRoot, name, options, record);
}

export function localBrainEntry(
  name: string,
  requested: LocalBrainEntryOptions = {},
): LocalBrainEntry | undefined {
  return localBrainCheck(name, requested)?.entry;
}

function discoverWith(options: DiscoveryOptions): LocalBrainEntry[] {
  const brainsRoot = localBrainsRoot(options.stateRoot);
  return eachBrain(brainsRoot, (name) => entryFor(brainsRoot, name, options));
}

function storedDatabaseOf(
  entry: LocalBrainRecord,
): { readonly databasePath: string; readonly projectId: string } | undefined {
  switch (entry.kind) {
    case 'unavailable':
      return undefined;
    case 'recorded':
      return {
        databasePath: join(entry.directory, BRAIN_DATABASE_FILE),
        projectId: entry.projectId,
      };
    default:
      return entry;
  }
}

function eachBrain<T extends LocalBrainRecord>(
  brainsRoot: string,
  read: (name: string) => T | undefined,
): T[] {
  let names: string[];
  try {
    names = readdirSync(brainsRoot);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const entries: T[] = [];
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const entry = read(name);
    if (!entry) continue;
    const stored = storedDatabaseOf(entry);
    if (stored !== undefined) {
      const key = `${canonical(stored.databasePath)}\n${stored.projectId}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    entries.push(entry);
  }
  return entries;
}

export interface BackfillLocalBrainsResult {
  readonly named: number;
  readonly failed: readonly {
    readonly projectId: string;
    readonly message: string;
    readonly code?: string;
  }[];
}

type NamingFailure = BackfillLocalBrainsResult['failed'][number];

const FOLDER_READERS = 2;

type NamingOutcome =
  | { readonly kind: 'named' | 'skipped' }
  | { readonly kind: 'failed'; readonly failure: NamingFailure };

interface NamingCandidate {
  readonly projectId: string;
  readonly directory: string;
  readonly record: RecordedImport;
}

function namingCandidates(brainsRoot: string, options: DiscoveryOptions): NamingCandidate[] {
  let names: string[];
  try {
    names = readdirSync(brainsRoot);
  } catch {
    return [];
  }
  const candidates: NamingCandidate[] = [];
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const directory = join(brainsRoot, name);
    if (recordKind(directory, name) !== 'imported') continue;
    const savedAlias = readImportedMetadata(brainsRoot, name)?.alias;
    if (settledAlias(brainsRoot, name, savedAlias) !== undefined) continue;
    const record = importedRecord(brainsRoot, directory, name, options);
    if (record.kind === 'decided') continue;
    candidates.push({ projectId: name, directory, record });
  }
  return candidates;
}

function sameBinding(stored: InspectedBinding, checked: InspectedBinding): boolean {
  return (
    stored.bindingId === checked.bindingId &&
    stored.rootPath === checked.rootPath &&
    stored.generation === checked.generation &&
    stored.state === checked.state
  );
}

async function nameEachChecked(
  candidates: readonly NamingCandidate[],
  stateRoot: string,
  name: (candidate: NamingCandidate, observed: ImportedFolderObservation) => Promise<NamingOutcome>,
): Promise<NamingOutcome[]> {
  const question = ({ projectId: brainId, record }: NamingCandidate): ImportedFolderQuestion => ({
    projectId: brainId,
    binding: record.binding,
    stateRoot,
    ceiling: LOCATOR_VERSION_CEILING,
  });
  const [only, ...others] = candidates;
  if (only === undefined) return [];
  if (others.length === 0) return [await name(only, observeImportedFolder(question(only)))];
  interface RootQueue {
    readonly waiting: { readonly candidate: NamingCandidate; readonly index: number }[];
    busy: boolean;
  }
  const byRoot = new Map<string, RootQueue>();
  for (const [index, candidate] of candidates.entries()) {
    const queue = byRoot.get(candidate.record.binding.rootPath) ?? { waiting: [], busy: false };
    queue.waiting.push({ candidate, index });
    byRoot.set(candidate.record.binding.rootPath, queue);
  }
  const queues = [...byRoot.values()];
  const take = () => {
    for (const queue of queues) {
      if (queue.busy) continue;
      const next = queue.waiting.shift();
      if (next !== undefined) return { queue, ...next };
    }
    return undefined;
  };
  const outcomes: NamingOutcome[] = [];
  const naming: Promise<void>[] = [];
  let failure: { readonly cause: unknown } | undefined;
  const read = async () => {
    const reader = new ImportedFolderReader();
    try {
      for (;;) {
        const next = failure === undefined ? take() : undefined;
        if (next === undefined) break;
        const { queue, candidate, index } = next;
        queue.busy = true;
        const observed = await reader.check(question(candidate));
        queue.busy = false;
        naming.push(
          name(candidate, observed).then(
            (outcome) => {
              outcomes[index] = outcome;
            },
            (cause: unknown) => {
              failure ??= { cause };
            },
          ),
        );
      }
    } finally {
      await reader.close();
    }
  };
  await Promise.all(
    queues.slice(0, FOLDER_READERS).map(() =>
      read().catch((cause: unknown) => {
        failure ??= { cause };
      }),
    ),
  );
  await Promise.all(naming);
  if (failure !== undefined) throw failure.cause;
  return outcomes;
}

export interface CheckedImport {
  readonly entry: LocalBrainEntry;
  readonly binding: InspectedBinding;
}

async function nameChecked(
  brainsRoot: string,
  storeBinding: UsableBinding,
  { entry, binding: checked }: CheckedImport,
): Promise<NamingOutcome> {
  if (entry.kind !== 'unavailable' || entry.reason !== 'not-yet-named') return { kind: 'skipped' };
  const { projectId: brainId } = checked;
  const stored = storedBinding(brainsRoot, brainId, storeBinding);
  if (stored.kind !== 'bound' || !sameBinding(stored.binding, checked)) return { kind: 'skipped' };
  try {
    await recordImportedBrain({
      projectsRoot: brainsRoot,
      projectId: brainId,
      contentRoot: stored.binding.rootPath,
    });
    return { kind: 'named' };
  } catch (error) {
    const failure = { projectId: brainId, message: errorDetail(error) };
    const code = boundedCauseCode(error);
    return { kind: 'failed', failure: code === undefined ? failure : { ...failure, code } };
  }
}

export interface BackfillLocalBrainsOptions extends DiscoverLocalBrainsOptions {
  readonly checked?: readonly CheckedImport[];
}

export async function backfillLocalBrainMetadata(
  requested: BackfillLocalBrainsOptions = {},
): Promise<BackfillLocalBrainsResult> {
  const options = withNativeBinding(requested);
  const { binding: storeBinding } = options;
  const brainsRoot = localBrainsRoot(options.stateRoot);
  const failed: NamingFailure[] = [];
  let named = 0;
  if (storeBinding.kind === 'refused') return { named, failed };
  const outcomes =
    requested.checked === undefined
      ? await nameEachChecked(
          namingCandidates(brainsRoot, options),
          dirname(brainsRoot),
          ({ projectId: brainId, directory, record }, observed) =>
            nameChecked(brainsRoot, storeBinding, {
              entry: importedEntryFrom(brainsRoot, directory, brainId, record, observed),
              binding: record.binding,
            }),
        )
      : await Promise.all(
          requested.checked.map((checked) => nameChecked(brainsRoot, storeBinding, checked)),
        );
  for (const outcome of outcomes) {
    if (outcome.kind === 'named') named += 1;
    else if (outcome.kind === 'failed') failed.push(outcome.failure);
  }
  return { named, failed };
}

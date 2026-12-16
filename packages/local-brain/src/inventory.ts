import { createHash } from 'node:crypto';
import { type BigIntStats, constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { textFileYieldsToPageSibling } from '@inkeep/openknowledge-core';
import {
  type HostNameRules,
  hostNameRulesOf,
  type LocalDiskNameHazard,
  localDiskSegmentHazard,
} from '@inkeep/openknowledge-core/asset-naming';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/server';
import {
  birthsAgree,
  fsIdentityOf,
  knownBirth,
  statKeepsBirthTimesNow,
} from '@inkeep/openknowledge-daemon';
import { type ContentFilter, getLogger } from '@inkeep/openknowledge-server';
import {
  splitDocFileName,
  withoutDocSuffix,
} from '@inkeep/openknowledge-sqlite-storage/registry/catalog/names';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import { type ImportedDocClass, inImportScope, lexicalDocClass } from './document-class.ts';
import { brainFolderIdentity, type FolderIdentity } from './folder-identity.ts';
import { lstatPages, type PageStatResult, pageStatOf } from './page-stat-worker.ts';

const log = getLogger('local-brain');

export interface RootIdentity {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly birth?: string;
  readonly metadataRoot?: string;
}

export interface BrainFolderGone {
  readonly folder: string;
  readonly reason: 'missing' | 'replaced';
}

export class BrainFolderGoneError extends Error implements BrainFolderGone {
  readonly folder: string;
  readonly reason: BrainFolderGone['reason'];

  constructor(folder: string, reason: BrainFolderGone['reason']) {
    super(
      reason === 'missing'
        ? `The folder ${folder} is gone`
        : `The folder at ${folder} is not the folder that was opened`,
    );
    this.name = 'BrainFolderGoneError';
    this.folder = folder;
    this.reason = reason;
  }
}

export interface ImportedFile {
  readonly relPath: string;
  readonly namespaceKey: string;
  readonly docClass: ImportedDocClass;
  readonly shadowed: boolean;
  readonly bytes: Uint8Array;
  readonly contentHash: string;
  readonly device: string;
  readonly inode: string;
  readonly modifiedNs: string;
  readonly changedNs: string;
  readonly birthNs: string | null;
  readonly signature: string;
}

export interface UnchangedLocalFile {
  readonly docId: string;
  readonly baseSeq: number;
  readonly file: ImportedFile;
}

export const NO_BYTES = new Uint8Array(0);
export const UNCHANGED_SETTLE_NS = 2_000_000_000n;

export function settledRead(file: Pick<ImportedFile, 'modifiedNs' | 'changedNs'>): boolean {
  const now = BigInt(Date.now()) * 1_000_000n;
  return (
    now - BigInt(file.modifiedNs) > UNCHANGED_SETTLE_NS &&
    now - BigInt(file.changedNs) > UNCHANGED_SETTLE_NS
  );
}

export type FileSignatureStat = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs'>;

export type InventoryReuse = (relPath: string, stat: FileSignatureStat) => ImportedFile | undefined;

type InventoryAliasHold = (relPath: string, stat: BigIntStats) => boolean | Promise<boolean>;

export type HeldEntryKind = 'document' | 'folder' | 'file';

export interface HeldEntryUnreadable {
  readonly relPath: string;
  readonly code: string;
}

export type HeldEntryReason = LocalDiskNameHazard | 'name-clash' | 'hard-link' | 'symlink';

interface HeldEntry {
  readonly kind: HeldEntryKind;
  readonly fileIdentities: readonly string[];
  readonly unreadable?: HeldEntryUnreadable;
}

type InventoryNameHold = (
  ...hold:
    | [relPath: string, hazard: 'name-clash', entry: HeldEntry & { readonly clashesWith: string }]
    | [
        relPath: string,
        hazard: Exclude<HeldEntryReason, 'name-clash'>,
        entry: HeldEntry & { readonly clashesWith?: undefined },
      ]
) => void;

type InventoryStored = (relPath: string, kind: 'document' | 'folder') => boolean;

interface DocumentNames {
  readonly namespaceKey: string;
  readonly keys: readonly string[];
}

interface PathNames {
  readonly pathKeys: readonly string[];
  document?: DocumentNames;
}

export class InventoryNames {
  #previous = new Map<string, PathNames>();
  #current = new Map<string, PathNames>();

  turn(): void {
    this.#previous = this.#current;
    this.#current = new Map();
  }

  of(relPath: string): PathNames {
    const known = this.#current.get(relPath);
    if (known !== undefined) return known;
    const names = this.#previous.get(relPath) ?? {
      pathKeys: [`path:${portablePathKey(relPath)}`],
    };
    this.#current.set(relPath, names);
    return names;
  }

  documentOf(relPath: string): DocumentNames {
    const names = this.of(relPath);
    if (names.document === undefined) {
      const namespaceKey = portablePathKey(withoutDocSuffix(relPath));
      names.document = { namespaceKey, keys: [`document:${namespaceKey}`, ...names.pathKeys] };
    }
    return names.document;
  }
}

export interface InventoryOptions {
  readonly names?: InventoryNames;
  readonly onDirectory?: (path: string) => void;
  readonly encoding?: 'utf8' | 'bytes';
  readonly reuse?: InventoryReuse;
  readonly holdAlias?: InventoryAliasHold;
  readonly onOtherFile?: (relPath: string) => void;
  readonly onDirectoryIdentity?: (path: string, identity: FolderIdentity) => void;
  readonly onDirectoryListing?: (directory: string, names: ReadonlySet<string>) => void;
  readonly onHeldName?: InventoryNameHold;
  readonly onUnreadableDocument?: (relPath: string) => void;
  readonly isStored?: InventoryStored;
  readonly ownsLink?: (relPath: string) => boolean;
  readonly onLink?: (relPath: string) => void;
  readonly nameRules?: HostNameRules;
}

export const LOCAL_DISK_NAME_RULES: HostNameRules = hostNameRulesOf(process.platform);

const INVENTORY_READ_AHEAD = 4;

const INVENTORY_QUEUE_LIMIT = 64;

type InventoryReport = () => void;

type DocumentRead = ImportedFile | InventoryReport | undefined;

type SettledRead = Promise<PromiseSettledResult<DocumentRead>>;

interface ReadyFile {
  readonly ready: ImportedFile;
}

type InventoryStep = InventoryReport | SettledRead | ReadyFile;

class ReadAhead {
  readonly #steps: InventoryStep[] = [];
  readonly #unsettled = new Set<SettledRead>();
  #reading = 0;
  #failed = false;

  get full(): boolean {
    return this.#reading >= INVENTORY_READ_AHEAD || this.#steps.length >= INVENTORY_QUEUE_LIMIT;
  }

  report(report: InventoryReport): void {
    if (this.#steps.length === 0) report();
    else this.#steps.push(report);
  }

  ready(file: ImportedFile): void {
    this.#steps.push({ ready: file });
  }

  read(work: Promise<DocumentRead>): void {
    const read: SettledRead = work.then(
      (value): PromiseSettledResult<DocumentRead> => {
        this.#unsettled.delete(read);
        return { status: 'fulfilled', value };
      },
      (reason: unknown): PromiseSettledResult<DocumentRead> => {
        this.#unsettled.delete(read);
        return { status: 'rejected', reason };
      },
    );
    this.#steps.push(read);
    this.#unsettled.add(read);
    this.#reading++;
  }

  async *deliver(keepReading = 0): AsyncGenerator<readonly ImportedFile[]> {
    let batch: ImportedFile[] = [];
    while (!this.#failed) {
      const step = this.#steps[0];
      if (step === undefined) break;
      if (typeof step !== 'function' && 'ready' in step) {
        this.#steps.shift();
        batch.push(step.ready);
        continue;
      }
      if (
        typeof step !== 'function' &&
        this.#reading <= keepReading &&
        this.#steps.length < INVENTORY_QUEUE_LIMIT
      )
        break;
      if (batch.length > 0) {
        yield batch;
        batch = [];
      }
      this.#steps.shift();
      const file = await this.#settle(step);
      if (file !== undefined) batch.push(file);
    }
    if (batch.length > 0) yield batch;
  }

  async settled(): Promise<void> {
    await Promise.all(this.#unsettled);
  }

  async #settle(step: InventoryReport | SettledRead): Promise<ImportedFile | undefined> {
    try {
      if (typeof step === 'function') {
        step();
        return undefined;
      }
      this.#reading--;
      const read = await step;
      if (read.status === 'rejected') throw read.reason;
      if (typeof read.value !== 'function') return read.value;
      read.value();
      return undefined;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }
}

async function collectFileIdentities(
  path: string,
  relPath: string,
  filter: Pick<ContentFilter, 'isExcluded' | 'isDirExcluded'>,
  into: { fileIdentities: string[]; unreadable?: HeldEntryUnreadable },
): Promise<void> {
  const unreadable = (error: unknown): undefined => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw new InventoryChangedError(`Held entry changed during inventory: ${relPath}`);
    into.unreadable ??= { relPath, code: boundedErrnoCode(error) ?? 'unknown' };
    return undefined;
  };
  const stat = await lstat(path, { bigint: true }).catch(unreadable);
  if (stat?.isFile()) into.fileIdentities.push(`${stat.dev}:${stat.ino}`);
  if (!stat?.isDirectory()) return;
  for (const entry of (await readdir(path, { withFileTypes: true }).catch(unreadable)) ?? []) {
    const child = `${relPath}/${entry.name}`;
    if (entry.isDirectory() ? filter.isDirExcluded(child) : filter.isExcluded(child)) continue;
    await collectFileIdentities(join(path, entry.name), child, filter, into);
  }
}

export function fileSignature(stat: FileSignatureStat): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export interface LandedFileIdentity {
  readonly fileIdentity: string | null;
  readonly fileBirth: string | null;
}

const NO_LANDED_FILE: LandedFileIdentity = { fileIdentity: null, fileBirth: null };

export async function landedFileIdentity(
  path: string,
  fileIdentity: string | null,
): Promise<LandedFileIdentity> {
  if (fileIdentity === null) return NO_LANDED_FILE;
  try {
    const [file, folder] = await Promise.all([
      lstat(path, { bigint: true }),
      stat(dirname(path), { bigint: true }),
    ]);
    return `${file.dev}:${file.ino}` === fileIdentity
      ? { fileIdentity, fileBirth: knownBirth(file, folder) }
      : NO_LANDED_FILE;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return NO_LANDED_FILE;
    throw error;
  }
}

export async function spelledOnDisk(path: string): Promise<boolean> {
  const name = basename(path).normalize('NFC');
  return (await readdir(dirname(path))).some((entry) => entry.normalize('NFC') === name);
}

export function recordedBirth(
  observed: { readonly fileIdentity: string; readonly fileBirth: string | null },
  recorded:
    | { readonly fileIdentity?: string | null; readonly fileBirth?: string | null }
    | undefined,
): string | null {
  if (observed.fileBirth !== null) return observed.fileBirth;
  return recorded?.fileIdentity === observed.fileIdentity ? (recorded.fileBirth ?? null) : null;
}

export class InventoryChangedError extends Error {}

const DENIED_READ_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EBUSY']);

export function isDeniedRead(error: unknown): boolean {
  return DENIED_READ_CODES.has((error as NodeJS.ErrnoException).code ?? '');
}

function vanished(error: unknown, relPath: string): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR')
    throw new InventoryChangedError(`Document removed during inventory: ${relPath}`);
  throw error;
}

function folderVanished(error: unknown, relPath: string): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR')
    throw new InventoryChangedError(`Folder removed during inventory: ${relPath || '.'}`);
  throw error;
}

function listedDirectoryNames(entries: readonly Dirent[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of entries)
    if (entry.isDirectory() || (entry.name === '.git' && entry.isFile())) names.add(entry.name);
  return names;
}

export async function directoryListingsMatch(
  listings: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<boolean> {
  for (const [directory, listed] of listings) {
    let entries: Dirent[];
    try {
      if ((await realpath(directory)) !== directory) return false;
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = boundedErrnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
    const current = listedDirectoryNames(entries);
    if (current.size !== listed.size) return false;
    for (const name of current) if (!listed.has(name)) return false;
  }
  return true;
}

export type RootStat = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>;

export function rootIdentityOf(path: string, stat: RootStat, metadataRoot?: string): RootIdentity {
  const { dev, ino, birth } = fsIdentityOf(stat);
  return {
    path,
    device: dev,
    inode: ino,
    ...(birth === undefined ? {} : { birth }),
    ...(metadataRoot === undefined ? {} : { metadataRoot }),
  };
}

export async function identifyRoot(folder: string, metadataRoot?: string): Promise<RootIdentity> {
  const path = await realpath(folder);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Project root is not a directory');
  return rootIdentityOf(path, stat, metadataRoot);
}

const rootsComparedByIds = new WeakSet<RootIdentity>();

export function sameRootFolder(
  started: RootIdentity,
  current: RootIdentity,
  readsBirthTimesNow: () => boolean = statKeepsBirthTimesNow,
): boolean {
  if (
    current.path !== started.path ||
    current.device !== started.device ||
    current.inode !== started.inode
  )
    return false;
  if (rootsComparedByIds.has(started) || birthsAgree(started.birth, current.birth)) return true;
  if (readsBirthTimesNow()) return false;
  rootsComparedByIds.add(started);
  log.warn(
    { folder: started.path, outcome: 'creation-times-lost' },
    'This process no longer reads real creation times, so the folder is recognized by its device and file id alone from now on',
  );
  return true;
}

export async function assertRootIdentity(root: RootIdentity): Promise<void> {
  let path: string;
  let stat: BigIntStats;
  try {
    path = await realpath(root.path);
    stat = await lstat(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw new BrainFolderGoneError(root.path, 'missing');
    throw error;
  }
  if (!stat.isDirectory() || !sameRootFolder(root, rootIdentityOf(path, stat)))
    throw new BrainFolderGoneError(root.path, 'replaced');
}

function shadowedDocSibling(
  relPath: string,
  docClass: ImportedDocClass,
  siblingAdmitted: (siblingPath: string) => boolean,
): boolean {
  if (docClass === 'markdown') {
    const { leaf, suffix } = splitDocFileName(relPath);
    return suffix === '.md' && siblingAdmitted(`${leaf}.mdx`);
  }
  return textFileYieldsToPageSibling(relPath, siblingAdmitted);
}

export function yieldsToPageSibling(file: Pick<ImportedFile, 'docClass' | 'shadowed'>): boolean {
  return file.shadowed && file.docClass !== 'markdown';
}

interface ClashCandidate {
  readonly relPath: string;
  readonly kind: 'document' | 'folder';
  readonly keys: readonly string[];
}

function siblingNameClashes(
  candidates: readonly ClashCandidate[],
  isStored: InventoryStored,
): Map<string, string> {
  const byKey = new Map<string, ClashCandidate[]>();
  for (const candidate of candidates)
    for (const key of candidate.keys) byKey.set(key, [...(byKey.get(key) ?? []), candidate]);
  const held = new Map<string, string>();
  const grouped = new Set<ClashCandidate>();
  for (const candidate of candidates) {
    if (grouped.has(candidate)) continue;
    const group: ClashCandidate[] = [];
    const pending = [candidate];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (grouped.has(next)) continue;
      grouped.add(next);
      group.push(next);
      for (const key of next.keys) pending.push(...(byKey.get(key) ?? []));
    }
    if (group.length < 2) continue;
    group.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    const stored = group.filter(({ relPath, kind }) => isStored(relPath, kind));
    for (const member of group) {
      if (stored.includes(member)) continue;
      const other = stored[0] ?? group.find((peer) => peer !== member);
      if (other !== undefined) held.set(member.relPath, other.relPath);
    }
  }
  return held;
}

function pathsBySplitName(parent: string, fileNames: ReadonlySet<string>): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const fileName of fileNames) {
    const actualPath = parent ? `${parent}/${fileName}` : fileName;
    const { leaf, suffix } = splitDocFileName(actualPath);
    const key = `${suffix}/${leaf}`;
    const paths = byName.get(key);
    if (paths === undefined) byName.set(key, [actualPath]);
    else paths.push(actualPath);
  }
  return byName;
}

export function admittedSiblingFiles(
  parent: string,
  fileNames: ReadonlySet<string>,
  filter: Pick<ContentFilter, 'isExcluded'>,
): (siblingPath: string) => boolean {
  let byName: Map<string, string[]> | undefined;
  return (siblingPath) => {
    const { leaf, suffix } = splitDocFileName(siblingPath);
    byName ??= pathsBySplitName(parent, fileNames);
    const paths = byName.get(`${suffix}/${leaf}`) ?? [];
    return paths.some((actualPath) => !filter.isExcluded(actualPath));
  };
}

const REGULAR_FILE = { regularFile: true };

type WalkFilter = Pick<ContentFilter, 'isExcluded' | 'isDirExcluded'> &
  Partial<Pick<ContentFilter, 'isSkillFolderFile'>>;

export type InventoryFilter = WalkFilter & { readonly createWalkSnapshot?: () => WalkFilter };

export async function countImportedDocs(
  root: RootIdentity,
  liveFilter: InventoryFilter,
  owned: ReadonlySet<string> = new Set(),
  nameRules: HostNameRules = LOCAL_DISK_NAME_RULES,
): Promise<number> {
  const filter = liveFilter.createWalkSnapshot?.() ?? liveFilter;
  let count = 0;
  const pending: string[] = [''];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    const entries = await readdir(join(root.path, parent), { withFileTypes: true }).catch(
      (error: unknown) => folderVanished(error, parent),
    );
    const fileNames = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    const siblingAdmitted = admittedSiblingFiles(parent, fileNames, filter);
    for (const entry of entries) {
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (
          !filter.isDirExcluded(relPath) &&
          localDiskSegmentHazard(entry.name, nameRules) === null
        )
          pending.push(relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const docClass = lexicalDocClass(relPath);
      if (docClass === undefined || filter.isExcluded(relPath, REGULAR_FILE)) continue;
      if (localDiskSegmentHazard(entry.name, nameRules) !== null) continue;
      if (shadowedDocSibling(relPath, docClass, siblingAdmitted)) continue;
      if (docClass === 'markdown' || owned.has(relPath)) {
        count++;
        continue;
      }
      const bytes = await readFile(join(root.path, relPath)).catch((error: unknown) =>
        vanished(error, relPath),
      );
      if (inImportScope({ relPath, bytes }, false)) count++;
    }
  }
  return count;
}

export async function* inventoryImportedDocs(
  root: RootIdentity,
  liveFilter: InventoryFilter,
  options?: InventoryOptions,
): AsyncGenerator<ImportedFile> {
  for await (const batch of inventoryImportedDocBatches(root, liveFilter, options))
    for (const file of batch) yield file;
}

export async function* inventoryImportedDocBatches(
  root: RootIdentity,
  liveFilter: InventoryFilter,
  {
    onDirectory,
    encoding = 'utf8',
    reuse,
    holdAlias,
    onOtherFile,
    onDirectoryIdentity,
    onDirectoryListing,
    onHeldName,
    onUnreadableDocument,
    isStored = () => false,
    ownsLink,
    onLink,
    nameRules = LOCAL_DISK_NAME_RULES,
    names: pathNames = new InventoryNames(),
  }: InventoryOptions = {},
): AsyncGenerator<readonly ImportedFile[]> {
  const filter = liveFilter.createWalkSnapshot?.() ?? liveFilter;
  const claimed = new Map<string, string>();
  const covered = async (
    relPath: string,
  ): Promise<{ fileIdentities: string[]; unreadable?: HeldEntryUnreadable }> => {
    const identities: { fileIdentities: string[]; unreadable?: HeldEntryUnreadable } = {
      fileIdentities: [],
    };
    await collectFileIdentities(join(root.path, relPath), relPath, filter, identities);
    return identities;
  };
  pathNames.turn();
  const holdName = async (
    ahead: ReadAhead,
    relPath: string,
    hazard: LocalDiskNameHazard,
    kind: HeldEntryKind,
  ): Promise<void> => {
    const entry = { kind, ...(await covered(relPath)) };
    ahead.report(() => onHeldName?.(relPath, hazard, entry));
  };
  const clashTarget = (candidate: ClashCandidate, sibling: string | undefined) => {
    const clashesWith =
      sibling ??
      (isStored(candidate.relPath, candidate.kind)
        ? undefined
        : candidate.keys
            .map((key) => claimed.get(key))
            .find((path) => path !== undefined && path !== candidate.relPath));
    if (clashesWith === undefined)
      for (const key of candidate.keys) if (!claimed.has(key)) claimed.set(key, candidate.relPath);
    return clashesWith;
  };
  const holdClash = async (
    ahead: ReadAhead,
    candidate: ClashCandidate,
    clashesWith: string,
  ): Promise<void> => {
    const entry = { kind: candidate.kind, ...(await covered(candidate.relPath)), clashesWith };
    ahead.report(() => onHeldName?.(candidate.relPath, 'name-clash', entry));
  };
  const readDocument = async (
    relPath: string,
    docClass: ImportedDocClass,
    namespaceKey: string,
    shadowed: boolean,
    directoryStat: BigIntStats,
    probe: () => Promise<PageStatResult | undefined>,
  ): Promise<DocumentRead> => {
    if (reuse) {
      const current =
        (await probe()) ??
        pageStatOf(
          await lstat(join(root.path, relPath), { bigint: true }).catch((error) =>
            vanished(error, relPath),
          ),
        );
      if (current instanceof Error) vanished(current, relPath);
      const cached =
        current.regularFile && current.nlink === 1n ? reuse(relPath, current) : undefined;
      if (cached && cached.shadowed === shadowed) return cached;
    }
    const handle = await open(
      join(root.path, relPath),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    ).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP')
        throw new InventoryChangedError(`Document replaced during inventory: ${relPath}`);
      if (onUnreadableDocument !== undefined && isDeniedRead(error)) return null;
      return vanished(error, relPath);
    });
    if (handle === null) return () => onUnreadableDocument?.(relPath);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile())
        throw new InventoryChangedError(`Document replaced during inventory: ${relPath}`);
      if (before.nlink !== 1n) {
        if (holdAlias !== undefined && (await holdAlias(relPath, before))) return undefined;
        if ((await handle.stat({ bigint: true })).nlink < 2n) {
          throw new InventoryChangedError(
            `Document link topology changed during inventory: ${relPath}`,
          );
        }
        return () =>
          onHeldName?.(relPath, 'hard-link', {
            kind: 'document',
            fileIdentities: [`${before.dev}:${before.ino}`],
          });
      }
      const bytes = await handle.readFile();
      try {
        if (encoding === 'utf8' || filter.isSkillFolderFile?.(relPath))
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return undefined;
      }
      const after = await handle.stat({ bigint: true });
      const current = await lstat(join(root.path, relPath), { bigint: true }).catch((error) =>
        vanished(error, relPath),
      );
      if (
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs ||
        current.isSymbolicLink() ||
        current.dev !== before.dev ||
        current.ino !== before.ino
      ) {
        throw new InventoryChangedError(`Document changed during inventory: ${relPath}`);
      }
      await assertRootIdentity(root);
      return {
        relPath,
        namespaceKey,
        docClass,
        shadowed,
        bytes,
        contentHash: createHash('sha256').update(bytes).digest('hex'),
        device: String(before.dev),
        inode: String(before.ino),
        modifiedNs: String(before.mtimeNs),
        changedNs: String(before.ctimeNs),
        birthNs: knownBirth(before, directoryStat),
        signature: fileSignature(before),
      };
    } finally {
      await handle.close();
    }
  };
  async function* walk(parent: string): AsyncGenerator<readonly ImportedFile[]> {
    const ahead = new ReadAhead();
    try {
      yield* walkFolder(parent, ahead);
      yield* ahead.deliver();
    } catch (error) {
      yield* ahead.deliver();
      throw error;
    } finally {
      await ahead.settled();
    }
  }
  async function* walkFolder(
    parent: string,
    ahead: ReadAhead,
  ): AsyncGenerator<readonly ImportedFile[]> {
    await assertRootIdentity(root);
    const directory = join(root.path, parent);
    const gone = (error: unknown): never => folderVanished(error, parent);
    if ((await realpath(directory).catch(gone)) !== directory) {
      throw new Error('Import directory identity changed');
    }
    const directoryStat = await lstat(directory, { bigint: true }).catch(gone);
    if (directoryStat.isSymbolicLink()) throw new Error('Import directory identity changed');
    if (!directoryStat.isDirectory()) {
      throw new InventoryChangedError(`Folder replaced during inventory: ${parent || '.'}`);
    }
    if (parent && onDirectoryIdentity) {
      const rootStat = await lstat(root.path, { bigint: true });
      onDirectoryIdentity(parent, brainFolderIdentity(directoryStat, root.path, rootStat));
    }
    const entries = await readdir(directory, { withFileTypes: true }).catch(gone);
    onDirectoryListing?.(directory, listedDirectoryNames(entries));
    const fileNames = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    const siblingAdmitted = admittedSiblingFiles(parent, fileNames, filter);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let pageStats: Promise<ReadonlyMap<string, PageStatResult> | undefined> | undefined;
    const statPages = async (): Promise<ReadonlyMap<string, PageStatResult> | undefined> => {
      const names = entries
        .filter(
          (entry) =>
            entry.isFile() &&
            lexicalDocClass(parent ? `${parent}/${entry.name}` : entry.name) !== undefined,
        )
        .map((entry) => entry.name);
      const stats = await lstatPages(names.map((name) => join(directory, name)));
      const byName = stats && new Map(names.map((name, index) => [name, stats[index]]));
      statsInHand = byName;
      return byName;
    };
    let statsInHand: ReadonlyMap<string, PageStatResult | undefined> | undefined;
    const probeOf = (name: string) => async (): Promise<PageStatResult | undefined> => {
      pageStats ??= statPages();
      return (await pageStats)?.get(name);
    };
    const reusedInHand = (
      relPath: string,
      name: string,
      shadowed: boolean,
    ): ImportedFile | undefined => {
      const current = statsInHand?.get(name);
      if (
        reuse === undefined ||
        current === undefined ||
        current instanceof Error ||
        !current.regularFile ||
        current.nlink !== 1n
      )
        return undefined;
      const cached = reuse(relPath, current);
      return cached?.shadowed === shadowed ? cached : undefined;
    };
    const candidateOf = (
      relPath: string,
      kind: ClashCandidate['kind'],
      shadowed = false,
    ): ClashCandidate => ({
      relPath,
      kind,
      keys:
        kind === 'folder' || shadowed
          ? pathNames.of(relPath).pathKeys
          : pathNames.documentOf(relPath).keys,
    });
    let mdxSibling: boolean | undefined;
    const shadowedOf = (relPath: string, docClass: ImportedDocClass): boolean => {
      if (docClass === 'markdown') {
        mdxSibling ??= [...fileNames].some((name) => name.toLowerCase().endsWith('.mdx'));
        if (!mdxSibling) return false;
      }
      return shadowedDocSibling(relPath, docClass, siblingAdmitted);
    };
    const hazards = entries.map((entry) => localDiskSegmentHazard(entry.name, nameRules));
    const named = entries.flatMap((entry, index) => {
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (hazards[index] !== null) return [];
      if (entry.isDirectory()) return [candidateOf(relPath, 'folder')];
      return lexicalDocClass(relPath) !== undefined && entry.isFile()
        ? [candidateOf(relPath, 'document')]
        : [];
    });
    const sharing = new Map<string, number>();
    for (const { keys } of named)
      for (const key of keys) sharing.set(key, (sharing.get(key) ?? 0) + 1);
    const siblingClashes = siblingNameClashes(
      named
        .filter(({ keys }) => keys.some((key) => (sharing.get(key) ?? 0) > 1))
        .flatMap(({ relPath, kind }) => {
          if (kind === 'folder')
            return filter.isDirExcluded(relPath) ? [] : [candidateOf(relPath, kind)];
          const docClass = lexicalDocClass(relPath);
          if (docClass === undefined || filter.isExcluded(relPath, REGULAR_FILE)) return [];
          return [candidateOf(relPath, kind, shadowedOf(relPath, docClass))];
        }),
      isStored,
    );
    for (const [index, entry] of entries.entries()) {
      if (ahead.full) yield* ahead.deliver(INVENTORY_READ_AHEAD - 1);
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const excluded =
          lexicalDocClass(relPath) === undefined
            ? filter.isDirExcluded(relPath)
            : filter.isExcluded(relPath);
        if (!excluded && ownsLink?.(relPath) !== true) ahead.report(() => onLink?.(relPath));
        continue;
      }
      const hazard = hazards[index] ?? null;
      if (entry.isDirectory()) {
        if (filter.isDirExcluded(relPath)) continue;
        if (hazard !== null) {
          await holdName(ahead, relPath, hazard, 'folder');
          continue;
        }
        const candidate = candidateOf(relPath, 'folder');
        const clashesWith = clashTarget(candidate, siblingClashes.get(relPath));
        if (clashesWith !== undefined) {
          await holdClash(ahead, candidate, clashesWith);
          continue;
        }
        yield* ahead.deliver();
        onDirectory?.(relPath);
        yield* walk(relPath);
        continue;
      }
      const docClass = lexicalDocClass(relPath);
      if (docClass === undefined) {
        if (entry.isFile() && !filter.isExcluded(relPath, REGULAR_FILE) && hazard !== null) {
          await holdName(ahead, relPath, hazard, 'file');
          continue;
        }
        ahead.report(() => onOtherFile?.(relPath));
        continue;
      }
      if (filter.isExcluded(relPath, entry.isFile() ? REGULAR_FILE : undefined)) continue;
      if (!entry.isFile()) throw new Error(`Import refuses a non-regular document: ${relPath}`);
      if (hazard !== null) {
        await holdName(ahead, relPath, hazard, 'document');
        continue;
      }
      const { namespaceKey } = pathNames.documentOf(relPath);
      const shadowed = shadowedOf(relPath, docClass);
      const candidate = candidateOf(relPath, 'document', shadowed);
      const clashesWith = clashTarget(candidate, siblingClashes.get(relPath));
      if (clashesWith !== undefined) {
        await holdClash(ahead, candidate, clashesWith);
        continue;
      }
      const reused = reusedInHand(relPath, entry.name, shadowed);
      if (reused !== undefined) ahead.ready(reused);
      else
        ahead.read(
          readDocument(
            relPath,
            docClass,
            namespaceKey,
            shadowed,
            directoryStat,
            probeOf(entry.name),
          ),
        );
    }
  }
  yield* walk('');
  await assertRootIdentity(root);
}

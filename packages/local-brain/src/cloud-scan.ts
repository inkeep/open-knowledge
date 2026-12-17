import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
import {
  CLOUD_INTAKE_MAX_ASSET_BYTES,
  DOCUMENT_OPEN_BYTE_LIMIT,
  LEGACY_SKILL_STORE_ROOT,
  parseFrontmatterYaml,
} from '@inkeep/openknowledge-core';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  SKILL_FILE_ASSET_EXT,
} from '@inkeep/openknowledge-core/asset-type';
import type {
  CloudConvertBlocker,
  CloudConvertFolderCount,
  CloudConvertListedBlockerReason,
  CloudConvertPathSample,
  CloudConvertStaysLocalItem,
  CloudConvertStaysLocalKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  fileRouteOfName,
  isWholeFileUtf8,
  NAME_ONLY_SCOPE,
  type RouteVerdict,
  routeAndAdmit,
} from '@inkeep/openknowledge-core/route-admit';
import {
  pathHasSecretBearingDirSegment,
  type ReadFileHead,
} from '@inkeep/openknowledge-core/secret-paths';
import { brainSettingsFile } from '@inkeep/openknowledge-core/server';
import {
  BRAIN_SETTINGS,
  type BrainSettingsList,
  createSettingsReader,
  type SettingsSource,
  type SettingValues,
} from '@inkeep/openknowledge-core/settings';
import {
  createFolderRouteScope,
  type FolderEntryKind,
  folderFileAt,
  type Utf8VerdictCache,
} from '@inkeep/openknowledge-server';
import { assetContentTypeForPath } from '@inkeep/openknowledge-server/asset-serving';
import { parseImportedAssetPath } from '@inkeep/openknowledge-sqlite-storage/brain-import/assets';
import { withoutDocSuffix } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/names';
import { fileHoldsDocumentBytes, lexicalDocClass } from './document-class.ts';
import { isDeniedRead } from './inventory.ts';

const PATH_SAMPLE_LIMIT = 5;

export const STAYS_LOCAL_PATH_LIMIT = 200;

export type CloudConversionSettings = Partial<SettingValues<BrainSettingsList>>;

export interface CloudExportAttachment {
  readonly relPath: string;
  readonly absPath: string;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly skillFile?: true;
}

export interface FolderScan {
  readonly documents: readonly string[];
  readonly attachments: readonly { readonly relPath: string; readonly size: number }[];
  readonly tooLarge: readonly string[];
  readonly unstorableNames: readonly string[];
  readonly secrets: readonly string[];
  readonly unreadableDocuments: readonly string[];
  readonly unavailableDocuments: readonly string[];
  readonly nameCollisions: readonly string[];
}

async function bytesUnlessDenied(path: string): Promise<Uint8Array | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isDeniedRead(error)) return null;
    throw error;
  }
}

export interface UploadScope {
  isDirExcluded(relDir: string): boolean;
  isIgnoredByRules(relPath: string, kind: FolderEntryKind): boolean;
  admitsDocument(relPath: string): boolean;
  isSkillFolderFile(relPath: string): boolean;
  route(relPath: string, pageExists?: (pagePath: string) => boolean): RouteVerdict;
  readsAsUtf8(relPath: string): boolean | undefined;
}

function ancestorDirs(relPath: string): string[] {
  const segments = relPath.split('/');
  return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'));
}

export function isRoutablePath(relPath: string, readHead: ReadFileHead): boolean {
  return routeAndAdmit({ relPath, readHead }, NAME_ONLY_SCOPE).route !== 'out-of-scope';
}

export function isDocumentLanePath(relPath: string, scope: Pick<UploadScope, 'route'>): boolean {
  if (routeAndAdmit({ relPath }, NAME_ONLY_SCOPE).route !== 'page') return false;
  return fileRouteOfName(relPath) === 'page' || scope.route(relPath).route === 'page';
}

export function isOversizedPageFile(
  file: { readonly relPath: string; readonly size: number },
  scope: Pick<UploadScope, 'route'>,
): boolean {
  return isDocumentLanePath(file.relPath, scope) && file.size > DOCUMENT_OPEN_BYTE_LIMIT;
}

export type StoredFileVerdict =
  | { readonly kind: 'asset'; readonly assetClass: string }
  | { readonly kind: 'document' }
  | { readonly kind: 'too-large' };

interface StoredFileFacts {
  readonly skillFile?: boolean;
  readonly yieldsToPage?: boolean;
}

export async function storedFileVerdict(
  absPath: string,
  relPath: string,
  size: number,
  { skillFile = false, yieldsToPage = false }: StoredFileFacts = {},
): Promise<StoredFileVerdict> {
  const docClass = lexicalDocClass(relPath);
  if (
    !yieldsToPage &&
    docClass !== undefined &&
    !(skillFile && docClass === 'markdown') &&
    (await fileHoldsDocumentBytes(absPath, relPath))
  )
    return { kind: 'document' };
  if (size > CLOUD_INTAKE_MAX_ASSET_BYTES) return { kind: 'too-large' };
  if (skillFile) return { kind: 'asset', assetClass: SKILL_FILE_ASSET_EXT };
  return { kind: 'asset', assetClass: await cloudAssetClassFor(relPath, await readHead(absPath)) };
}

interface CloudScopeOptions {
  readonly projectDir: string;
}

interface CloudScanOptions extends CloudScopeOptions {
  readonly maxFileBytes: number;
}

export interface CloudFolderSyncFile {
  readonly relPath: string;
  readonly size: number;
}

export interface DescribedAttachments {
  readonly imported: readonly CloudExportAttachment[];
  readonly folderSync: readonly CloudFolderSyncFile[];
}

export function cloudUploadScope(folder: string, options: CloudScopeOptions): UploadScope {
  const scope = createFolderRouteScope(folder, {
    projectDir: options.projectDir,
    liveIgnoreFiles: true,
  });
  const utf8Cache: Utf8VerdictCache = new Map();
  return {
    isDirExcluded: scope.isDirExcluded,
    isIgnoredByRules: scope.isIgnoredByRules,
    isSkillFolderFile: scope.isSkillFolderFile,
    admitsDocument: (relPath) => scope.refusal(relPath, 'page') === undefined,
    route: (relPath, pageExists) =>
      routeAndAdmit(folderFileAt(folder, relPath, utf8Cache), {
        ...scope,
        ...(pageExists === undefined ? {} : { pageExists }),
      }),
    readsAsUtf8: (relPath) => folderFileAt(folder, relPath, utf8Cache).readsAsUtf8?.(),
  };
}

export function cloudFold(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

export function findCloudNameCollisions(files: {
  readonly documents: readonly string[];
  readonly attachments: readonly string[];
}): string[] {
  const seen = new Map<string, { readonly name: string; readonly path: string }>();
  const collisions = new Set<string>();
  const claim = (namespace: string, name: string, path: string): void => {
    const key = `${namespace}:${cloudFold(name)}`;
    const previous = seen.get(key);
    if (previous === undefined) seen.set(key, { name, path });
    else if (previous.name !== name) {
      collisions.add(previous.path);
      collisions.add(path);
    }
  };
  for (const path of [...files.documents, ...files.attachments])
    for (const dir of ancestorDirs(path)) claim('folder', dir, dir);
  for (const path of files.documents) claim('document', withoutDocSuffix(path), path);
  for (const path of files.attachments) claim('file', path, path);
  return [...collisions].sort();
}

async function readHead(path: string): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const head = new Uint8Array(ASSET_CLASS_PROBE_BYTES);
    const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function scanFolderForCloud(
  folder: string,
  options: CloudScanOptions,
): Promise<FolderScan> {
  const root = await realpath(folder);
  const scope = cloudUploadScope(root, options);
  const documents: string[] = [];
  const attachments: { relPath: string; size: number }[] = [];
  const tooLarge: string[] = [];
  const unstorableNames: string[] = [];
  const secrets: string[] = [];
  const unreadableDocuments: string[] = [];
  const unavailableDocuments: string[] = [];
  const withheld = (relPath: string, kind: FolderEntryKind): void => {
    if (!scope.isIgnoredByRules(relPath, kind)) secrets.push(relPath);
  };
  const pending = [''];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    const entries = await readdir(join(root, parent), { withFileTypes: true });
    const pagePaths = new Set(
      entries
        .filter((entry) => entry.isFile())
        .map((entry) => (parent ? `${parent}/${entry.name}` : entry.name))
        .filter(
          (relPath) => fileRouteOfName(relPath) === 'page' && scope.route(relPath).route === 'page',
        )
        .map(cloudFold),
    );
    const pageExists = (pagePath: string): boolean => pagePaths.has(cloudFold(pagePath));
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!scope.isDirExcluded(relPath)) pending.push(relPath);
        else if (pathHasSecretBearingDirSegment(relPath)) withheld(relPath, 'dir');
        continue;
      }
      if (!entry.isFile()) continue;
      const verdict = scope.route(relPath, pageExists);
      if (verdict.route === 'out-of-scope') {
        if (verdict.reason === 'secret') withheld(relPath, 'file');
        continue;
      }
      if (verdict.route === 'page') {
        documents.push(relPath);
        const utf8 = scope.readsAsUtf8(relPath);
        const bytes = utf8 === undefined ? await bytesUnlessDenied(join(root, relPath)) : undefined;
        if (bytes === null) unavailableDocuments.push(relPath);
        else if (utf8 === false || (bytes !== undefined && !isWholeFileUtf8(bytes)))
          unreadableDocuments.push(relPath);
        continue;
      }
      const stat = await lstat(join(root, relPath));
      if (!parseImportedAssetPath(relPath).ok) unstorableNames.push(relPath);
      else if (stat.size > options.maxFileBytes) tooLarge.push(relPath);
      else attachments.push({ relPath, size: stat.size });
    }
  }
  return {
    documents: documents.sort(),
    attachments: attachments.sort((a, b) => (a.relPath < b.relPath ? -1 : 1)),
    tooLarge: tooLarge.sort(),
    unstorableNames: unstorableNames.sort(),
    secrets: secrets.sort(),
    unreadableDocuments: unreadableDocuments.sort(),
    unavailableDocuments: unavailableDocuments.sort(),
    nameCollisions: findCloudNameCollisions({
      documents,
      attachments: attachments.map((attachment) => attachment.relPath),
    }),
  };
}

export interface PageFilesOffTheFileLane {
  readonly nonUtf8: readonly string[];
  readonly unavailable: readonly string[];
}

export async function pageFilesOffTheFileLane(
  folder: string,
  attachments: readonly { readonly relPath: string }[],
  pagePaths: ReadonlySet<string>,
): Promise<PageFilesOffTheFileLane> {
  const nonUtf8: string[] = [];
  const unavailable: string[] = [];
  for (const { relPath } of attachments) {
    if (!pagePaths.has(relPath)) continue;
    const bytes = await bytesUnlessDenied(join(folder, relPath));
    if (bytes === null) unavailable.push(relPath);
    else if (!isWholeFileUtf8(bytes)) nonUtf8.push(relPath);
  }
  return { nonUtf8: nonUtf8.sort(), unavailable: unavailable.sort() };
}

export async function describeAttachments(
  folder: string,
  attachments: readonly { readonly relPath: string }[],
  options: CloudScopeOptions,
): Promise<DescribedAttachments> {
  const root = await realpath(folder);
  const scope = cloudUploadScope(root, options);
  const imported: CloudExportAttachment[] = [];
  const folderSync: CloudFolderSyncFile[] = [];
  for (const attachment of attachments) {
    const absPath = join(root, attachment.relPath);
    const handle = await open(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) continue;
      if (stat.size > CLOUD_INTAKE_MAX_ASSET_BYTES) {
        folderSync.push({ relPath: attachment.relPath, size: stat.size });
        continue;
      }
      const bytes = await handle.readFile();
      const skillFile = scope.isSkillFolderFile(attachment.relPath);
      imported.push({
        relPath: attachment.relPath,
        absPath,
        size: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentType: skillFile
          ? 'application/octet-stream'
          : (assetContentTypeForPath(attachment.relPath) ?? 'application/octet-stream'),
        ...(skillFile ? { skillFile: true as const } : {}),
      });
    } finally {
      await handle.close();
    }
  }
  return { imported, folderSync };
}

function settingPaths(value: unknown, prefix: string, depth: number): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth === 0)
    return prefix ? [prefix] : [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    settingPaths(child, prefix ? `${prefix}.${key}` : key, depth - 1),
  );
}

function declaredForBrain(path: string): boolean {
  return BRAIN_SETTINGS.some(
    ({ name }) => path === name || path.startsWith(`${name}.`) || name.startsWith(`${path}.`),
  );
}

export async function chosenBrainSettings(
  source: SettingsSource,
): Promise<CloudConversionSettings> {
  const answer = await createSettingsReader({ settings: BRAIN_SETTINGS, source }).read({
    canChange: false,
  });
  return Object.fromEntries(
    BRAIN_SETTINGS.flatMap(({ name }) => {
      const reading = answer.settings[name];
      return reading.source === 'chosen' ? [[name, reading.value]] : [];
    }),
  ) as CloudConversionSettings;
}

export async function brainSettingsStayingLocal(brainDir: string): Promise<string[]> {
  const { text: source } = await brainSettingsFile(brainDir).read([]);
  if (source === undefined) return [];
  return settingPaths(parseFrontmatterYaml(source).map ?? {}, '', 2)
    .filter((path) => !declaredForBrain(path))
    .sort();
}

export async function listLegacySkills(contentDir: string): Promise<string[]> {
  try {
    const entries = await readdir(join(contentDir, LEGACY_SKILL_STORE_ROOT), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
      .map((entry) => posix.join(LEGACY_SKILL_STORE_ROOT, entry.name))
      .sort();
  } catch {
    return [];
  }
}

async function threadMetaFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith('.meta.json'));
  } catch {
    return [];
  }
}

export async function countAgentConversations(options: {
  readonly lockDir: string;
  readonly globalDir: string;
  readonly contentDir: string;
}): Promise<number> {
  let count = (await threadMetaFiles(join(options.lockDir, 'threads'))).length;
  const globalThreads = join(options.globalDir, 'threads');
  const contentRoot = await realpath(options.contentDir).catch(() => options.contentDir);
  for (const name of await threadMetaFiles(globalThreads)) {
    try {
      const meta = JSON.parse(await readFile(join(globalThreads, name), 'utf8')) as {
        cwd?: unknown;
      };
      if (typeof meta.cwd !== 'string') continue;
      const cwd = await realpath(meta.cwd).catch(() => meta.cwd as string);
      if (cwd === contentRoot) count++;
    } catch {}
  }
  return count;
}

export function pathSample(paths: readonly string[]): CloudConvertPathSample {
  return { count: paths.length, examples: paths.slice(0, PATH_SAMPLE_LIMIT) };
}

function topFolderCounts(paths: readonly string[]): CloudConvertFolderCount[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const slash = path.indexOf('/');
    const folder = slash === -1 ? '' : path.slice(0, slash);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts].map(([folder, count]) => ({ folder, count }));
}

function listedFiles(paths: readonly string[], count: number) {
  const sorted = [...paths].sort();
  return {
    count,
    examples: sorted.slice(0, STAYS_LOCAL_PATH_LIMIT),
    folders: topFolderCounts(sorted),
  };
}

export function staysLocalItem(
  kind: Exclude<CloudConvertStaysLocalKind, 'too-large-file'>,
  paths: readonly string[],
  count = paths.length,
): CloudConvertStaysLocalItem[] {
  return count === 0 ? [] : [{ kind, ...listedFiles(paths, count) }];
}

export function tooLargeFilesItem(
  paths: readonly string[],
  limitBytes: number,
): CloudConvertStaysLocalItem[] {
  return paths.length === 0
    ? []
    : [{ kind: 'too-large-file', limitBytes, ...listedFiles(paths, paths.length) }];
}

export function blocker(
  reason: CloudConvertListedBlockerReason,
  items: readonly string[],
): CloudConvertBlocker[] {
  return items.length > 0 ? [{ reason, items: [...items] }] : [];
}

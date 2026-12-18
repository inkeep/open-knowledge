import { Buffer } from 'node:buffer';
import {
  BUILTIN_SKILL_HASH_KEY,
  BUILTIN_SKILL_VERSION_KEY,
  builtinSkillContentHash,
  classifySkillServability,
  estimateSkillCost,
  formatDocumentVersion,
  groupSkillsByIdentity,
  isReservedBrainStatePath,
  locateServedSkillPath,
  parseFrontmatterRecord,
  SERVED_SKILL_ROOTS,
  SKILL_SERVE_MAX_BYTES,
  SKILL_SERVE_MAX_FILES,
  type SkillCostTiers,
  type SkillHostId,
  type SkillUnservableReason,
  skillFileDigest,
} from '@inkeep/openknowledge-core';
import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CrdtFileSystem, type CrdtFileSystemDeps, type ReadBudget } from '../bash/crdt-fs.ts';
import type { ExecCallDeps } from '../bash/exec-call.ts';
import { RefusalLog } from '../bash/refusals.ts';
import { linkedPath } from '../brain-document-name.ts';
import {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from '../managed-rename-rewrite.ts';
import { getLogger } from '../runtime-logger.ts';
import { BUNDLE_SKILL_NAME } from '../skill-bundles.ts';
import type {
  AssetStore,
  CatalogSnapshotEntry,
  DocRegistry,
  FolderAssetNode,
  FolderNode,
  StoredHeadStat,
  StoredHeadVersion,
} from '../storage/providers.ts';

type SkillCatalogStore = Pick<ExecCallDeps['store'], 'corpus' | 'ledger'> & {
  readonly registry: ExecCallDeps['store']['registry'] &
    Pick<DocRegistry, 'resolveLinkedPath' | 'listSymlinks'>;
  readonly assets?: Pick<AssetStore, 'get'>;
  readonly servesUnstampedBuiltinSkill?: boolean;
};

const log = getLogger('skill-catalog');

function managedSkillStamp(
  frontmatter: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const metadata = frontmatter.metadata;
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  const value: unknown = Reflect.get(metadata, key);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function managedSkillVersion(
  frontmatter: Readonly<Record<string, unknown>>,
): string | undefined {
  return managedSkillStamp(frontmatter, BUILTIN_SKILL_VERSION_KEY);
}

export function managedSkillHash(
  frontmatter: Readonly<Record<string, unknown>>,
): string | undefined {
  return managedSkillStamp(frontmatter, BUILTIN_SKILL_HASH_KEY);
}

interface ServedSkillFile {
  readonly kind?: 'asset';
  readonly path: string;
  readonly size: number;
  readonly digest: string;
}

export type ServedSkill = {
  readonly name: string;
  readonly path: string;
  readonly copies: readonly string[];
  readonly files: readonly ServedSkillFile[];
  readonly size?: SkillCostTiers;
  readonly managedContentHash?: string;
} & (
  | {
      readonly servable: true;
      readonly description: string;
      readonly frontmatter: Readonly<Record<string, unknown>>;
    }
  | {
      readonly servable: false;
      readonly reason: SkillUnservableReason;
      readonly description?: string;
    }
);

interface ServedSkillFileRead {
  readonly path: string;
  readonly text: string;
  readonly skill: ServedSkill;
}

export interface ServedSkillBundle {
  readonly assets?: readonly ServedSkillFile[];
  readonly skill: ServedSkill;
  readonly files: readonly { readonly path: DocumentPath; readonly text: string }[];
}

interface RevisionedSkillListing {
  readonly skills: readonly ServedSkill[];
  readonly revision: string | undefined;
}

export interface SkillContentListOptions {
  readonly names?: ReadonlySet<string>;
  readonly folderPath?: string;
  readonly signal?: AbortSignal;
  readonly maxBytes: number;
}

export type SkillContentListing =
  | {
      readonly kind: 'listed';
      readonly skills: readonly ServedSkill[];
      readonly bundles: ReadonlyMap<string, ServedSkillBundle>;
      readonly missing: ReadonlySet<string>;
      readonly atHead: boolean;
      readonly revision: string | undefined;
    }
  | { readonly kind: 'too-large' };

export interface SkillCatalog {
  readServedSkillBytes?(path: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  listServedSkillsWithContent?(options: SkillContentListOptions): Promise<SkillContentListing>;
  listServedSkills(filter?: { readonly name: string }): Promise<readonly ServedSkill[]>;
  listServedSkillsWithRevision(): Promise<RevisionedSkillListing>;
  revision(): Promise<string | undefined>;
  readServedSkill(folderPath: string, signal?: AbortSignal): Promise<ServedSkillBundle | undefined>;
  readServedSkillFile(path: string): Promise<ServedSkillFileRead | undefined>;
  skillLinks?(): SkillLinkState;
}

export interface SkillLinkState {
  readonly hostAliases: Readonly<Record<string, string>>;
  readonly linkedHosts: ReadonlyMap<string, readonly SkillHostId[]>;
}

interface SkillFolder {
  readonly host: SkillHostId;
  readonly name: string;
  readonly path: string;
  readonly files: DocumentPath[];
  hasBinaryAsset: boolean;
  hasPendingAsset: boolean;
  readonly assets: Extract<FolderAssetNode, { readonly state?: undefined }>[];
}

interface ReadSkill {
  readonly skill: ServedSkill;
  readonly host: SkillHostId;
  readonly contentHash: string;
}

const UTF8 = new TextEncoder();

function isNoEntry(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, 'code') === 'ENOENT';
}

const CATALOG_READ_BUDGET: ReadBudget = { files: 20_000, bytes: 256 * 1024 * 1024 };

export function skillFolders(
  snapshot: readonly CatalogSnapshotEntry[],
  folders: readonly FolderNode[],
): SkillFolder[] {
  const byPath = new Map<string, SkillFolder>();
  const skills = new Set<string>();
  const folderOf = (path: string): SkillFolder | undefined => {
    const located = locateServedSkillPath(path);
    if (!located) return undefined;
    const folder = `${located.root}/${located.name}`;
    let entry = byPath.get(folder);
    if (!entry) {
      entry = {
        host: located.host,
        name: located.name,
        path: folder,
        files: [],
        hasBinaryAsset: false,
        hasPendingAsset: false,
        assets: [],
      };
      byPath.set(folder, entry);
    }
    return entry;
  };
  for (const entry of snapshot) {
    if (isReservedBrainStatePath(entry.path)) continue;
    const folder = folderOf(entry.path);
    if (!folder) continue;
    folder.files.push(entry.path);
    if (entry.path === `${folder.path}/SKILL.md`) skills.add(folder.path);
  }
  for (const node of folders) {
    for (const asset of node.assets ?? []) {
      if (isReservedBrainStatePath(asset.path)) continue;
      const folder = folderOf(asset.path);
      if (!folder) continue;
      if (asset.state !== undefined) {
        folder.hasPendingAsset = true;
        continue;
      }
      if (folder.files.some((file) => file === asset.path)) continue;
      folder.hasBinaryAsset = true;
      folder.assets.push(asset);
    }
  }
  return [...skills].flatMap((path) => {
    const folder = byPath.get(path);
    if (!folder) return [];
    folder.files.sort();
    folder.assets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return [folder];
  });
}

function statedDescription(skillMd: string): { description?: string } {
  const description = parseFrontmatterRecord(skillMd)?.description;
  return typeof description === 'string' && description.trim() !== '' ? { description } : {};
}

async function readSkill(
  readFile: (path: string) => Promise<string>,
  folder: SkillFolder,
  servesUnstampedBuiltinSkill: boolean,
): Promise<{ readonly read: ReadSkill; readonly texts: ReadonlyMap<string, string> }> {
  const skillMdPath = `${folder.path}/SKILL.md`;
  const skillMd = await readFile(skillMdPath);
  const texts = new Map<string, string>();
  const files: ServedSkillFile[] = [];
  let totalBytes = folder.assets.reduce((total, asset) => total + asset.byteLength, 0);
  const fileCount = folder.files.length + folder.assets.length;
  if (fileCount <= SKILL_SERVE_MAX_FILES) {
    for (const path of folder.files) {
      const text = path === skillMdPath ? skillMd : await readFile(path);
      const size = Buffer.byteLength(text, 'utf8');
      texts.set(path, text);
      files.push({ path, size, digest: await skillFileDigest(text) });
      totalBytes += size;
      if (totalBytes > SKILL_SERVE_MAX_BYTES) break;
    }
  }
  for (const asset of folder.assets)
    files.push({
      path: asset.path,
      size: asset.byteLength,
      kind: 'asset',
      digest: asset.sha256
        ? `sha256:${asset.sha256.replace(/^sha256:/, '')}`
        : `metadata:${await skillFileDigest(JSON.stringify(asset))}`,
    });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const classified = classifySkillServability({
    dirName: folder.name,
    skillMd,
    fileCount,
    totalBytes,
    hasBinaryAsset: folder.hasBinaryAsset,
  });
  const servability =
    classified.servable &&
    classified.name === BUNDLE_SKILL_NAME.discovery &&
    !servesUnstampedBuiltinSkill &&
    managedSkillVersion(classified.frontmatter) === undefined
      ? { servable: false as const, reason: 'reserved_name' as const }
      : classified;
  const size =
    classified.servable && texts.size === folder.files.length
      ? estimateSkillCost({
          name: classified.name,
          description: classified.description,
          skillMd,
          files: [
            ...[...texts].map(([path, text]) => ({
              relPath: path.slice(folder.path.length + 1),
              content: text,
            })),
            ...folder.assets.map((asset) => ({
              relPath: asset.path.slice(folder.path.length + 1),
              content: null,
            })),
          ],
        })
      : undefined;
  const documentFiles = files.filter((file) => file.kind !== 'asset');
  const contentHash =
    documentFiles.length === folder.files.length
      ? await skillFileDigest(
          documentFiles
            .map((file) => `${file.path.slice(folder.path.length)}\n${file.digest}\n`)
            .join(''),
        )
      : `partial:${folder.path}`;
  const managedContentHash =
    folder.name === BUNDLE_SKILL_NAME.discovery &&
    folder.assets.length === 0 &&
    files.length === fileCount
      ? await builtinSkillContentHash(
          [...texts].map(([path, text]) => ({ path: path.slice(folder.path.length + 1), text })),
        )
      : undefined;
  return {
    read: {
      skill: {
        name: folder.name,
        path: folder.path,
        copies: [folder.path],
        files,
        ...(size === undefined ? {} : { size }),
        ...(managedContentHash === undefined ? {} : { managedContentHash }),
        ...(servability.servable ? servability : { ...servability, ...statedDescription(skillMd) }),
      },
      host: folder.host,
      contentHash,
    },
    texts,
  };
}

function onlyNamed(name: string | undefined): ReadonlySet<string> | undefined {
  return name === undefined ? undefined : new Set([name]);
}

function canonicalSkills(read: readonly ReadSkill[]): ReadSkill[] {
  return groupSkillsByIdentity(
    read.map((entry) => ({
      name: entry.skill.name,
      scope: 'project' as const,
      editor: entry.host,
      contentHash: entry.contentHash,
      read: entry,
    })),
  ).map((group) => ({
    ...group.canonical.read,
    skill: {
      ...group.canonical.read.skill,
      copies: [group.canonical, ...group.copies].map((occurrence) => occurrence.read.skill.path),
    },
  }));
}

function versionKey(version: StoredHeadVersion | undefined): string | undefined {
  return version && formatDocumentVersion(version.epoch, version.seq);
}

interface UnchangedSkill {
  readonly fingerprint: string;
  readonly read: ReadSkill;
}

const SKILL_TEXT_CACHE_UNITS = 4 * 1024 * 1024;

function textCache(capacity: number) {
  const entries = new Map<string, string>();
  let units = 0;
  return {
    get(key: string): string | undefined {
      const text = entries.get(key);
      if (text === undefined) return undefined;
      entries.delete(key);
      entries.set(key, text);
      return text;
    },
    set(key: string, text: string): void {
      if (text.length > capacity) return;
      const previous = entries.get(key);
      if (previous !== undefined) {
        entries.delete(key);
        units -= previous.length;
      }
      entries.set(key, text);
      units += text.length;
      for (const [oldest, evicted] of entries) {
        if (units <= capacity) break;
        entries.delete(oldest);
        units -= evicted.length;
      }
    },
  };
}

export function createSkillCatalog(store: SkillCatalogStore): SkillCatalog {
  const unchanged = new Map<string, UnchangedSkill>();
  const texts = textCache(SKILL_TEXT_CACHE_UNITS);
  const unstated: ReadonlyMap<DocumentPath, StoredHeadStat> = new Map();
  const unmirrored: CrdtFileSystemDeps['corpus'] = {
    readMirroredHead: async () => ({ ok: false, reason: 'not-mirrored' }),
    statStoredHeads: (names) => store.corpus.statStoredHeads(names),
    readStoredHeadsMentioning: (needles, options) =>
      store.corpus.readStoredHeadsMentioning(needles, options),
  };
  const open = () => {
    const snapshot = store.registry.catalogSnapshot();
    const folders = store.registry.folderGraph();
    const readerAt = (stats: ReadonlyMap<DocumentPath, StoredHeadStat> | undefined) =>
      new CrdtFileSystem({
        registry: { catalogSnapshot: () => snapshot, folderGraph: () => folders },
        corpus: stats === undefined ? unmirrored : store.corpus,
        ledger: store.ledger,
        maxDocBytes: 0,
        createAssetMoveRewriteContext,
        rewriteAssetLinks: rewriteAssetLinksForMoves,
        refusals: new RefusalLog(),
        readBudget: CATALOG_READ_BUDGET,
        expectedHeads: new Map(
          [...(stats ?? unstated)].flatMap(([name, stat]): [DocumentPath, StoredHeadVersion][] =>
            stat.version === undefined ? [] : [[name, stat.version]],
          ),
        ),
      });
    const documents = new Map(snapshot.map((entry) => [entry.path, entry]));
    return { readerAt, documents, folders: skillFolders(snapshot, folders) };
  };
  const headVersions = async (
    folders: readonly SkillFolder[],
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
  ): Promise<ReadonlyMap<DocumentPath, StoredHeadStat> | undefined> => {
    const names = folders.flatMap((folder) =>
      folder.files.flatMap((path) => documents.get(path)?.path ?? []),
    );
    if (names.length === 0) return new Map();
    try {
      return await store.corpus.statStoredHeads(names);
    } catch (error) {
      log.warn(
        { err: error, outcome: 'stored-head-stat-failed', documents: names.length },
        'skill catalog could not stat stored heads, so it reads them without the head mirror',
      );
      return undefined;
    }
  };
  const textKey = (
    path: string,
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
    stats: ReadonlyMap<DocumentPath, StoredHeadStat>,
  ): string | undefined => {
    const entry = documents.get(path);
    const version = versionKey(entry && stats.get(entry.path)?.version);
    return entry && version && `${entry.id}@${version}`;
  };
  const fingerprintOf = (
    folder: SkillFolder,
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
    stats: ReadonlyMap<DocumentPath, StoredHeadStat>,
  ): string | undefined => {
    const parts: (string | boolean)[] = [JSON.stringify(folder.assets)];
    for (const path of folder.files) {
      const key = textKey(path, documents, stats);
      if (key === undefined) return undefined;
      parts.push(path, key);
    }
    return JSON.stringify(parts);
  };
  const textOf = async (
    fs: CrdtFileSystem,
    path: string,
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
    stats: ReadonlyMap<DocumentPath, StoredHeadStat>,
  ): Promise<{ readonly text: string; readonly atHead: boolean }> => {
    const key = textKey(path, documents, stats);
    const cached = key === undefined ? undefined : texts.get(key);
    if (cached !== undefined) return { text: cached, atHead: true };
    const readsBefore = fs.readLog().length;
    const text = await fs.readFile(path);
    const [read, ...more] = fs.readLog().slice(readsBefore);
    const atHead =
      key !== undefined &&
      more.length === 0 &&
      read?.version !== undefined &&
      versionKey(read.version) === versionKey(stats.get(read.documentPath)?.version);
    if (key !== undefined && atHead) texts.set(key, text);
    return { text, atHead };
  };
  const revisionOf = async (
    folders: readonly SkillFolder[],
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
    stats: ReadonlyMap<DocumentPath, StoredHeadStat>,
  ): Promise<string | undefined> => {
    const parts: string[] = [];
    for (const folder of [...folders].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const fingerprint = fingerprintOf(folder, documents, stats);
      if (fingerprint === undefined) return undefined;
      parts.push(folder.path, fingerprint);
    }
    return skillFileDigest(JSON.stringify(parts));
  };
  const readUnlessUnchanged = async (
    fs: CrdtFileSystem,
    folder: SkillFolder,
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
    stats: ReadonlyMap<DocumentPath, StoredHeadStat>,
    signal?: AbortSignal,
  ): Promise<{
    readonly read: ReadSkill;
    readonly texts?: ReadonlyMap<string, string>;
    readonly atFingerprint: boolean;
  }> => {
    const fingerprint = fingerprintOf(folder, documents, stats);
    const cached = unchanged.get(folder.path);
    if (fingerprint !== undefined && cached?.fingerprint === fingerprint)
      return { read: cached.read, atFingerprint: true };
    let allAtHead = true;
    const fresh = await readSkill(
      async (path) => {
        signal?.throwIfAborted();
        const { text, atHead } = await textOf(fs, path, documents, stats);
        allAtHead &&= atHead;
        return text;
      },
      folder,
      store.servesUnstampedBuiltinSkill === true,
    );
    const atFingerprint = fingerprint !== undefined && allAtHead;
    if (atFingerprint) unchanged.set(folder.path, { fingerprint, read: fresh.read });
    else unchanged.delete(folder.path);
    return { ...fresh, atFingerprint };
  };
  const readCanonical = async (
    readerAt: (stats: ReadonlyMap<DocumentPath, StoredHeadStat> | undefined) => CrdtFileSystem,
    documents: ReadonlyMap<string, CatalogSnapshotEntry>,
    folders: readonly SkillFolder[],
    names?: ReadonlySet<string>,
  ): Promise<{
    read: ReadSkill[];
    fs: CrdtFileSystem;
    stats: ReadonlyMap<DocumentPath, StoredHeadStat>;
    allAtFingerprint: boolean;
  }> => {
    const selected = folders.filter((folder) => names === undefined || names.has(folder.name));
    const stated = await headVersions(selected, documents);
    const fs = readerAt(stated);
    const stats = stated ?? unstated;
    const read: ReadSkill[] = [];
    let allAtFingerprint = true;
    for (const folder of selected) {
      const folderRead = await readUnlessUnchanged(fs, folder, documents, stats);
      read.push(folderRead.read);
      allAtFingerprint &&= folderRead.atFingerprint;
    }
    if (names === undefined) {
      const listed = new Set(selected.map((folder) => folder.path));
      for (const path of unchanged.keys()) if (!listed.has(path)) unchanged.delete(path);
    }
    return { read: canonicalSkills(read), fs, stats, allAtFingerprint };
  };
  const readCompanionBytes = async (
    asset: SkillFolder['assets'][number],
  ): Promise<Uint8Array<ArrayBuffer> | undefined> => {
    if (!store.assets || asset.byteLength > SKILL_SERVE_MAX_BYTES) return undefined;
    const result = await store.assets.get(asset.storedLeaf ?? asset.path);
    if (!result.ok) return undefined;
    const reader = result.stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > SKILL_SERVE_MAX_BYTES || size > asset.byteLength)
          throw new Error('Skill companion size changed.');
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    if (size !== asset.byteLength) throw new Error('Skill companion size changed.');
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
  return {
    skillLinks() {
      const hostAliases: Record<string, string> = {};
      const linkedHosts = new Map<string, SkillHostId[]>();
      const links = store.registry.listSymlinks?.() ?? [];
      if (links.length === 0) return { hostAliases, linkedHosts };
      for (const { host, root } of SERVED_SKILL_ROOTS) {
        const real = store.registry.resolveLinkedPath?.(root);
        if (real !== undefined && real !== root) hostAliases[host] = real;
      }
      for (const link of links) {
        const located = locateServedSkillPath(`${link.path}/SKILL.md`);
        if (located?.rel !== 'SKILL.md') continue;
        const real = store.registry.resolveLinkedPath?.(link.path);
        if (real === undefined) continue;
        linkedHosts.set(real, [...(linkedHosts.get(real) ?? []), located.host]);
      }
      return { hostAliases, linkedHosts };
    },
    async readServedSkillBytes(path) {
      const { readerAt, documents, folders } = open();
      const folder = folders.find(
        (candidate) =>
          candidate.files.some((file) => file === path) ||
          candidate.assets.some((asset) => asset.path === path),
      );
      if (!folder) return undefined;
      const asset = folder.assets.find((asset) => asset.path === path);
      if (!asset) {
        const stated = await headVersions([folder], documents);
        const bytes = new TextEncoder().encode(
          (await textOf(readerAt(stated), path, documents, stated ?? unstated)).text,
        );
        if (bytes.byteLength > SKILL_SERVE_MAX_BYTES)
          throw new Error('Skill file exceeds the byte limit.');
        return bytes;
      }
      return readCompanionBytes(asset);
    },
    async listServedSkills(filter) {
      const { readerAt, documents, folders } = open();
      return (await readCanonical(readerAt, documents, folders, onlyNamed(filter?.name))).read.map(
        (entry) => entry.skill,
      );
    },
    async listServedSkillsWithRevision() {
      const { readerAt, documents, folders } = open();
      const { read, stats, allAtFingerprint } = await readCanonical(readerAt, documents, folders);
      return {
        skills: read.map((entry) => entry.skill),
        revision: allAtFingerprint ? await revisionOf(folders, documents, stats) : undefined,
      };
    },
    async listServedSkillsWithContent({ names, folderPath, signal, maxBytes }) {
      signal?.throwIfAborted();
      const { readerAt, documents, folders } = open();
      const {
        read: selected,
        stats,
        allAtFingerprint,
      } = await readCanonical(
        readerAt,
        documents,
        folderPath === undefined ? folders : folders.filter((folder) => folder.path === folderPath),
        names,
      );
      const declared = selected.reduce(
        (total, entry) => total + entry.skill.files.reduce((sum, file) => sum + file.size, 0),
        0,
      );
      if (declared > maxBytes) return { kind: 'too-large' };
      const contentFs = readerAt(stats);
      const bundles = new Map<string, ServedSkillBundle>();
      const missing = new Set<string>();
      let bytes = 0;
      let allAtHead = true;
      for (const { skill } of selected) {
        signal?.throwIfAborted();
        const folder = folders.find((candidate) => candidate.path === skill.path);
        if (!folder) {
          missing.add(skill.path);
          allAtHead = false;
          continue;
        }
        const files: { path: DocumentPath; text: string }[] = [];
        let gone = false;
        for (const path of folder.files) {
          const text = await textOf(contentFs, path, documents, stats).catch((error: unknown) => {
            if (isNoEntry(error)) return undefined;
            throw error;
          });
          if (text === undefined) {
            gone = true;
            break;
          }
          allAtHead &&= text.atHead;
          bytes += UTF8.encode(text.text).byteLength;
          if (bytes > maxBytes) return { kind: 'too-large' };
          files.push({ path, text: text.text });
        }
        if (gone) {
          missing.add(skill.path);
          allAtHead = false;
          continue;
        }
        bundles.set(skill.path, {
          skill,
          files,
          ...(folder.assets.length === 0
            ? {}
            : { assets: skill.files.filter((file) => file.kind === 'asset') }),
        });
      }
      return {
        kind: 'listed',
        skills: selected.map((entry) => entry.skill),
        bundles,
        missing,
        atHead: allAtFingerprint && allAtHead,
        revision:
          names === undefined && folderPath === undefined && allAtFingerprint && allAtHead
            ? await revisionOf(folders, documents, stats)
            : undefined,
      };
    },
    async revision() {
      const { documents, folders } = open();
      return revisionOf(folders, documents, (await headVersions(folders, documents)) ?? unstated);
    },
    async readServedSkill(folderPath, signal) {
      signal?.throwIfAborted();
      const { readerAt, documents, folders } = open();
      const folder = folders.find((candidate) => candidate.path === folderPath);
      if (!folder) return undefined;
      const stated = await headVersions([folder], documents);
      const fs = readerAt(stated);
      const stats = stated ?? unstated;
      const { read, texts: fresh } = await readUnlessUnchanged(
        fs,
        folder,
        documents,
        stats,
        signal,
      );
      const files: { path: DocumentPath; text: string }[] = [];
      for (const path of folder.files) {
        signal?.throwIfAborted();
        files.push({
          path,
          text: fresh?.get(path) ?? (await textOf(fs, path, documents, stats)).text,
        });
      }
      return {
        skill: read.skill,
        files,
        ...(folder.assets.length === 0
          ? {}
          : {
              assets: read.skill.files.filter((file) => file.kind === 'asset'),
            }),
      };
    },
    async readServedSkillFile(requested) {
      const path = linkedPath(store.registry, requested);
      const { readerAt, documents, folders } = open();
      const folder = folders.find((candidate) => path.startsWith(`${candidate.path}/`));
      const companion = folder?.assets.find((asset) => asset.path === path);
      if (!folder || (!folder.files.some((file) => file === path) && !companion)) return undefined;
      const { read, fs, stats } = await readCanonical(
        readerAt,
        documents,
        folders,
        onlyNamed(folder.name),
      );
      const canonical = read.find((entry) => entry.skill.path === folder.path);
      if (!canonical) return undefined;
      if (!companion)
        return {
          path,
          text: (await textOf(fs, path, documents, stats)).text,
          skill: canonical.skill,
        };
      const bytes = await readCompanionBytes(companion);
      const text = bytes === undefined ? undefined : decodeWholeFileUtf8(bytes);
      return text === undefined ? undefined : { path, text, skill: canonical.skill };
    },
  };
}

import { cloudAssetContentType } from '@inkeep/openknowledge-core/asset-type';
import * as Y from 'yjs';
import { createDocExtensions, splitDocFilename } from '../doc-extensions.ts';
import {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from '../managed-rename-rewrite.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type {
  CappedStoredHeads,
  CatalogSnapshotEntry,
  FolderAssetNode,
  FolderNode,
  HistoryReadRefusal,
  MirroredHeadResult,
  StoredHeadEntry,
  StoredHeadResult,
  StoredHeadStat,
  StoredHeadsMentionOptions,
  StoredHeadVersion,
  StoredStateReplay,
} from '../storage/providers.ts';
import { QuarantinedDocumentError } from '../storage/providers.ts';
import { storedTextReader } from '../storage/stored-text-reader.ts';
import { stagedUpdate } from './commit-staged.ts';
import type { StagedDocument, StoredFileDeps } from './crdt-fs.ts';
import { RefusalLog } from './refusals.ts';

const docExtensions = createDocExtensions();

interface StoredFile {
  readonly content: string;
  readonly modifiedAt?: number;
  readonly mirrored?: boolean;
}

const EPOCH = 'e1';

interface LedgerFile {
  readonly entry: CatalogSnapshotEntry;
  readonly updates: Uint8Array[];
  readonly modifiedAt: number;
  mirrorSeq: number | undefined;
}

function textAt(file: LedgerFile, seq: number): string {
  const doc = new Y.Doc();
  for (const update of file.updates.slice(0, seq)) Y.applyUpdate(doc, update);
  const text = doc.getText('source').toString();
  doc.destroy();
  return text;
}

export interface StoredAsset {
  readonly byteLength: number;
  readonly contentModifiedAt?: number;
  readonly contentType?: string;
  readonly state?: 'uploading' | 'unfinished';
  readonly content?: string;
  readonly bytes?: Uint8Array;
  readonly sha256?: string;
  readonly ext?: string;
}

export interface StoreOptions {
  readonly maxDocBytes?: number;
  readonly failingReads?: readonly string[];
  readonly assets?: Readonly<Record<string, StoredAsset>>;
  readonly failingAssetReads?: readonly string[];
  readonly failingAssetBodyReads?: readonly string[];
  readonly refusedEarlierReads?: Readonly<Record<string, HistoryReadRefusal>>;
  readonly quarantinedHeads?: readonly string[];
  readonly noMentionScan?: boolean;
  readonly links?: Readonly<Record<string, string>>;
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function assetNode(path: string, asset: StoredAsset): FolderAssetNode {
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  const ext = asset.ext ?? (dot < 0 ? '' : leaf.slice(dot + 1).toLowerCase());
  const modifiedAt = asset.contentModifiedAt ?? 0;
  return {
    path,
    ext,
    byteLength: asset.byteLength,
    updatedAt: modifiedAt,
    contentModifiedAt: modifiedAt,
    ...(asset.state === undefined
      ? {
          assetId: `asset-${path}`,
          contentType: asset.contentType ?? cloudAssetContentType(ext),
          storedLeaf: `assets/${path}`,
          ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        }
      : { state: asset.state }),
  };
}

function folderNodes(
  folders: readonly string[],
  assets: Readonly<Record<string, StoredAsset>>,
): FolderNode[] {
  const byFolder = new Map<string, FolderAssetNode[]>(folders.map((path) => [path, []]));
  for (const [path, asset] of Object.entries(assets)) {
    const parent = parentOf(path);
    byFolder.set(parent, [...(byFolder.get(parent) ?? []), assetNode(path, asset)]);
  }
  return [...byFolder].map(([path, held]) => ({
    path,
    childFolders: [],
    docs: [],
    ...(held.length === 0 ? {} : { assets: held }),
  }));
}

function asciiFold(text: string): string {
  return text.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function storageOutage(): Error {
  return Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' });
}

export function memoryStore(
  files: Record<string, string | StoredFile>,
  folders: readonly string[] = [],
  options: StoreOptions = {},
) {
  const failing = new Set(options.failingReads);
  const byName = new Map<string, LedgerFile>();
  for (const [filename, value] of Object.entries(files)) {
    const file = typeof value === 'string' ? { content: value } : value;
    const { name, suffix } = splitDocFilename(filename);
    const doc = new Y.Doc();
    doc.getText('source').insert(0, file.content);
    byName.set(name, {
      entry: { id: parseDocId(filename), name, suffix, canonicalPath: filename },
      updates: [Y.encodeStateAsUpdate(doc)],
      modifiedAt: file.modifiedAt ?? 0,
      mirrorSeq: file.mirrored === false ? undefined : 1,
    });
    doc.destroy();
  }
  const counts = { mirrorReads: 0, headReads: 0, replays: 0 };
  const calls = {
    statStoredHeads: 0,
    catalogSnapshot: 0,
    folderGraph: 0,
    assetReads: 0,
    mentionReads: 0,
    mentionScans: 0,
  };
  const graph = folderNodes(folders, options.assets ?? {});
  const failingAssets = new Set(options.failingAssetReads);
  const failingBodies = new Set(options.failingAssetBodyReads);
  const assetBytes = new Map(
    Object.entries(options.assets ?? {}).map(([path, asset]) => [
      `assets/${path}`,
      {
        path,
        bytes:
          asset.bytes ??
          (asset.content === undefined
            ? new Uint8Array(asset.byteLength)
            : new TextEncoder().encode(asset.content)),
      },
    ]),
  );
  const assetHeadReads: string[] = [];
  const writtenBy = new Map<string, Set<string>>();
  const readable = (name: string): LedgerFile | undefined => {
    if (failing.has(name)) throw storageOutage();
    return byName.get(name);
  };
  const fileNamed = (name: string): LedgerFile => {
    const file = byName.get(name);
    if (!file) throw new Error(`no stored document ${name}`);
    return file;
  };
  const replayStoredState = async (
    name: string,
    into: Y.Doc,
    at?: StoredHeadVersion,
  ): Promise<StoredStateReplay> => {
    counts.replays++;
    const file = readable(name);
    if (!file) return { ok: false, reason: 'not-found' };
    const seq = at?.epoch === EPOCH ? at.seq : file.updates.length;
    const refused = options.refusedEarlierReads?.[name];
    if (refused && seq < file.updates.length) return refused;
    for (const update of file.updates.slice(0, seq)) Y.applyUpdate(into, update);
    return { ok: true, version: { epoch: EPOCH, seq } };
  };
  const stagedUpdateOf = async (document: StagedDocument | undefined): Promise<Uint8Array> => {
    if (!document) return new Uint8Array();
    const built = await stagedUpdate(
      docExtensions,
      replayStoredState,
      document,
      options.maxDocBytes ?? 16 * 1024 * 1024,
    );
    if ('refusal' in built) throw new Error(`staged update refused: ${built.refusal.code}`);
    return built.update;
  };
  return {
    counts,
    calls,
    assetHeadReads,
    replayStoredState,
    stagedUpdateOf,
    recordWrite: (session: string, name: string): void => {
      writtenBy.set(session, new Set([...(writtenBy.get(session) ?? []), name]));
    },
    headText: (name: string): string => {
      const file = fileNamed(name);
      return textAt(file, file.updates.length);
    },
    editAfterMirror: (name: string, edit: (text: Y.Text) => void): void => {
      const file = fileNamed(name);
      const doc = new Y.Doc();
      for (const update of file.updates) Y.applyUpdate(doc, update);
      const before = Y.encodeStateVector(doc);
      edit(doc.getText('source'));
      file.updates.push(Y.encodeStateAsUpdate(doc, before));
      doc.destroy();
    },
    commit: (name: string, update: Uint8Array): void => {
      fileNamed(name).updates.push(update);
    },
    log: (name: string): readonly Uint8Array[] => [...fileNamed(name).updates],
    catchUpMirror: (name: string): void => {
      const file = fileNamed(name);
      file.mirrorSeq = file.updates.length;
    },
    applyToHead: (name: string, update: Uint8Array): string => {
      const file = fileNamed(name);
      const doc = new Y.Doc();
      for (const stored of file.updates) Y.applyUpdate(doc, stored);
      Y.applyUpdate(doc, update);
      const text = doc.getText('source').toString();
      doc.destroy();
      return text;
    },
    registry: {
      catalogSnapshot: () => {
        calls.catalogSnapshot++;
        return [...byName.values()].map((file) => file.entry);
      },
      folderGraph: () => {
        calls.folderGraph++;
        return graph;
      },
      listSymlinks: () =>
        Object.entries(options.links ?? {}).map(([path, target]) => ({
          path,
          target,
          targetKind: 'unknown' as const,
        })),
    },
    corpus: {
      readMirroredHead: async (name: string): Promise<MirroredHeadResult> => {
        counts.mirrorReads++;
        const file = readable(name);
        if (file?.mirrorSeq === undefined) return { ok: false, reason: 'not-mirrored' };
        return {
          ok: true,
          content: textAt(file, file.mirrorSeq),
          version: { epoch: EPOCH, seq: file.mirrorSeq },
        };
      },
      readStoredHeadsMentioning: async (
        needles: readonly string[],
        options?: StoredHeadsMentionOptions,
      ): Promise<CappedStoredHeads> => {
        calls.mentionReads++;
        const heads = [...byName.values()].flatMap((file): StoredHeadEntry[] => {
          if (file.mirrorSeq === undefined) return [];
          const content = textAt(file, file.mirrorSeq);
          if (!needles.some((needle) => content.includes(needle))) return [];
          return [
            { name: file.entry.name, content, changeKey: `${file.entry.name}:${file.mirrorSeq}` },
          ];
        });
        if (options !== undefined && heads.length > options.limit) return { truncated: true };
        return { truncated: false, heads };
      },
      ...(options.noMentionScan
        ? {}
        : {
            mirroredHeadsMentioning: async (needles: readonly string[]) => {
              calls.mentionScans++;
              const folded = needles.map(asciiFold);
              return new Map(
                [...byName.values()].flatMap((file) => {
                  if (file.mirrorSeq === undefined) return [];
                  if (file.updates.length > file.mirrorSeq) return [[file.entry.name, true]];
                  const content = asciiFold(textAt(file, file.mirrorSeq));
                  return [[file.entry.name, folded.some((needle) => content.includes(needle))]];
                }),
              );
            },
          }),
      statStoredHeads: async (names: readonly string[]) => {
        calls.statStoredHeads++;
        const stats = new Map<string, StoredHeadStat>();
        for (const name of names) {
          const file = readable(name);
          if (file) {
            stats.set(name, {
              size:
                file.mirrorSeq === undefined
                  ? 0
                  : new TextEncoder().encode(textAt(file, file.mirrorSeq)).byteLength,
              modifiedAt: file.modifiedAt,
              version: { epoch: EPOCH, seq: file.updates.length },
            });
          }
        }
        return stats;
      },
    },
    ledger: {
      readStoredHead: async (name: string): Promise<StoredHeadResult> => {
        counts.headReads++;
        if (options.quarantinedHeads?.includes(name)) throw new QuarantinedDocumentError();
        const file = readable(name);
        if (!file) return { ok: false, reason: 'not-found' };
        const seq = file.updates.length;
        return { ok: true, content: textAt(file, seq), version: { epoch: EPOCH, seq } };
      },
      recentlyWrittenDocs: async (session: string): Promise<readonly string[]> => [
        ...(writtenBy.get(session) ?? []),
      ],
      readStoredTextAt: storedTextReader(replayStoredState),
    },
    assets: {
      read: async (storedLeaf: string): Promise<Uint8Array> => {
        calls.assetReads++;
        const stored = assetBytes.get(storedLeaf);
        if (!stored) throw new Error(`no stored asset ${storedLeaf}`);
        if (failingAssets.has(stored.path) || failingBodies.has(stored.path)) throw storageOutage();
        return stored.bytes;
      },
      readHead: async (storedLeaf: string, byteLength: number): Promise<Uint8Array> => {
        const stored = assetBytes.get(storedLeaf);
        if (!stored) throw new Error(`no stored asset ${storedLeaf}`);
        assetHeadReads.push(stored.path);
        if (failingAssets.has(stored.path)) throw storageOutage();
        return stored.bytes.subarray(0, byteLength);
      },
    },
    refusals: new RefusalLog(),
    maxDocBytes: options.maxDocBytes ?? 16 * 1024 * 1024,
    createAssetMoveRewriteContext,
    rewriteAssetLinks: rewriteAssetLinksForMoves,
  };
}

export function storedFilesOf(store: ReturnType<typeof memoryStore>): StoredFileDeps {
  return { settledHead: (name) => store.ledger.readStoredHead(name) };
}

import { posix } from 'node:path';
import { pathFold } from './asset-model.ts';
import { contentHash } from './content-hash.ts';
import type { FileId } from './file-id.ts';
import type { FolderEvent } from './folder-watcher.ts';
import { birthsAgree } from './fs-identity.ts';
import { serverDocName } from './rename-sync.ts';

export interface PathIdentity {
  readonly docId: string;
  readonly relPath: string;
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly contentHash: string | null;
}

export interface FileIdentityHint {
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
}

export interface IdentityLookup {
  byPath(relPath: string): PathIdentity | null;
  byInode(inode: FileId): readonly PathIdentity[];
  byContentHash(contentHash: string): readonly PathIdentity[];
}

export type DetectedOp =
  | {
      readonly kind: 'rename';
      readonly docId: string;
      readonly fromPath: string;
      readonly toPath: string;
      readonly toInode: FileId | null;
      readonly contentHash: string;
      readonly content: string;
      readonly pairedBy: 'inode' | 'content-hash';
      readonly origin: 'batch' | 'vacated' | 'moved-destination';
    }
  | {
      readonly kind: 'create';
      readonly toPath: string;
      readonly toInode: FileId | null;
      readonly contentHash: string;
      readonly content: string;
    }
  | {
      readonly kind: 'delete';
      readonly docId: string;
      readonly fromPath: string;
      readonly contentHash: string | null;
    }
  | {
      readonly kind: 'edit';
      readonly docId: string;
      readonly relPath: string;
      readonly contentHash: string;
      readonly content: string;
    };

export interface DetectConfig {
  readonly batch: readonly FolderEvent[];
  readonly lookup: IdentityLookup;
  readonly identityOf: (absPath: string) => FileIdentityHint;
  readonly vacated: (source: PathIdentity) => Promise<boolean>;
}

interface EnrichedAdd {
  readonly relPath: string;
  readonly absPath: string;
  readonly content: string;
  readonly hash: string;
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly kind: 'add' | 'change';
}

interface EnrichedUnlink {
  readonly relPath: string;
  readonly prior: PathIdentity | null;
}

export async function detectRenames(config: DetectConfig): Promise<DetectedOp[]> {
  const adds: EnrichedAdd[] = [];
  const unlinks: EnrichedUnlink[] = [];
  for (const event of config.batch) {
    if (event.kind === 'add' || event.kind === 'change') {
      const identity = config.identityOf(event.absPath);
      adds.push({
        relPath: event.relPath,
        absPath: event.absPath,
        content: event.content,
        hash: contentHash(event.content),
        inode: identity.inode,
        fileBirth: identity.fileBirth,
        kind: event.kind,
      });
    } else if (event.kind === 'unlink') {
      unlinks.push({ relPath: event.relPath, prior: config.lookup.byPath(event.relPath) });
    }
  }

  const ops: DetectedOp[] = [];
  const pairedAdd = new Set<EnrichedAdd>();
  const pairedUnlink = new Set<EnrichedUnlink>();

  const addedFolds = new Set(adds.map((add) => pathFold(add.relPath)));
  const addedSpellings = new Set(adds.map((add) => documentSpelling(add.relPath)));
  for (const unlink of unlinks) {
    if (
      addedFolds.has(pathFold(unlink.relPath)) ||
      addedSpellings.has(documentSpelling(unlink.relPath))
    ) {
      pairedUnlink.add(unlink);
    }
  }

  for (const unlink of unlinks) {
    if (pairedUnlink.has(unlink)) continue;
    const prior = unlink.prior;
    if (prior?.inode == null) continue;
    const match = adds.find(
      (add) =>
        !pairedAdd.has(add) &&
        add.inode === prior.inode &&
        birthsAgree(prior.fileBirth, add.fileBirth),
    );
    if (match === undefined) continue;
    pairedAdd.add(match);
    pairedUnlink.add(unlink);
    ops.push(renameOp(prior, match, 'inode', 'batch'));
  }

  for (const unlink of unlinks) {
    if (pairedUnlink.has(unlink)) continue;
    const prior = unlink.prior;
    if (prior?.contentHash == null) continue;
    const match = adds.find((add) => !pairedAdd.has(add) && add.hash === prior.contentHash);
    if (match === undefined) continue;
    pairedAdd.add(match);
    pairedUnlink.add(unlink);
    ops.push(renameOp(prior, match, 'content-hash', 'batch'));
  }

  for (const unlink of unlinks) {
    if (pairedUnlink.has(unlink)) continue;
    if (unlink.prior === null) continue;
    ops.push({
      kind: 'delete',
      docId: unlink.prior.docId,
      fromPath: unlink.prior.relPath,
      contentHash: unlink.prior.contentHash,
    });
  }

  const claimed = new Set(ops.flatMap((op) => (op.kind === 'create' ? [] : [op.docId])));
  for (const add of adds) {
    if (pairedAdd.has(add)) continue;
    const existing = config.lookup.byPath(add.relPath);
    if (existing !== null) {
      if (existing.contentHash === add.hash) continue;
      ops.push({
        kind: 'edit',
        docId: existing.docId,
        relPath: existing.relPath,
        contentHash: add.hash,
        content: add.content,
      });
      continue;
    }
    const moved = await vacatedSource(add, claimed, config.lookup, config.vacated);
    if (moved !== null) {
      claimed.add(moved.source.docId);
      ops.push(renameOp(moved.source, add, moved.pairedBy, 'vacated'));
      continue;
    }
    ops.push({
      kind: 'create',
      toPath: add.relPath,
      toInode: add.inode,
      contentHash: add.hash,
      content: add.content,
    });
  }

  return ops;
}

async function vacatedSource(
  add: EnrichedAdd,
  claimed: ReadonlySet<string>,
  lookup: IdentityLookup,
  vacated: (source: PathIdentity) => Promise<boolean>,
): Promise<{ readonly source: PathIdentity; readonly pairedBy: 'inode' | 'content-hash' } | null> {
  const basename = posix.basename(add.relPath);
  const tiers = [
    [
      'inode',
      () =>
        add.inode === null
          ? []
          : lookup
              .byInode(add.inode)
              .filter((source) => birthsAgree(source.fileBirth, add.fileBirth)),
    ],
    ['content-hash', () => lookup.byContentHash(add.hash)],
  ] as const;
  for (const [pairedBy, candidates] of tiers) {
    const eligible = candidates()
      .filter(
        (source) =>
          !claimed.has(source.docId) && !respellsSameDocument(source.relPath, add.relPath),
      )
      .sort(
        (a, b) =>
          Number(posix.basename(a.relPath) !== basename) -
            Number(posix.basename(b.relPath) !== basename) ||
          (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0),
      );
    for (const source of eligible) {
      if (await vacated(source)) return { source, pairedBy };
    }
  }
  return null;
}

function documentSpelling(relPath: string): string {
  const docName = serverDocName(relPath);
  return docName === relPath ? `text:${docName}` : `page:${docName}`;
}

function respellsSameDocument(fromPath: string, toPath: string): boolean {
  return documentSpelling(fromPath) === documentSpelling(toPath);
}

function renameOp(
  prior: PathIdentity,
  add: EnrichedAdd,
  pairedBy: 'inode' | 'content-hash',
  origin: 'batch' | 'vacated',
): DetectedOp {
  return {
    kind: 'rename',
    docId: prior.docId,
    fromPath: prior.relPath,
    toPath: add.relPath,
    toInode: add.inode,
    contentHash: add.hash,
    content: add.content,
    pairedBy,
    origin,
  };
}

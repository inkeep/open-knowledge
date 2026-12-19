import { posix } from 'node:path';
import { pathFold } from './asset-model.ts';
import { contentHash } from './content-hash.ts';
import type { FileId } from './file-id.ts';
import type { FolderEvent } from './folder-watcher.ts';
import { birthsAgree } from './fs-identity.ts';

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

type RenamePairing = 'inode' | 'stalled-rename' | 'content-hash';

export type DetectedOp =
  | {
      readonly kind: 'rename';
      readonly docId: string;
      readonly fromPath: string;
      readonly toPath: string;
      readonly toInode: FileId | null;
      readonly contentHash: string;
      readonly content: string;
      readonly pairedBy: RenamePairing;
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
  readonly stalledRenameTo: (relPath: string) => PathIdentity | null;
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

function replacesOccupant(prior: PathIdentity, add: EnrichedAdd, lookup: IdentityLookup): boolean {
  const occupant = lookup.byPath(add.relPath);
  return occupant !== null && occupant.docId !== prior.docId;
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
  for (const unlink of unlinks) {
    if (addedFolds.has(pathFold(unlink.relPath))) pairedUnlink.add(unlink);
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
    const prior = unlink.prior;
    if (pairedUnlink.has(unlink) || prior === null) continue;
    const match = adds.find(
      (add) => !pairedAdd.has(add) && config.stalledRenameTo(add.relPath)?.docId === prior.docId,
    );
    if (match === undefined) continue;
    pairedAdd.add(match);
    pairedUnlink.add(unlink);
    ops.push(renameOp(prior, match, 'stalled-rename', 'batch'));
  }

  for (const unlink of unlinks) {
    if (pairedUnlink.has(unlink)) continue;
    const prior = unlink.prior;
    if (prior?.contentHash == null) continue;
    const candidates = adds.filter((add) => !pairedAdd.has(add) && add.hash === prior.contentHash);
    const match =
      candidates.find((add) => !replacesOccupant(prior, add, config.lookup)) ?? candidates[0];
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
    const replacedBy = (source: PathIdentity) =>
      ops.findIndex(
        (op) => op.kind === 'rename' && pathFold(op.toPath) === pathFold(source.relPath),
      );
    const moved = await vacatedSource(add, claimed, config, (source) => replacedBy(source) !== -1);
    if (moved !== null) {
      claimed.add(moved.source.docId);
      const before = replacedBy(moved.source);
      const op = renameOp(moved.source, add, moved.pairedBy, 'vacated');
      ops.splice(before === -1 ? ops.length : before, 0, op);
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
  { lookup, vacated, stalledRenameTo }: DetectConfig,
  replaced: (source: PathIdentity) => boolean,
): Promise<{ readonly source: PathIdentity; readonly pairedBy: RenamePairing } | null> {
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
    ['stalled-rename', () => [stalledRenameTo(add.relPath)].filter((source) => source !== null)],
    ['content-hash', () => lookup.byContentHash(add.hash)],
  ] as const;
  for (const [pairedBy, candidates] of tiers) {
    const eligible = candidates()
      .filter((source) => !claimed.has(source.docId) && source.relPath !== add.relPath)
      .sort(
        (a, b) =>
          Number(posix.basename(a.relPath) !== basename) -
            Number(posix.basename(b.relPath) !== basename) ||
          (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0),
      );
    for (const source of eligible) {
      if ((pairedBy === 'inode' && replaced(source)) || (await vacated(source)))
        return { source, pairedBy };
    }
  }
  return null;
}

function renameOp(
  prior: PathIdentity,
  add: EnrichedAdd,
  pairedBy: RenamePairing,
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

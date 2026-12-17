import { currentCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { type FileId, parseFileId } from '../file-id.ts';
import type { UploadNowHandoff } from '../index.ts';
import type { AssetHandoffQueue, AssetRoot, AssetRootKind } from './folder-bindings.ts';

export const ASSET_HANDOFFS_KEPT_PER_BRAIN = 500;

const STORED_PAGE_PATH = 'pageDocName';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface AssetHandoffRecord {
  readonly root: AssetRootKind;
  readonly folder: string;
  readonly relPath: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: FileId;
  readonly [STORED_PAGE_PATH]: string | null;
  readonly pageId?: string;
  readonly heldMs: number;
}

export type AssetHandoffRecords = Readonly<Record<string, readonly AssetHandoffRecord[]>>;

interface AssetHandoffQueueDeps {
  readonly load: () => AssetHandoffRecords;
  readonly save: (handoffs: AssetHandoffRecords) => void;
  readonly logger: { warn(obj: Record<string, unknown>, msg: string): void };
  readonly now?: () => number;
}

function isAssetRootKind(value: unknown): value is AssetRootKind {
  return value === 'folder' || value === 'staging';
}

function isStatField(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function handoffFileId(value: unknown): FileId | null {
  if (typeof value !== 'number') return parseFileId(value);
  return Number.isSafeInteger(value) && value >= 0 ? `${BigInt(value)}` : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseAssetHandoff(raw: unknown): AssetHandoffRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const {
    root,
    folder,
    relPath,
    sha256,
    size,
    mtimeMs,
    inode,
    [STORED_PAGE_PATH]: pagePath,
    pageId,
    heldMs,
  } = raw as Record<string, unknown>;
  if (!isAssetRootKind(root) || !isNonEmptyString(folder) || !isNonEmptyString(relPath)) {
    return null;
  }
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null;
  if (!isStatField(size) || !isStatField(mtimeMs)) return null;
  const ino = handoffFileId(inode);
  if (ino === null || !isStatField(heldMs)) return null;
  if (pagePath !== null && !isNonEmptyString(pagePath)) return null;
  if (pageId !== undefined && !isNonEmptyString(pageId)) return null;
  return {
    root,
    folder,
    relPath,
    sha256,
    size,
    mtimeMs,
    inode: ino,
    [STORED_PAGE_PATH]: pagePath,
    ...(pageId === undefined ? {} : { pageId }),
    heldMs,
  };
}

export function parseAssetHandoffs(raw: unknown): AssetHandoffRecords {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, AssetHandoffRecord[]> = {};
  for (const [brainUrl, rawHandoffs] of Object.entries(raw)) {
    if (brainUrl.length === 0 || !Array.isArray(rawHandoffs)) continue;
    const handoffs = rawHandoffs.flatMap((rawHandoff: unknown) => {
      const handoff = parseAssetHandoff(rawHandoff);
      return handoff === null ? [] : [handoff];
    });
    if (handoffs.length === 0) continue;
    const key = currentCloudBrainUrl(brainUrl);
    out[key] = [...(out[key] ?? []), ...handoffs];
  }
  return out;
}

export function createAssetHandoffQueue(deps: AssetHandoffQueueDeps): AssetHandoffQueue {
  const now = deps.now ?? Date.now;
  const logger = deps.logger;

  function heldFor(brainUrl: string): readonly AssetHandoffRecord[] {
    const all = deps.load();
    return Object.hasOwn(all, brainUrl) ? all[brainUrl] : [];
  }

  function store(brainUrl: string, held: readonly AssetHandoffRecord[]): void {
    const rest = Object.fromEntries(
      Object.entries(deps.load()).filter(([candidate]) => candidate !== brainUrl),
    );
    deps.save(held.length === 0 ? rest : { ...rest, [brainUrl]: held });
  }

  function keep(brainUrl: string, drop: (record: AssetHandoffRecord) => boolean): void {
    const held = heldFor(brainUrl);
    const kept = held.filter((record) => !drop(record));
    if (kept.length !== held.length) store(brainUrl, kept);
  }

  return {
    hold(brainUrl, root, handoff) {
      const record = toRecord(root, handoff, now());
      const held = heldFor(brainUrl);
      const slot = held.findIndex((candidate) => sameHandoffSlot(candidate, record));
      const next =
        slot < 0
          ? [...held, record]
          : held.map((candidate, at) => (at === slot ? record : candidate));
      const evicted = oldestPastCap(next);
      if (evicted.size > 0) {
        logger.warn(
          { projectUrl: brainUrl, evicted: evicted.size },
          'upload hand-offs past the per-project cap were dropped before the daemon took them',
        );
      }
      store(
        brainUrl,
        next.filter((candidate) => !evicted.has(candidate)),
      );
    },

    pending(brainUrl, root) {
      return heldFor(brainUrl)
        .filter((record) => inRoot(record, root))
        .map(toHandoff);
    },

    delivered(brainUrl, root, handoff) {
      keep(brainUrl, (record) => inRoot(record, root) && sameHandoff(toHandoff(record), handoff));
    },

    dropFile(brainUrl, root, relPath) {
      keep(brainUrl, (record) => inRoot(record, root) && record.relPath === relPath);
    },

    dropRoot(brainUrl, root) {
      keep(brainUrl, (record) => inRoot(record, root));
    },
  };
}

function inRoot(record: AssetHandoffRecord, root: AssetRoot): boolean {
  return record.root === root.kind && record.folder === root.folder;
}

export function sameHandoffSlot(a: AssetHandoffRecord, b: AssetHandoffRecord): boolean {
  return (
    a.root === b.root &&
    a.folder === b.folder &&
    a.relPath === b.relPath &&
    a[STORED_PAGE_PATH] === b[STORED_PAGE_PATH]
  );
}

function sameHandoff(a: UploadNowHandoff, b: UploadNowHandoff): boolean {
  return (
    a.relPath === b.relPath &&
    a.sha256 === b.sha256 &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.inode === b.inode &&
    a.pagePath === b.pagePath &&
    a.pageId === b.pageId
  );
}

function toRecord(root: AssetRoot, handoff: UploadNowHandoff, heldMs: number): AssetHandoffRecord {
  return {
    root: root.kind,
    folder: root.folder,
    relPath: handoff.relPath,
    sha256: handoff.sha256,
    size: handoff.size,
    mtimeMs: handoff.mtimeMs,
    inode: handoff.inode,
    [STORED_PAGE_PATH]: handoff.pagePath,
    ...(handoff.pageId === undefined ? {} : { pageId: handoff.pageId }),
    heldMs,
  };
}

function toHandoff(record: AssetHandoffRecord): UploadNowHandoff {
  return {
    relPath: record.relPath,
    sha256: record.sha256,
    size: record.size,
    mtimeMs: record.mtimeMs,
    inode: record.inode,
    pagePath: record[STORED_PAGE_PATH],
    ...(record.pageId === undefined ? {} : { pageId: record.pageId }),
  };
}

function oldestPastCap(held: readonly AssetHandoffRecord[]): ReadonlySet<AssetHandoffRecord> {
  if (held.length <= ASSET_HANDOFFS_KEPT_PER_BRAIN) return new Set();
  return new Set(
    [...held].sort((a, b) => b.heldMs - a.heldMs).slice(ASSET_HANDOFFS_KEPT_PER_BRAIN),
  );
}

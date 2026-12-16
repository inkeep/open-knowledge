import { textSiblingOfPage } from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FOLDER_SYNC_LIMITS, FOLDER_SYNC_PROTOCOL } from '@inkeep/openknowledge-core/public-api';
import { AssetRenameTooManyReferencesError } from '../brain-asset-reference-rewrite.ts';
import type { AdmissionRefusalReason } from '../document-admission.ts';
import type { RenameReferencePreview } from '../services/store-rename-references.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import type { DocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import type {
  FolderSyncAssetObservation,
  FolderSyncDocumentObservation,
  FolderSyncPathObservation,
} from '../storage/folder-sync-store.ts';
import { QuarantinedDocumentError } from '../storage/providers.ts';
import { folderSyncDigest } from './digest.ts';
import { type FolderSyncHost, sourceDigest } from './operations.ts';
import {
  assetVersion,
  documentVersion,
  type FolderSyncParentResource,
  namesSameDocument,
  parentResourceOf,
  pathVersion,
  referenceSetDigest,
  referencesVersion,
} from './versions.ts';

type ItemKind = 'document' | 'asset';

type FolderSyncSnapshotSubject =
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'item'; readonly item: { readonly kind: ItemKind; readonly itemId: string } };

interface FolderSyncSnapshotRename {
  readonly item: { readonly kind: ItemKind; readonly itemId: string };
  readonly toPath: string;
}

interface FolderSyncSnapshotRequest {
  readonly principalId: string;
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly subjects: readonly FolderSyncSnapshotSubject[];
  readonly renames: readonly FolderSyncSnapshotRename[];
  readonly limit?: number;
  readonly cursor?: string;
  readonly remainingMs?: () => number | undefined;
}

type UnavailableReason =
  | 'busy'
  | 'dirty'
  | 'recovery_required'
  | 'unavailable'
  | 'document_too_large';

type IncompleteReason = 'too_large' | 'busy' | 'missing' | 'unsupported';

interface Source {
  readonly source: string;
  readonly digest: string;
  readonly length: number;
}

interface PathFields {
  readonly path: string;
  readonly parent: FolderSyncParentResource;
  readonly pathVersion: string;
}

interface EntryBase {
  readonly index: number;
  readonly subject: FolderSyncSnapshotSubject;
}

type SnapshotEntry =
  | (EntryBase &
      PathFields & {
        readonly kind: 'document';
        readonly item: { readonly kind: 'document'; readonly itemId: string };
        readonly version: string;
        readonly content: Source;
      })
  | (EntryBase &
      PathFields & {
        readonly kind: 'asset';
        readonly item: { readonly kind: 'asset'; readonly itemId: string };
        readonly version: string;
        readonly content: {
          readonly digest:
            | { readonly kind: 'sha256'; readonly value: string }
            | { readonly kind: 'sha256_parts'; readonly value: string; readonly partSize: number };
          readonly length: number;
          readonly contentType: string;
        };
      })
  | (EntryBase & PathFields & { readonly kind: 'folder'; readonly folderId: string })
  | (EntryBase & PathFields & { readonly kind: 'symlink'; readonly target: string })
  | (EntryBase & PathFields & { readonly kind: 'absent' })
  | (EntryBase & { readonly kind: 'missing' })
  | (EntryBase & {
      readonly kind: 'unavailable';
      readonly reason: UnavailableReason;
      readonly item?: { readonly kind: ItemKind; readonly itemId: string };
    });

interface Referrer {
  readonly item: { readonly kind: 'document'; readonly itemId: string };
  readonly path: string;
  readonly version: string;
  readonly current: { readonly digest: string; readonly length: number };
  readonly rewritten: Source;
}

type Dependency =
  | {
      readonly index: number;
      readonly rename: FolderSyncSnapshotRename;
      readonly kind: 'complete';
      readonly references: {
        readonly resource: {
          readonly kind: 'references';
          readonly target: { readonly kind: ItemKind; readonly itemId: string };
        };
        readonly version: string;
      };
      readonly referrers: Referrer[];
    }
  | {
      readonly index: number;
      readonly rename: FolderSyncSnapshotRename;
      readonly kind: 'incomplete';
      readonly reason: IncompleteReason;
    };

interface FolderSyncSnapshot {
  readonly id: string;
  readonly entries: SnapshotEntry[];
  readonly dependencies: Dependency[];
  readonly page: { readonly kind: 'complete' } | { readonly kind: 'more'; readonly cursor: string };
}

type FolderSyncSnapshotResult =
  | { readonly kind: 'snapshot'; readonly snapshot: FolderSyncSnapshot }
  | { readonly kind: 'not-found' }
  | {
      readonly kind: 'conflict';
      readonly reason: 'binding_revoked' | 'stale_incarnation';
      readonly incarnationId?: string;
    }
  | { readonly kind: 'bad-cursor' };

const DOCUMENT_DEADLINE_MS = 2_000;
const PAGE_TIME_MARGIN_MS = 3_000;

type SettledDocument =
  | {
      readonly kind: 'document';
      readonly observed: FolderSyncDocumentObservation;
      readonly path: FolderSyncPathObservation;
      readonly source: string;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable'; readonly reason: UnavailableReason }
  | { readonly kind: 'refused'; readonly docId: string };

const UNAVAILABLE_REASONS = {
  busy: 'busy',
  dirty: 'dirty',
  'recovery-required': 'recovery_required',
  'resident-changed': 'unavailable',
  unavailable: 'busy',
} as const satisfies Record<AdmissionRefusalReason, UnavailableReason>;

function unavailableReason(reason: AdmissionRefusalReason): UnavailableReason {
  return UNAVAILABLE_REASONS[reason];
}

function encodeCursor(snapshotId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ snapshotId, offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string, snapshotId: string, units: number): number | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { snapshotId: id, offset } = parsed as { snapshotId?: unknown; offset?: unknown };
    return id === snapshotId &&
      typeof offset === 'number' &&
      Number.isSafeInteger(offset) &&
      offset > 0 &&
      offset < units
      ? offset
      : undefined;
  } catch {
    return undefined;
  }
}

function withDigest(source: string): Source {
  return { source, ...sourceDigest(source) };
}

export function createFolderSyncSnapshots(host: FolderSyncHost) {
  const { projectId: brainId, store, registry, persistence } = host;

  const observe = <T>(read: (transaction: unknown) => T) => store.observe(read);

  const readStoredHeadUnlessQuarantined = async (path: DocumentPath) => {
    try {
      return await persistence.readStoredHead(path);
    } catch (error) {
      if (error instanceof QuarantinedDocumentError) return 'quarantined' as const;
      throw error;
    }
  };

  const readSettledDocument = async (
    docId: string,
    deadlineMs: number,
  ): Promise<SettledDocument> => {
    const id = docId as DocId;
    const held = await host.conditional<SettledDocument>(
      { docs: [{ id, name: registry.pathForId(id) }], deadlineMs },
      async (owned) => {
        const witness = owned.witness(id);
        if (!witness.ok) return { kind: 'unavailable', reason: unavailableReason(witness.reason) };
        const read = await observe((transaction) => {
          const observed = store.catalog.document(transaction, docId);
          return observed === undefined || observed.deleted
            ? undefined
            : { observed, path: store.catalog.path(transaction, observed.path) };
        });
        if (read === undefined) return { kind: 'missing' };
        const { observed } = read;
        const sameHead = (head: { readonly epoch: string; readonly seq: number } | undefined) =>
          head !== undefined && head.epoch === observed.epoch && head.seq === observed.headSeq;
        const resident = owned.resident(id);
        if (resident) {
          if (!sameHead(witness.witness.head)) return { kind: 'unavailable', reason: 'dirty' };
          return { kind: 'document', ...read, source: resident.getText('source').toString() };
        }
        const stored = await readStoredHeadUnlessQuarantined(storedDocumentPath(observed.path));
        if (stored === 'quarantined') return { kind: 'refused', docId: observed.docId };
        if (!stored.ok) return { kind: 'missing' };
        if (!sameHead(stored.version)) return { kind: 'unavailable', reason: 'unavailable' };
        return { kind: 'document', ...read, source: stored.content };
      },
    );
    return held.ok ? held.value : { kind: 'unavailable', reason: unavailableReason(held.reason) };
  };

  const pathFields = (path: string, observed: FolderSyncPathObservation): PathFields => ({
    path,
    parent: parentResourceOf(path, observed),
    pathVersion: pathVersion(brainId, observed),
  });

  const assetEntry = (
    base: EntryBase,
    asset: FolderSyncAssetObservation,
    path: FolderSyncPathObservation,
  ): SnapshotEntry => ({
    ...base,
    kind: 'asset',
    item: { kind: 'asset', itemId: asset.assetId },
    version: assetVersion(brainId, asset),
    ...pathFields(asset.path, path),
    content: {
      digest:
        asset.digestKind === 'sha256-parts' && asset.partSize !== null
          ? { kind: 'sha256_parts', value: asset.sha256, partSize: asset.partSize }
          : { kind: 'sha256', value: asset.sha256 },
      length: asset.byteLength,
      contentType: asset.contentType,
    },
  });

  const documentEntry = (
    base: EntryBase,
    settled: SettledDocument,
    expectedPath: string | undefined,
  ): SnapshotEntry => {
    if (settled.kind === 'missing') return { ...base, kind: 'missing' };
    if (settled.kind === 'unavailable')
      return { ...base, kind: 'unavailable', reason: settled.reason };
    if (settled.kind === 'refused')
      return {
        ...base,
        kind: 'unavailable',
        reason: 'document_too_large',
        item: { kind: 'document', itemId: settled.docId },
      };
    const { observed } = settled;
    if (expectedPath !== undefined && !namesSameDocument(observed.path, expectedPath))
      return {
        ...base,
        kind: 'unavailable',
        reason: 'unavailable',
        item: { kind: 'document', itemId: observed.docId },
      };
    return {
      ...base,
      kind: 'document',
      item: { kind: 'document', itemId: observed.docId },
      version: documentVersion(brainId, observed),
      ...pathFields(foldCatalogName(observed.path), settled.path),
      content: withDigest(settled.source),
    };
  };

  const readAsset = (assetId: string) =>
    observe((transaction) => {
      const asset = store.catalog.asset(transaction, assetId);
      return asset === undefined || asset.deleted
        ? undefined
        : { asset, path: store.catalog.path(transaction, asset.path) };
    });

  const assetHoldingName = async (base: EntryBase, assetId: string): Promise<SnapshotEntry> => {
    const read = await readAsset(assetId);
    return read === undefined || foldCatalogName(read.asset.path) !== read.asset.path
      ? { ...base, kind: 'unavailable', reason: 'unavailable' }
      : assetEntry(base, read.asset, read.path);
  };

  const assetClashingWith = async (path: string): Promise<string | undefined> => {
    const clash = registry.clashingSibling?.(path);
    if (clash === undefined) return undefined;
    const { occupant } = await observe((transaction) => store.catalog.path(transaction, clash));
    return occupant?.kind === 'asset' ? occupant.itemId : undefined;
  };

  const readSubject = async (
    base: EntryBase,
    subject: FolderSyncSnapshotSubject,
    deadlineMs: number,
  ): Promise<SnapshotEntry> => {
    if (subject.kind === 'item') {
      if (subject.item.kind === 'document')
        return documentEntry(
          base,
          await readSettledDocument(subject.item.itemId, deadlineMs),
          undefined,
        );
      const read = await readAsset(subject.item.itemId);
      return read === undefined
        ? { ...base, kind: 'missing' }
        : assetEntry(base, read.asset, read.path);
    }
    const observed = await observe((transaction) => store.catalog.path(transaction, subject.path));
    if (observed.contested) return { ...base, kind: 'unavailable', reason: 'unavailable' };
    const { occupant } = observed;
    if (occupant === null) {
      const clashing = await assetClashingWith(subject.path);
      return clashing === undefined
        ? { ...base, kind: 'absent', ...pathFields(subject.path, observed) }
        : assetHoldingName(base, clashing);
    }
    if (occupant.kind === 'folder')
      return {
        ...base,
        kind: 'folder',
        folderId: occupant.itemId,
        ...pathFields(subject.path, observed),
      };
    if (occupant.kind === 'symlink')
      return {
        ...base,
        kind: 'symlink',
        target: occupant.target,
        ...pathFields(subject.path, observed),
      };
    if (occupant.kind === 'asset') return assetHoldingName(base, occupant.itemId);
    const settled = await readSettledDocument(occupant.itemId, deadlineMs);
    const sibling = textSiblingOfPage(subject.path);
    if (sibling !== undefined && settled.kind === 'document' && settled.observed.path === sibling)
      return {
        ...base,
        kind: 'absent',
        ...pathFields(subject.path, { ...observed, occupant: null }),
      };
    return documentEntry(base, settled, subject.path);
  };

  const previewRename = async (
    rename: FolderSyncSnapshotRename,
  ): Promise<RenameReferencePreview | IncompleteReason> => {
    const { item } = rename;
    if (item.kind === 'asset') {
      const read = await readAsset(item.itemId);
      if (read === undefined) return 'missing';
      if (host.assetRenameReferences === undefined) return 'unsupported';
      return host.assetRenameReferences({ fromPath: read.asset.path, toPath: rename.toPath });
    }
    const from = registry.pathForId(item.itemId as DocId);
    if (from === undefined) return 'missing';
    if (host.renameReferences === undefined) return 'unsupported';
    return host.renameReferences({ from, to: storedDocumentPath(rename.toPath) });
  };

  const readDependencies = async (
    index: number,
    rename: FolderSyncSnapshotRename,
    deadlineMs: number,
  ): Promise<Dependency> => {
    const incomplete = (reason: IncompleteReason) => ({
      index,
      rename,
      kind: 'incomplete' as const,
      reason,
    });
    const targetId = rename.item.itemId;
    let preview: RenameReferencePreview | IncompleteReason;
    try {
      preview = await previewRename(rename);
    } catch (error) {
      if (error instanceof LinkCandidatesOverCapError && error.retryable) return incomplete('busy');
      if (
        error instanceof LinkCandidatesOverCapError ||
        error instanceof AssetRenameTooManyReferencesError
      )
        return incomplete('too_large');
      throw error;
    }
    if (typeof preview === 'string') return incomplete(preview);
    const ids: string[] = [];
    const referrers: Referrer[] = [];
    for (const name of preview.candidates) {
      const id = registry.idForPath(name);
      if (id === undefined) return incomplete('busy');
      ids.push(id);
      const settled = await readSettledDocument(id, deadlineMs);
      if (settled.kind === 'refused') return incomplete('too_large');
      if (settled.kind !== 'document') return incomplete('busy');
      const rewritten = preview.rewrite(settled.source, storedDocumentPath(settled.observed.path));
      if (rewritten.rewrites === 0) return incomplete('busy');
      referrers.push({
        item: { kind: 'document', itemId: id },
        path: foldCatalogName(settled.observed.path),
        version: documentVersion(brainId, settled.observed),
        current: sourceDigest(settled.source),
        rewritten: withDigest(rewritten.markdown),
      });
    }
    return {
      index,
      rename,
      kind: 'complete',
      references: {
        resource: { kind: 'references', target: { kind: rename.item.kind, itemId: targetId } },
        version: referencesVersion(
          brainId,
          targetId,
          referenceSetDigest(targetId, rename.toPath, ids),
        ),
      },
      referrers,
    };
  };

  return {
    async read(request: FolderSyncSnapshotRequest): Promise<FolderSyncSnapshotResult> {
      const binding = await store.readBinding({
        principalId: request.principalId,
        bindingId: request.bindingId,
      });
      if (binding === undefined) return { kind: 'not-found' };
      if (binding.status !== 'active') return { kind: 'conflict', reason: 'binding_revoked' };
      if (binding.incarnationId !== request.incarnationId)
        return {
          kind: 'conflict',
          reason: 'stale_incarnation',
          incarnationId: binding.incarnationId,
        };
      const snapshotId = folderSyncDigest({
        protocol: FOLDER_SYNC_PROTOCOL,
        snapshot: {
          bindingId: request.bindingId,
          incarnationId: request.incarnationId,
          subjects: request.subjects,
          renames: request.renames,
        },
      });
      const units = request.subjects.length + request.renames.length;
      let offset = 0;
      if (request.cursor !== undefined) {
        const decoded = decodeCursor(request.cursor, snapshotId, units);
        if (decoded === undefined) return { kind: 'bad-cursor' };
        offset = decoded;
      }
      const limit = request.limit ?? units;
      const entries: SnapshotEntry[] = [];
      const dependencies: Dependency[] = [];
      let bytes = 0;
      let next = offset;
      while (next < units && next - offset < limit) {
        const remaining = request.remainingMs?.();
        if (next > offset) {
          if (bytes >= FOLDER_SYNC_LIMITS.snapshotPageBytes) break;
          if (remaining !== undefined && remaining < PAGE_TIME_MARGIN_MS) break;
        }
        const deadlineMs =
          remaining === undefined
            ? DOCUMENT_DEADLINE_MS
            : Math.max(1, Math.min(DOCUMENT_DEADLINE_MS, remaining - PAGE_TIME_MARGIN_MS));
        const subject = request.subjects[next];
        if (subject !== undefined) {
          const entry = await readSubject({ index: next, subject }, subject, deadlineMs);
          if (entry.kind === 'document') bytes += entry.content.length;
          entries.push(entry);
        } else {
          const index = next - request.subjects.length;
          const rename = request.renames[index];
          if (rename === undefined) break;
          const dependency = await readDependencies(index, rename, deadlineMs);
          if (dependency.kind === 'complete')
            for (const referrer of dependency.referrers) bytes += referrer.rewritten.length;
          dependencies.push(dependency);
        }
        next += 1;
      }
      return {
        kind: 'snapshot',
        snapshot: {
          id: snapshotId,
          entries,
          dependencies,
          page:
            next >= units
              ? { kind: 'complete' }
              : { kind: 'more', cursor: encodeCursor(snapshotId, next) },
        },
      };
    },
  };
}

export type FolderSyncSnapshots = ReturnType<typeof createFolderSyncSnapshots>;

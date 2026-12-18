import { CustodyStore, type DocMapping, mergeKeepingBoth } from '@inkeep/openknowledge-daemon';
import {
  type MarkdownParseEmbedResolver,
  seedEmptyFragment,
  stageFileContentInto,
} from '@inkeep/openknowledge-server';
import type { DocId, WriterActor } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContentInto } from '@inkeep/openknowledge-server/text-only-write';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import * as Y from 'yjs';
import { heldOnlyByFileAt } from './destination-holds.ts';
import { isDisplacedVersion } from './displaced-versions.ts';
import { documentPathOfFile, lexicalDocClass } from './document-class.ts';
import { recordedBirth } from './inventory.ts';
import { type KeptVersionSite, type KeptVersions, noticeKeptVersions } from './kept-versions.ts';

export interface LocalFileProposal {
  readonly bindingId: string;
  readonly generation: string;
  readonly bindingEpoch: number;
  readonly docId: DocId;
  readonly relPath: string;
  readonly bytes: Uint8Array;
  readonly fileIdentity?: string;
  readonly fileBirth?: string | null;
  readonly expectedHead: { readonly epoch: string; readonly seq: number };
  readonly keepNewer?: { readonly exempt: () => boolean };
  readonly writer?: WriterActor;
  readonly attributeChange?: AttributeDiskChange;
}

export interface DiskChangeCredit {
  readonly principal: string;
  readonly session: string;
  readonly writer: WriterActor;
}

export type AttributeDiskChange = (relPath: string) => DiskChangeCredit | undefined;

export interface LocalFileBinding {
  readonly bindingId: string;
  readonly generation: string;
  readonly bindingEpoch: number;
  readonly writer?: WriterActor;
  readonly attributeChange?: AttributeDiskChange;
}

export interface LocalFileRead {
  readonly relPath: string;
  readonly bytes: Uint8Array;
  readonly device: string;
  readonly inode: string;
  readonly birthNs: string | null;
}

export function localFileProposal(
  tx: BrainTransaction,
  binding: LocalFileBinding,
  docId: DocId,
  epoch: string,
  file: LocalFileRead,
  keepNewer: NonNullable<LocalFileProposal['keepNewer']>,
): LocalFileProposal {
  return {
    bindingId: binding.bindingId,
    generation: binding.generation,
    bindingEpoch: binding.bindingEpoch,
    docId,
    relPath: file.relPath,
    bytes: file.bytes,
    fileIdentity: `${file.device}:${file.inode}`,
    fileBirth: file.birthNs,
    expectedHead: { epoch, seq: readLogHead(tx, docId, epoch) },
    keepNewer,
    ...(binding.writer === undefined ? {} : { writer: binding.writer }),
    ...(binding.attributeChange === undefined ? {} : { attributeChange: binding.attributeChange }),
  };
}

export type LocalFileDecision =
  | { readonly kind: 'unchanged' | 'stale' }
  | {
      readonly kind: 'conflict';
      readonly reason: 'document-identity-changed' | 'invalid-utf8';
    }
  | {
      readonly kind: 'accepted';
      readonly operationId: number;
      readonly update: Uint8Array;
      readonly seq: number;
      readonly epoch: string;
      readonly kept: KeptVersions;
    };

export type LocalEmbeds = Pick<MarkdownParseEmbedResolver, 'resolveEmbed' | 'resolveSize'>;

export type BaselinePredicate = (relPath: string, baseline: string, source: string) => boolean;

export function embedResolverFor(
  embeds: LocalEmbeds | undefined,
  relPath: string,
): MarkdownParseEmbedResolver | undefined {
  return (
    embeds && {
      resolveEmbed: embeds.resolveEmbed,
      ...(embeds.resolveSize === undefined ? {} : { resolveSize: embeds.resolveSize }),
      sourcePath: relPath,
    }
  );
}

function stageMarkdownInto(
  canonical: Y.Doc,
  lineage: { readonly docId: DocId; readonly epoch: string },
  content: string,
  embedResolver: MarkdownParseEmbedResolver | undefined,
): Uint8Array {
  const seed = seedEmptyFragment(canonical, lineage);
  const staged = stageFileContentInto(canonical, content, undefined, embedResolver);
  return seed === undefined ? staged : Y.mergeUpdates([seed, staged]);
}

function proposalBirth(mapping: DocMapping, proposal: LocalFileProposal): string | null {
  if (proposal.fileIdentity === undefined) return null;
  return recordedBirth(
    { fileIdentity: proposal.fileIdentity, fileBirth: proposal.fileBirth ?? null },
    mapping,
  );
}

function observedMapping(mapping: DocMapping, proposal: LocalFileProposal): DocMapping | undefined {
  if (proposal.fileIdentity === undefined) return undefined;
  const fileBirth = proposalBirth(mapping, proposal);
  if (mapping.fileIdentity === proposal.fileIdentity && (mapping.fileBirth ?? null) === fileBirth)
    return undefined;
  return { ...mapping, fileIdentity: proposal.fileIdentity, fileBirth };
}

export function reconcileLocalFile(
  tx: BrainTransaction,
  proposal: LocalFileProposal,
  embeds: LocalEmbeds | undefined,
  rendersAsBaseline?: BaselinePredicate,
  site: KeptVersionSite = 'watcher',
): LocalFileDecision {
  portablePathKey(proposal.relPath);
  const binding = tx.query<{ brain_id: string }>(
    `SELECT brain_id FROM local_projection_bindings
    WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND state = 'active'`,
    [proposal.bindingId, proposal.generation, proposal.bindingEpoch],
  ).rows[0];
  if (!binding) throw new Error('File intake binding is not active');
  const key = {
    workspaceId: `${proposal.bindingId}:${proposal.generation}:${proposal.bindingEpoch}`,
    docId: proposal.docId,
  };
  const custody = CustodyStore.fromTransaction(tx);
  const capture = (): void =>
    custody.captureFile(key, proposal.relPath, proposal.bytes, 'file-intake');
  const doc = tx.query<{ current_epoch: string; deleted_at: number | null }>(
    'SELECT current_epoch, deleted_at FROM docs WHERE doc_id = ? AND brain_id = ?',
    [proposal.docId, binding.brain_id],
  ).rows[0];
  const base = custody.readBase(key);
  const mapping = custody.readMapping(key);
  if (!doc || doc.deleted_at !== null || !base || mapping?.relPath !== proposal.relPath) {
    capture();
    return { kind: 'conflict', reason: 'document-identity-changed' };
  }
  const head = readLogHead(tx, proposal.docId, doc.current_epoch);
  if (proposal.expectedHead.epoch !== doc.current_epoch || proposal.expectedHead.seq !== head) {
    capture();
    return { kind: 'stale' };
  }
  const holdsBase = (): LocalFileDecision => {
    const observed = observedMapping(mapping, proposal);
    if (observed !== undefined) custody.commitMapping(key, base.seq, observed);
    if (heldOnlyByFileAt(tx, proposal.bindingId, key, proposal.relPath))
      custody.clearConflicts(key);
    return { kind: 'unchanged' };
  };
  if (Buffer.from(base.baseBytes).equals(proposal.bytes)) return holdsBase();
  capture();
  let theirs: string;
  try {
    theirs = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(proposal.bytes);
  } catch {
    return { kind: 'conflict', reason: 'invalid-utf8' };
  }
  const baseText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    base.baseBytes,
  );
  if (baseText === theirs) return holdsBase();
  const canonical = new Y.Doc();
  try {
    replayDocStateInTransaction(tx, canonical, proposal.docId, doc.current_epoch, head);
    const ours = canonical.getText('source').toString();
    const documentPath = documentPathOfFile(proposal.relPath);
    const olderCopy =
      theirs !== ours &&
      proposal.keepNewer !== undefined &&
      isDisplacedVersion(tx, key, proposal.bytes) &&
      !proposal.keepNewer.exempt();
    const result = olderCopy
      ? ({ kind: 'older-copy', newContent: ours } as const)
      : mergeKeepingBoth({
          relPath: proposal.relPath,
          base:
            baseText !== ours && rendersAsBaseline?.(proposal.relPath, baseText, ours) === true
              ? ours
              : baseText,
          ours,
          theirs,
        });
    if (result.kind === 'noop') return { kind: 'unchanged' };
    const seq =
      result.newContent === ours
        ? head
        : appendLogUpdate(tx, {
            docId: proposal.docId,
            epoch: doc.current_epoch,
            bytes:
              lexicalDocClass(proposal.relPath) === 'markdown'
                ? stageMarkdownInto(
                    canonical,
                    { docId: proposal.docId, epoch: doc.current_epoch },
                    result.newContent,
                    embedResolverFor(embeds, proposal.relPath),
                  )
                : stageTextOnlyContentInto(canonical, result.newContent),
            ...(proposal.attributeChange?.(proposal.relPath) ?? {
              principal: 'file-system',
              session: `filesync:${proposal.bindingId}`,
              ...(proposal.writer === undefined ? {} : { writer: proposal.writer }),
            }),
            brainId: binding.brain_id,
            actorTimestamp: Date.now(),
          });
    const update = Y.encodeStateAsUpdate(canonical);
    const obligation = tx.query<{ operation_id: number; settled_at: number | null }>(
      `SELECT operation_id, settled_at FROM local_projection_obligations
      WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND doc_id = ? AND epoch = ? AND seq = ?
      ORDER BY operation_id DESC LIMIT 1`,
      [
        proposal.bindingId,
        proposal.generation,
        proposal.bindingEpoch,
        proposal.docId,
        doc.current_epoch,
        seq,
      ],
    ).rows[0];
    if (!obligation) throw new Error('Accepted file has no canonical publication obligation');
    const operationId =
      olderCopy && obligation.settled_at !== null
        ? LocalProjectionJournal.requeue(tx, obligation.operation_id)
        : obligation.operation_id;
    custody.commit({
      key,
      seq: operationId,
      replicaUpdate: update,
      baseBytes: proposal.bytes,
      mapping: {
        relPath: proposal.relPath,
        fileIdentity: proposal.fileIdentity,
        fileBirth: proposalBirth(mapping, proposal),
      },
    });
    tx.query(
      `UPDATE local_projection_obligations SET superseded_by = ? WHERE binding_id = ? AND generation = ?
      AND binding_epoch = ? AND doc_id = ? AND operation_id < ? AND settled_at IS NULL AND superseded_by IS NULL`,
      [
        operationId,
        proposal.bindingId,
        proposal.generation,
        proposal.bindingEpoch,
        proposal.docId,
        operationId,
      ],
    );
    custody.clearConflicts(key);
    const kept = noticeKeptVersions(
      tx,
      { projectId: binding.brain_id, docId: proposal.docId, documentPath, file: proposal.relPath },
      result,
      site,
    );
    return {
      kind: 'accepted',
      operationId,
      update,
      seq,
      epoch: doc.current_epoch,
      kept,
    };
  } finally {
    canonical.destroy();
  }
}

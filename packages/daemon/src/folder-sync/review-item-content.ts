import { createHash } from 'node:crypto';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudAssetContentType,
} from '@inkeep/openknowledge-core/asset-type';
import type { ReviewItemContent, ReviewItemSide } from '../binding-settling.ts';
import { openContainedFile, readContainedChunks } from '../doc-target.ts';
import type {
  CloudGuard,
  LocalEffect,
  ReviewOperation,
  ReviewPageEntry,
  ReviewSnapshot,
  StagedConflictChoice,
} from '../review-snapshot.ts';
import type { FolderSyncSnapshotEntry, FolderSyncSnapshotSubject } from './api.ts';
import type { ConflictContentSource } from './held-conflicts.ts';
import { hexDigest, parseServerItemKey } from './review-cloud.ts';
import type { FolderSyncSession } from './session.ts';

const REVIEW_ITEM_TEXT_LIMIT = 1024 * 1024;

const decoder = new TextDecoder('utf-8', { fatal: true });

export interface ReviewItemReaderDeps {
  readonly session: FolderSyncSession;
  readonly boundFolder: string;
  readonly assertAdmitted: (relPath: string) => void;
  readonly sources: (snapshot: ReviewSnapshot) => ReadonlyMap<string, ConflictContentSource>;
  readonly manualFor: (conflictId: string) => string | null;
}

function textSide(text: string): ReviewItemSide {
  const byteLength = Buffer.byteLength(text, 'utf8');
  return byteLength > REVIEW_ITEM_TEXT_LIMIT
    ? { kind: 'too-large', byteLength }
    : { kind: 'document', text };
}

function entrySide(entry: FolderSyncSnapshotEntry | undefined): ReviewItemSide {
  if (entry === undefined) return { kind: 'unavailable', reason: 'unobserved' };
  switch (entry.kind) {
    case 'document':
      return textSide(entry.content.source);
    case 'asset':
      return {
        kind: 'asset',
        digest: entry.content.digest.value,
        byteLength: entry.content.length,
        contentType: entry.content.contentType,
      };
    case 'absent':
    case 'missing':
      return { kind: 'absent' };
    case 'folder':
      return { kind: 'unavailable', reason: 'folder' };
    case 'symlink':
      return { kind: 'unavailable', reason: 'symlink' };
    case 'unavailable':
      return { kind: 'unavailable', reason: entry.reason };
  }
}

export class ReviewItemReader {
  readonly #deps: ReviewItemReaderDeps;

  constructor(deps: ReviewItemReaderDeps) {
    this.#deps = deps;
  }

  async read(entry: ReviewPageEntry, snapshot: ReviewSnapshot): Promise<ReviewItemContent> {
    switch (entry.kind) {
      case 'operation':
        return this.#operation(entry.value, snapshot);
      case 'staged-choice':
        return this.#choice(entry.value);
      case 'local-effect':
        return this.#effect(entry.value);
    }
  }

  async #operation(op: ReviewOperation, snapshot: ReviewSnapshot): Promise<ReviewItemContent> {
    const cloud = await this.#cloudFor(op.expectedCloud, op.sourcePath ?? op.destinationPath);
    if (op.derived) return { local: await this.#rewritten(op, snapshot), cloud };
    const source = this.#deps.sources(snapshot).get(op.operationId);
    if (source?.kind === 'manual') return { local: textSide(source.text), cloud };
    const path = source?.kind === 'file' ? source.path : (op.local?.path ?? null);
    if (path === null) return { local: { kind: 'absent' }, cloud };
    return { local: await this.#localSide(path, op.lane), cloud };
  }

  async #choice(choice: StagedConflictChoice): Promise<ReviewItemContent> {
    return {
      local: await this.#localSide(choice.path, 'document'),
      cloud: await this.#cloudFor([choice.cloud], choice.path),
    };
  }

  async #effect(effect: LocalEffect): Promise<ReviewItemContent> {
    const local = await this.#localSide(effect.fromPath ?? effect.path, 'document');
    if (effect.cloudSource !== null)
      return { local, cloud: await this.#cloudFor([effect.cloudSource], effect.path) };
    if (effect.conflictId !== null) {
      const manual = this.#deps.manualFor(effect.conflictId);
      if (manual !== null) return { local, cloud: textSide(manual) };
    }
    return { local, cloud: { kind: 'unavailable', reason: 'local-copy' } };
  }

  async #localSide(relPath: string, lane: ReviewOperation['lane']): Promise<ReviewItemSide> {
    const assertAdmitted = () => this.#deps.assertAdmitted(relPath);
    const opened = await openContainedFile(
      this.#deps.boundFolder,
      relPath,
      undefined,
      assertAdmitted,
    );
    if (opened.kind === 'absent') return { kind: 'absent' };
    if (opened.kind === 'refused') return { kind: 'unavailable', reason: opened.refusal };
    if (opened.kind === 'undetermined') throw opened.cause;
    const { handle } = opened;
    try {
      const stats = await handle.stat();
      if (lane === 'document' && stats.size > REVIEW_ITEM_TEXT_LIMIT)
        return { kind: 'too-large', byteLength: stats.size };
      const hash = createHash('sha256');
      const chunks: Uint8Array[] = [];
      const head = new Uint8Array(ASSET_CLASS_PROBE_BYTES);
      let headLength = 0;
      let byteLength = 0;
      for await (const chunk of readContainedChunks(handle, assertAdmitted)) {
        byteLength += chunk.byteLength;
        if (lane === 'document') {
          if (byteLength > REVIEW_ITEM_TEXT_LIMIT) return { kind: 'too-large', byteLength };
          chunks.push(chunk);
        } else {
          hash.update(chunk);
          const prefix = chunk.subarray(0, head.byteLength - headLength);
          head.set(prefix, headLength);
          headLength += prefix.byteLength;
        }
      }
      if (lane === 'document') {
        try {
          return { kind: 'document', text: decoder.decode(Buffer.concat(chunks)) };
        } catch {
          return { kind: 'unavailable', reason: 'not-text' };
        }
      }
      const name = relPath.slice(relPath.lastIndexOf('/') + 1);
      const assetClass = await cloudAssetClassFor(name, head.subarray(0, headLength));
      return {
        kind: 'asset',
        digest: hash.digest('hex'),
        byteLength,
        contentType: cloudAssetContentType(assetClass),
      };
    } finally {
      await handle.close();
    }
  }

  async #cloudFor(guards: readonly CloudGuard[], path: string | null): Promise<ReviewItemSide> {
    const version = guards.find((guard) => guard.kind === 'version');
    const item = version?.kind === 'version' ? parseServerItemKey(version.itemId) : null;
    const subject: FolderSyncSnapshotSubject | null =
      item !== null ? { kind: 'item', item } : path === null ? null : { kind: 'path', path };
    if (subject === null) return { kind: 'unavailable', reason: 'unobserved' };
    try {
      const identity = await this.#deps.session.ready();
      const { entries } = await this.#deps.session.api.snapshot(identity, [subject]);
      return entrySide(entries[0]);
    } catch {
      return { kind: 'unavailable', reason: 'unreachable' };
    }
  }

  async #rewritten(op: ReviewOperation, snapshot: ReviewSnapshot): Promise<ReviewItemSide> {
    const rename = snapshot.operations.find(
      (candidate) => candidate.kind === 'rename' && op.dependsOn.includes(candidate.operationId),
    );
    const item =
      rename?.itemId === undefined || rename.itemId === null
        ? null
        : parseServerItemKey(rename.itemId);
    if (rename === undefined || item === null || rename.destinationPath === null)
      return { kind: 'unavailable', reason: 'unobserved' };
    try {
      const identity = await this.#deps.session.ready();
      const { dependencies } = await this.#deps.session.api.snapshot(
        identity,
        [],
        [{ item, toPath: rename.destinationPath }],
      );
      const [dependency] = dependencies;
      if (dependency?.kind !== 'complete') return { kind: 'unavailable', reason: 'incomplete' };
      const referrer = dependency.referrers.find(
        (candidate) => hexDigest(candidate.rewritten.digest) === op.intendedDigest,
      );
      return referrer === undefined
        ? { kind: 'unavailable', reason: 'changed' }
        : textSide(referrer.rewritten.source);
    } catch {
      return { kind: 'unavailable', reason: 'unreachable' };
    }
  }
}

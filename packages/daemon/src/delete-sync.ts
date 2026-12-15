import { constants } from 'node:fs';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { crossWith, type EffectGate, type SafetyPermit } from './binding-safety/safety-model.ts';
import { contentHash } from './content-hash.ts';
import { type CollisionServerClient, connectionCollisionClient } from './create-collision.ts';
import type { BaseRecord, CustodyStore, DocKey } from './custody-store.ts';
import { type DocReadFs, docReadFlags, nodeDocReadFs } from './doc-target.ts';
import { isErrno } from './errno.ts';
import {
  resolveWriteTargetWithinFolder,
  WRITE_TARGET_REFUSED,
  WriteEscapeError,
} from './folder-escape.ts';
import type { ConditionalDeleteOutcome } from './folder-sync/document-operations.ts';
import type { ItemRef } from './folder-sync/manifest.ts';
import { httpTimeoutSignal } from './http-timeout.ts';
import type { NoticeRecorder } from './notices.ts';
import { PublicationFileError } from './publication.ts';
import { serverDocName } from './rename-sync.ts';
import { traceHeaders } from './telemetry.ts';
import { type DaemonTransport, withRequestAdmission } from './transport.ts';
import type { Trash } from './trash.ts';

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

const LOCAL_DELETE_ACTOR = 'file-system';

const REMOTE_DELETE_ACTOR = 'openknowledge-service';

const DELETE_LOST_TO_EDIT = 'delete-lost-to-edit';

export type DeleteVsEdit = { readonly kind: 'propagate' } | { readonly kind: 'keep' };

export function resolveDeleteVsEdit(base: string, otherSideCurrent: string): DeleteVsEdit {
  return base === otherSideCurrent ? { kind: 'propagate' } : { kind: 'keep' };
}

export interface DeleteServerClient {
  fetchServerSource(docName: string, path: string): Promise<string | null>;
  deletePath(relPath: string, assertAdmitted?: () => void): Promise<void>;
  conditionalDelete?(
    relPath: string,
    accept: (cloudText: string) => boolean,
    permit: SafetyPermit | undefined,
    target?: ItemRef,
    onRefused?: (item: ItemRef) => void,
  ): Promise<ConditionalDeleteOutcome>;
}

export function serverDeleteClient(
  serverUrl: string,
  reader: CollisionServerClient | undefined = undefined,
  transport?: DaemonTransport,
): DeleteServerClient {
  const sourceReader = reader ?? connectionCollisionClient(serverUrl, undefined, transport);
  const base = serverUrl.endsWith('/') ? serverUrl.slice(0, -1) : serverUrl;
  return {
    async fetchServerSource(docName, path) {
      const doc = await sourceReader.fetchServerDoc(docName, path);
      return doc?.content ?? null;
    },
    async deletePath(relPath, assertAdmitted) {
      const send = transport?.fetch ?? fetch;
      const admittedSend =
        assertAdmitted === undefined ? send : withRequestAdmission(send, assertAdmitted);
      const res = await admittedSend(`${base}/api/delete-path`, {
        method: 'POST',
        headers: traceHeaders({
          'content-type': 'application/json',
          [CONNECTION_TYPE_HEADER]: 'folder_sync',
        }),
        body: JSON.stringify({ kind: 'file', path: relPath }),
        signal: httpTimeoutSignal(),
      });
      if (res.ok || res.status === 404) {
        await res.body?.cancel();
        return;
      }
      const detail = await res.text().catch(() => '');
      throw new Error(`delete-path ${relPath} failed: ${res.status} ${detail}`.trim());
    },
  };
}

export interface LocalDeleteInput {
  readonly docId: string;
  readonly relPath: string;
}

export interface RemoteDeleteIntent {
  readonly key: DocKey;
  readonly relPath: string;
  readonly seq: number;
  readonly keepLocalAsFile?: boolean;
}

export type LocalDeleteOutcome =
  | { readonly kind: 'propagated' }
  | { readonly kind: 'kept'; readonly reason: string }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'stale'; readonly cloudText: string };

export interface ForcedDeleteFence {
  readonly theirs: string;
}

export type RemoteDeleteOutcome =
  | { readonly kind: 'propagated'; readonly trashedPath: string | null }
  | { readonly kind: 'unbound' }
  | { readonly kind: 'kept'; readonly reason: string }
  | { readonly kind: 'skipped'; readonly reason: string };

export interface DeleteSyncConfig {
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly custody: CustodyStore;
  readonly server: DeleteServerClient;
  readonly trash: Trash;
  readonly notices: NoticeRecorder;
  readonly safety?: EffectGate;
  readonly docReadFs?: DocReadFs;
  readonly assertAdmitted?: (relPath: string) => void;
}

export class DeleteSync {
  readonly #workspaceId: string;
  readonly #boundFolder: string;
  readonly #custody: CustodyStore;
  readonly #server: DeleteServerClient;
  readonly #trash: Trash;
  readonly #refusalsNoticed = new Map<string, string>();
  readonly #refusedDeleteTargets = new Map<
    string,
    { readonly baseSeq: number; readonly item: ItemRef }
  >();
  readonly #notices: NoticeRecorder;
  readonly #safety: EffectGate | undefined;
  readonly #fs: DocReadFs;
  readonly #assertAdmitted: ((relPath: string) => void) | undefined;

  constructor(config: DeleteSyncConfig) {
    this.#fs = config.docReadFs ?? nodeDocReadFs;
    this.#workspaceId = config.workspaceId;
    this.#boundFolder = config.boundFolder;
    this.#custody = config.custody;
    this.#server = config.server;
    this.#trash = config.trash;
    this.#notices = config.notices;
    this.#safety = config.safety;
    this.#assertAdmitted = config.assertAdmitted;
  }

  async resolveLocalDelete(input: LocalDeleteInput, seq: number): Promise<LocalDeleteOutcome> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: input.docId };
    const permit = this.#safety?.require('remote-document-delete', {
      docId: input.docId,
      relPath: input.relPath,
    });
    if (this.#custody.readPublication(key) !== null)
      return { kind: 'skipped', reason: 'unresolved-publication' };
    if (this.#custody.readConflicts(key).length > 0)
      return { kind: 'skipped', reason: 'unresolved-conflict' };
    this.#custody.readPublicationAbsence(key);
    const base = this.#custody.readBase(key);
    if (base === null) return { kind: 'skipped', reason: 'no-custody-base' };
    const baseText = decoder.decode(base.baseBytes);
    const docName = serverDocName(input.relPath);
    const conditionalDelete = this.#server.conditionalDelete?.bind(this.#server);
    if (conditionalDelete !== undefined) {
      const outcome = await this.#deleteIfUnchanged(
        conditionalDelete,
        input,
        key,
        base,
        permit,
        seq,
      );
      this.#refusedDeleteTargets.delete(input.docId);
      return outcome;
    }

    const serverSource = await this.#server.fetchServerSource(docName, input.relPath);
    if (serverSource !== null && resolveDeleteVsEdit(baseText, serverSource).kind === 'keep') {
      this.#recordLostRace(LOCAL_DELETE_ACTOR, docName, 'a newer server edit');
      return { kind: 'kept', reason: DELETE_LOST_TO_EDIT };
    }

    if (!this.#stillBound(input.relPath, input.docId)) {
      return { kind: 'skipped', reason: 'identity-fence' };
    }
    this.#assertAdmitted?.(input.relPath);
    if (serverSource !== null)
      await crossWith(permit, () =>
        this.#server.deletePath(input.relPath, () => this.#assertAdmitted?.(input.relPath)),
      );
    this.#custody.commitDeletion(
      key,
      { relPath: input.relPath, contentHash: contentHash(baseText) },
      seq,
    );
    return { kind: 'propagated' };
  }

  async #deleteIfUnchanged(
    conditionalDelete: NonNullable<DeleteServerClient['conditionalDelete']>,
    input: LocalDeleteInput,
    key: DocKey,
    base: BaseRecord,
    permit: SafetyPermit | undefined,
    seq: number,
  ): Promise<LocalDeleteOutcome> {
    const baseText = decoder.decode(base.baseBytes);
    const unchanged = (cloudText: string) =>
      resolveDeleteVsEdit(baseText, cloudText).kind === 'propagate';
    const refused = this.#refusedDeleteTargets.get(input.docId);
    let target = refused?.baseSeq === base.seq ? refused.item : undefined;
    const pin = (item: ItemRef) =>
      this.#refusedDeleteTargets.set(input.docId, { baseSeq: base.seq, item });
    let outcome: ConditionalDeleteOutcome;
    do {
      if (!this.#stillBound(input.relPath, input.docId))
        return { kind: 'skipped', reason: 'identity-fence' };
      outcome = await conditionalDelete(input.relPath, unchanged, permit, target, pin);
      target = outcome.kind === 'stale' ? outcome.item : undefined;
      if (target !== undefined) pin(target);
    } while (
      outcome.kind === 'stale' &&
      outcome.reason === 'stale_version' &&
      outcome.cloudText !== null &&
      unchanged(outcome.cloudText)
    );
    if (outcome.kind === 'kept' || outcome.kind === 'stale') {
      this.#recordLostRace(LOCAL_DELETE_ACTOR, serverDocName(input.relPath), 'a newer server edit');
      return { kind: 'kept', reason: DELETE_LOST_TO_EDIT };
    }
    this.#custody.commitDeletion(
      key,
      { relPath: input.relPath, contentHash: contentHash(baseText) },
      seq,
    );
    return { kind: 'propagated' };
  }

  async forceLocalDelete(
    input: LocalDeleteInput,
    seq: number,
    fence?: ForcedDeleteFence,
  ): Promise<LocalDeleteOutcome> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: input.docId };
    const permit = this.#safety?.require('remote-document-delete', {
      docId: input.docId,
      relPath: input.relPath,
    });
    if (
      !this.#stillBound(input.relPath, input.docId) &&
      (fence === undefined || !this.#unbound(key, input.relPath))
    ) {
      return { kind: 'skipped', reason: 'identity-fence' };
    }
    this.#custody.readPublicationAbsence(key);
    const docName = serverDocName(input.relPath);
    if (this.#server.conditionalDelete !== undefined) {
      const theirs = fence === undefined ? null : contentHash(fence.theirs);
      const outcome = await this.#server.conditionalDelete(
        input.relPath,
        (cloudText) => theirs === null || contentHash(cloudText) === theirs,
        permit,
      );
      if (outcome.kind === 'kept') return { kind: 'stale', cloudText: outcome.cloudText };
      if (outcome.kind === 'stale' && outcome.cloudText !== null)
        return { kind: 'stale', cloudText: outcome.cloudText };
      const forcedBase = this.#custody.readBase(key);
      this.#custody.commitDeletion(
        key,
        {
          relPath: input.relPath,
          contentHash: contentHash(forcedBase === null ? '' : decoder.decode(forcedBase.baseBytes)),
        },
        seq,
      );
      return { kind: 'propagated' };
    }
    const serverSource = await this.#server.fetchServerSource(docName, input.relPath);
    if (
      fence !== undefined &&
      serverSource !== null &&
      contentHash(serverSource) !== contentHash(fence.theirs)
    ) {
      return { kind: 'stale', cloudText: serverSource };
    }
    this.#assertAdmitted?.(input.relPath);
    if (serverSource !== null)
      await crossWith(permit, () =>
        this.#server.deletePath(input.relPath, () => this.#assertAdmitted?.(input.relPath)),
      );
    const base = this.#custody.readBase(key);
    const baseText = base === null ? '' : decoder.decode(base.baseBytes);
    this.#custody.commitDeletion(
      key,
      { relPath: input.relPath, contentHash: contentHash(baseText) },
      seq,
    );
    return { kind: 'propagated' };
  }

  async applyRemoteDelete(intent: RemoteDeleteIntent): Promise<RemoteDeleteOutcome> {
    const permit = this.#safety?.require('local-landing', {
      docId: intent.key.docId,
      relPath: intent.relPath,
    });
    if (this.#custody.readPublication(intent.key) !== null)
      return { kind: 'skipped', reason: 'unresolved-publication' };
    if (this.#custody.readConflicts(intent.key).length > 0)
      return { kind: 'skipped', reason: 'unresolved-conflict' };
    this.#custody.readPublicationAbsence(intent.key);
    const base = this.#custody.readBase(intent.key);
    if (base === null) return { kind: 'skipped', reason: 'no-custody-base' };
    if (!this.#stillBound(intent.relPath, intent.key.docId)) {
      return { kind: 'skipped', reason: 'identity-fence' };
    }

    let sourceAbs: string;
    try {
      sourceAbs = resolveWriteTargetWithinFolder(intent.relPath, this.#boundFolder);
      this.#refusalsNoticed.delete(intent.relPath);
    } catch (err) {
      const refused = err instanceof WriteEscapeError ? err : null;
      const cause = refused?.refusal ?? 'unresolvable';
      if (this.#refusalsNoticed.get(intent.relPath) !== cause) {
        this.#refusalsNoticed.set(intent.relPath, cause);
        this.#notices.record({
          workspaceId: this.#workspaceId,
          actor: REMOTE_DELETE_ACTOR,
          reason: WRITE_TARGET_REFUSED,
          doc: serverDocName(intent.relPath),
          detail:
            refused === null
              ? `'${intent.relPath}' could not be resolved; left on disk`
              : `'${intent.relPath}' would leave the bound folder (${refused.refusal}); left on disk`,
        });
      }
      return { kind: 'skipped', reason: WRITE_TARGET_REFUSED };
    }

    const baseText = decoder.decode(base.baseBytes);
    const tombstone = { relPath: intent.relPath, contentHash: contentHash(baseText) };
    if (intent.keepLocalAsFile === true) {
      this.#custody.commitDeletion(intent.key, tombstone, intent.seq);
      return { kind: 'unbound' };
    }
    this.#assertAdmitted?.(intent.relPath);
    const local = await readLocalUpTo(sourceAbs, base.baseBytes.byteLength, this.#fs, () =>
      this.#assertAdmitted?.(intent.relPath),
    );
    this.#assertAdmitted?.(intent.relPath);
    if (local.kind === 'absent') {
      crossWith(permit, () => this.#custody.commitDeletion(intent.key, tombstone, intent.seq));
      return { kind: 'propagated', trashedPath: null };
    }
    if (local.kind === 'larger' || resolveDeleteVsEdit(baseText, local.text).kind === 'keep') {
      this.#recordLostRace(
        REMOTE_DELETE_ACTOR,
        serverDocName(intent.relPath),
        'a newer local edit',
      );
      return { kind: 'kept', reason: DELETE_LOST_TO_EDIT };
    }

    const trashedPath = await crossWith(permit, () =>
      this.#trash.recover(intent.relPath, sourceAbs, () => this.#assertAdmitted?.(intent.relPath)),
    );
    this.#custody.commitDeletion(intent.key, tombstone, intent.seq);
    return { kind: 'propagated', trashedPath };
  }

  #stillBound(relPath: string, docId: string): boolean {
    const bound = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    return bound !== null && bound.docId === docId;
  }

  #unbound(key: DocKey, relPath: string): boolean {
    return (
      this.#custody.findMappingByPath(this.#workspaceId, relPath) === null &&
      this.#custody.readMapping(key) === null
    );
  }

  #recordLostRace(actor: string, docName: string, detail: string): void {
    this.#notices.record({
      workspaceId: this.#workspaceId,
      actor,
      doc: docName,
      reason: DELETE_LOST_TO_EDIT,
      detail: `delete of '${docName}' lost to ${detail}; the doc survives`,
    });
  }
}

const DELETE_READ_FLAGS = docReadFlags(process.platform, constants);

type BoundedLocalRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'larger' }
  | { readonly kind: 'read'; readonly text: string };

async function readLocalUpTo(
  absPath: string,
  maxBytes: number,
  fs: DocReadFs,
  assertAdmitted: () => void,
): Promise<BoundedLocalRead> {
  let handle: Awaited<ReturnType<DocReadFs['open']>>;
  try {
    handle = await fs.open(absPath, DELETE_READ_FLAGS);
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return { kind: 'absent' };
    if (isErrno(err, 'ELOOP'))
      throw new PublicationFileError('not-regular-file', 'Deleted document is not a regular file');
    throw err;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile())
      throw new PublicationFileError('not-regular-file', 'Deleted document is not a regular file');
    if (stats.size > maxBytes) return { kind: 'larger' };
    assertAdmitted();
    const buffer = Buffer.alloc(maxBytes + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > maxBytes) return { kind: 'larger' };
    return { kind: 'read', text: buffer.toString('utf8', 0, filled) };
  } finally {
    await handle.close();
  }
}

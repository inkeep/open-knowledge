import { lstat, rename as nodeRename } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { conflictSiblingName, pathFold } from './asset-model.ts';
import { crossWith, type EffectGate } from './binding-safety/safety-model.ts';
import { contentHash } from './content-hash.ts';
import type { CustodyStore } from './custody-store.ts';
import { resolveDiskSpelling } from './disk-spelling.ts';
import {
  type BindConfig,
  bindGuardedDoc,
  DocNotFoundError,
  type GuardedDocConnection,
} from './doc-connection.ts';
import type { FileId } from './file-id.ts';
import {
  resolveWriteTargetWithinFolder,
  WRITE_TARGET_REFUSED,
  WriteEscapeError,
} from './folder-escape.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import type { NoticeRecorder } from './notices.ts';

const encoder = new TextEncoder();

const MAX_COPY_ATTEMPTS = 100;

const COPY_STAMP_STEP_MS = 1000;

const COLLISION_NOTICE_ACTOR = 'file-system';

const CREATE_COLLISION_SUFFIXED = 'create-collision-suffixed';

export class CopyNameUnavailableError extends Error {
  constructor(reason: 'lookup' | 'exhausted', options?: ErrorOptions) {
    super(
      reason === 'lookup'
        ? 'The cloud copy name could not be checked.'
        : `No free document copy exists within ${MAX_COPY_ATTEMPTS} attempts.`,
      options,
    );
    this.name = 'CopyNameUnavailableError';
  }
}

export interface ServerDocSnapshot {
  readonly content: string;
  readonly replicaUpdate: Uint8Array;
}

export interface CollisionServerClient {
  fetchServerDoc(documentPath: string, path: string): Promise<ServerDocSnapshot | null>;
}

export function connectionCollisionClient(
  serverUrl: string,
  bind: (config: BindConfig) => Promise<GuardedDocConnection> = bindGuardedDoc,
  transport?: BindConfig['transport'],
): CollisionServerClient {
  return {
    async fetchServerDoc(documentPath, path) {
      let connection: GuardedDocConnection;
      try {
        connection = await bind({ serverUrl, documentPath, path, ...(transport && { transport }) });
      } catch (err) {
        if (err instanceof DocNotFoundError) return null;
        throw err;
      }
      try {
        return { content: connection.readSource(), replicaUpdate: connection.snapshot() };
      } finally {
        connection.destroy();
      }
    },
  };
}

export interface CollisionFsAdapter {
  rename(from: string, to: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

const defaultCollisionFs: CollisionFsAdapter = {
  rename: (from, to) => nodeRename(from, to),
  exists: async (path) => {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  },
};

export interface LocalCreate {
  readonly docId?: string;
  readonly relPath: string;
  readonly content: string;
  readonly inode: FileId | null;
}

export type CollisionResolution =
  | { readonly kind: 'no-collision'; readonly documentPath: string }
  | { readonly kind: 'adopted'; readonly docId: string; readonly content: string }
  | { readonly kind: 'conflict-copy'; readonly fromRelPath: string; readonly toRelPath: string }
  | { readonly kind: 'refused'; readonly relPath: string };

type SetAside = Extract<CollisionResolution, { readonly kind: 'conflict-copy' | 'refused' }>;

export interface CreateCollisionConfig {
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly custody: CustodyStore;
  readonly server: CollisionServerClient;
  readonly notices: NoticeRecorder;
  readonly actor: string;
  readonly now?: () => number;
  readonly fsAdapter?: CollisionFsAdapter;
  readonly renameCheckpoint?: (stage: 'before' | 'after', create: LocalCreate) => Promise<void>;
  readonly logger?: DaemonLogger;
  readonly safety?: EffectGate;
}

export class CreateCollisionResolver {
  readonly #workspaceId: string;
  readonly #boundFolder: string;
  readonly #custody: CustodyStore;
  readonly #server: CollisionServerClient;
  readonly #notices: NoticeRecorder;
  readonly #actor: string;
  readonly #now: () => number;
  readonly #fs: CollisionFsAdapter;
  readonly #log: DaemonLogger;
  readonly #renameCheckpoint: CreateCollisionConfig['renameCheckpoint'];
  readonly #safety: EffectGate | undefined;

  constructor(config: CreateCollisionConfig) {
    this.#workspaceId = config.workspaceId;
    this.#boundFolder = config.boundFolder;
    this.#custody = config.custody;
    this.#server = config.server;
    this.#notices = config.notices;
    this.#actor = config.actor;
    this.#now = config.now ?? Date.now;
    this.#fs = config.fsAdapter ?? defaultCollisionFs;
    this.#renameCheckpoint = config.renameCheckpoint;
    this.#log = config.logger ?? getDaemonLogger('ok-daemon-create-collision');
    this.#safety = config.safety;
  }

  async resolve(
    create: LocalCreate,
    seq: number,
    probe: 'lookup' | 'unlisted' = 'lookup',
  ): Promise<CollisionResolution> {
    const documentPath = create.relPath;
    if (await this.#boundElsewhere(create.docId ?? documentPath, create.relPath)) {
      return this.keepAside(create);
    }
    if (probe === 'unlisted') return { kind: 'no-collision', documentPath };
    const serverDoc = await this.#server.fetchServerDoc(documentPath, create.relPath);
    if (serverDoc === null) return { kind: 'no-collision', documentPath };
    if (serverDoc.content === create.content) {
      return this.#adopt(documentPath, create, serverDoc, seq);
    }
    return this.keepAside(create);
  }

  async #boundElsewhere(docId: string, relPath: string): Promise<boolean> {
    const mapping = this.#custody.readMapping({ workspaceId: this.#workspaceId, docId });
    if (mapping === null || pathFold(mapping.relPath) === pathFold(relPath)) return false;
    const onDisk = await resolveDiskSpelling(this.#boundFolder, relPath);
    if (onDisk.kind === 'undetermined') throw onDisk.cause;
    if (onDisk.kind === 'found' && pathFold(onDisk.relPath) === pathFold(mapping.relPath)) {
      return false;
    }
    return this.#fs.exists(join(this.#boundFolder, mapping.relPath));
  }

  #adopt(
    documentPath: string,
    create: LocalCreate,
    serverDoc: ServerDocSnapshot,
    seq: number,
  ): CollisionResolution {
    const docId = create.docId ?? documentPath;
    const key = { workspaceId: this.#workspaceId, docId };
    crossWith(this.#safety?.require('baseline-advance', { relPath: create.relPath }), () =>
      this.#custody.commit({
        key,
        seq,
        replicaUpdate: serverDoc.replicaUpdate,
        baseBytes: encoder.encode(serverDoc.content),
        mapping: {
          relPath: create.relPath,
          contentHash: contentHash(create.content),
          inode: create.inode,
          size: null,
          mtimeMs: null,
        },
      }),
    );
    return { kind: 'adopted', docId, content: serverDoc.content };
  }

  async keepAside(target: string | LocalCreate): Promise<SetAside> {
    const relPath = typeof target === 'string' ? target : target.relPath;
    const create = typeof target === 'string' ? null : target;
    const toRelPath = await this.freeConflictCopy(relPath);
    if (create !== null) await this.#renameCheckpoint?.('before', create);
    let fromAbs: string;
    let toAbs: string;
    try {
      fromAbs = resolveWriteTargetWithinFolder(relPath, this.#boundFolder);
      toAbs = resolveWriteTargetWithinFolder(toRelPath, this.#boundFolder);
    } catch (err) {
      const refused = err instanceof WriteEscapeError ? err : null;
      this.#notices.record({
        workspaceId: this.#workspaceId,
        actor: COLLISION_NOTICE_ACTOR,
        doc: relPath,
        reason: WRITE_TARGET_REFUSED,
        detail:
          refused === null
            ? `could not resolve a free name for '${relPath}'; the file is left as it is`
            : `moving '${relPath}' aside would leave the bound folder (${refused.refusal}); the file is left as it is`,
      });
      return { kind: 'refused', relPath };
    }
    await crossWith(this.#safety?.require('local-landing', { relPath }), () =>
      this.#fs.rename(fromAbs, toAbs),
    );
    if (create !== null) await this.#renameCheckpoint?.('after', create);
    this.#log.info(
      {
        doc: relPath,
        fromRelPath: relPath,
        toRelPath,
        trigger: create === null ? 'cloud-rename' : 'local-create',
      },
      'a local file held the path of a cloud document; it moved to its conflict copy',
    );
    this.#notices.record({
      workspaceId: this.#workspaceId,
      actor: COLLISION_NOTICE_ACTOR,
      doc: relPath,
      reason: CREATE_COLLISION_SUFFIXED,
      detail: toRelPath,
    });
    return { kind: 'conflict-copy', fromRelPath: relPath, toRelPath };
  }

  async freeSuffixedRelPath(relPath: string): Promise<string> {
    const ext = /\.mdx?$/i.exec(relPath)?.[0] ?? posix.extname(relPath);
    for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt++) {
      const marker = attempt === 1 ? ' (local)' : ` (local ${attempt})`;
      const candidate = `${relPath.slice(0, relPath.length - ext.length)}${marker}${ext}`;
      if (await this.#fs.exists(join(this.#boundFolder, candidate))) continue;
      let snapshot: ServerDocSnapshot | null;
      try {
        snapshot = await this.#server.fetchServerDoc(candidate, candidate);
      } catch (error) {
        throw new CopyNameUnavailableError('lookup', { cause: error });
      }
      if (snapshot === null) return candidate;
    }
    throw new CopyNameUnavailableError('exhausted');
  }

  async freeConflictCopy(relPath: string): Promise<string> {
    const at = this.#now();
    for (let attempt = 0; attempt < MAX_COPY_ATTEMPTS; attempt++) {
      const candidate = conflictSiblingName(
        relPath,
        new Date(at + attempt * COPY_STAMP_STEP_MS),
        this.#actor,
      );
      if (!(await this.#fs.exists(join(this.#boundFolder, candidate)))) return candidate;
    }
    throw new Error(
      `create-collision: no free conflict copy for '${relPath}' within ${MAX_COPY_ATTEMPTS} attempts`,
    );
  }
}

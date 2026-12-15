import { mkdir, rename as nodeRename, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { pathFold } from './asset-model.ts';
import { ensureDirectoryInRoot } from './binding-safety/root-directory.ts';
import { crossWith, type EffectGate, type SafetyPermit } from './binding-safety/safety-model.ts';
import { contentHash } from './content-hash.ts';
import type { CustodyStore, DocKey, DocMappingWithId } from './custody-store.ts';
import { resolveDiskSpelling } from './disk-spelling.ts';
import type { FileId } from './file-id.ts';
import { isWithinFolder, WriteEscapeError } from './folder-escape.ts';
import type { ConditionalRenameOutcome } from './folder-sync/document-operations.ts';
import { fileStatHints, probeFsIdentity, sameFsIdentity } from './fs-identity.ts';
import { httpTimeoutSignal } from './http-timeout.ts';
import type { IdentityLookup, PathIdentity } from './rename-detect.ts';
import { countRenameGuard, traceHeaders } from './telemetry.ts';
import { type DaemonTransport, withRequestAdmission } from './transport.ts';

const encoder = new TextEncoder();

const DOC_EXTENSION = /\.mdx?$/i;

export function serverDocName(relPath: string): string {
  return relPath.replace(DOC_EXTENSION, '');
}

export function renameChangesKind(fromPath: string, toPath: string): boolean {
  return DOC_EXTENSION.test(fromPath) !== DOC_EXTENSION.test(toPath);
}

export function custodyLookup(custody: CustodyStore, workspaceId: string): IdentityLookup {
  return {
    byPath: (relPath) => {
      const mapping = custody.findMappingByPath(workspaceId, relPath);
      return mapping === null ? null : pathIdentity(mapping);
    },
    byInode: (inode) => custody.findMappingsByInode(workspaceId, inode).map(pathIdentity),
    byContentHash: (hash) => custody.findMappingsByContentHash(workspaceId, hash).map(pathIdentity),
  };
}

export function aliasAwareLookup(
  lookup: IdentityLookup,
  mappingAt: (relPath: string) => DocMappingWithId | null,
): IdentityLookup {
  return {
    ...lookup,
    byPath: (relPath) => {
      const mapping = mappingAt(relPath);
      return mapping === null ? null : pathIdentity(mapping);
    },
  };
}

export function mappingVacated(
  custody: CustodyStore,
  workspaceId: string,
  boundFolder: string,
  onUndetermined: (source: PathIdentity, cause: Error) => void,
): (source: PathIdentity) => Promise<boolean> {
  const verdicts = new Map<string, Promise<boolean>>();
  const check = async (source: PathIdentity): Promise<boolean> => {
    if (!custody.hasBase({ workspaceId, docId: source.docId })) return false;
    const spelling = await resolveDiskSpelling(boundFolder, source.relPath);
    if (spelling.kind === 'undetermined') onUndetermined(source, spelling.cause);
    if (spelling.kind === 'found') return pathFold(spelling.relPath) !== pathFold(source.relPath);
    return spelling.kind === 'absent';
  };
  return (source) => {
    let verdict = verdicts.get(source.docId);
    if (verdict === undefined) {
      verdict = check(source);
      verdicts.set(source.docId, verdict);
    }
    return verdict;
  };
}

function pathIdentity(mapping: DocMappingWithId): PathIdentity {
  return {
    docId: mapping.docId,
    relPath: mapping.relPath,
    inode: mapping.inode ?? null,
    fileBirth: mapping.fileBirth ?? null,
    contentHash: mapping.contentHash ?? null,
  };
}

export class RenameGuardError extends Error {
  readonly docName: string;

  constructor(docName: string, fromPath: string, toPath: string) {
    super(
      `Refusing to rename '${fromPath}' to '${toPath}': both resolve to the cloud document ` +
        `'${docName}', so the rename would have no source to move.`,
    );
    this.name = 'RenameGuardError';
    this.docName = docName;
  }
}

export interface RenamedDoc {
  readonly fromDocName: string;
  readonly toDocName: string;
}

export interface RenamePathResponse {
  readonly renamed: readonly RenamedDoc[];
}

export interface RenameServerClient {
  renamePath(
    fromDocName: string,
    toDocName: string,
    assertAdmitted?: () => void,
  ): Promise<RenamePathResponse>;
  conditionalRename?(
    fromPath: string,
    toPath: string,
    permit: SafetyPermit | undefined,
  ): Promise<ConditionalRenameOutcome>;
}

class ConditionalRenameRefusedError extends Error {
  readonly outcome: Exclude<ConditionalRenameOutcome['kind'], 'renamed'>;

  constructor(fromPath: string, toPath: string, outcome: ConditionalRenameRefusedError['outcome']) {
    super(
      outcome === 'occupied'
        ? `Refusing to rename '${fromPath}' to '${toPath}': the cloud already has something at '${toPath}'.`
        : outcome === 'source-gone'
          ? `Cannot rename '${fromPath}': the cloud document is no longer there.`
          : `The rename of '${fromPath}' waits: the cloud document changed after this folder saw it.`,
    );
    this.name = 'ConditionalRenameRefusedError';
    this.outcome = outcome;
  }
}

export function httpRenameClient(
  serverUrl: string,
  transport?: DaemonTransport,
): RenameServerClient {
  const base = serverUrl.endsWith('/') ? serverUrl.slice(0, -1) : serverUrl;
  return {
    async renamePath(fromDocName, toDocName, assertAdmitted): Promise<RenamePathResponse> {
      const send = transport?.fetch ?? fetch;
      const admittedSend =
        assertAdmitted === undefined ? send : withRequestAdmission(send, assertAdmitted);
      const res = await admittedSend(`${base}/api/rename-path`, {
        method: 'POST',
        headers: traceHeaders({
          'content-type': 'application/json',
          [CONNECTION_TYPE_HEADER]: 'folder_sync',
        }),
        body: JSON.stringify({ kind: 'file', fromPath: fromDocName, toPath: toDocName }),
        signal: httpTimeoutSignal(),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(
          `rename-path ${fromDocName}->${toDocName} failed: ${res.status} ${detail}`.trim(),
        );
      }
      const body = (await res.json()) as { renamed?: unknown };
      const renamed = Array.isArray(body.renamed) ? (body.renamed as RenamedDoc[]) : [];
      return { renamed };
    },
  };
}

function landingTaken(fromAbs: string, toAbs: string): boolean {
  const occupant = probeFsIdentity(toAbs);
  if (occupant.kind !== 'present' || occupant.isDirectory) return false;
  const source = probeFsIdentity(fromAbs);
  return source.kind === 'present' && !sameFsIdentity(occupant.identity, source.identity);
}

export interface RenameFsAdapter {
  rename(from: string, to: string): Promise<void>;
}

const defaultRenameFs: RenameFsAdapter = {
  rename: (from, to) => nodeRename(from, to),
};

export interface DiskRename {
  readonly docId: string;
  readonly fromPath: string;
  readonly toPath: string;
  readonly contentHash: string;
}

export interface ServerRename {
  readonly key: DocKey;
  readonly fromRelPath: string;
  readonly toRelPath: string;
  readonly fromAbsPath: string;
  readonly toAbsPath: string;
  readonly content: string;
  readonly replicaUpdate: Uint8Array;
  readonly generation: number;
  readonly assertAdmitted?: (relPath: string) => void;
}

export interface RenameSyncConfig {
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly custody: CustodyStore;
  readonly server: RenameServerClient;
  readonly fsAdapter?: RenameFsAdapter;
  readonly safety?: EffectGate;
  readonly assertAdmitted?: (relPath: string) => void;
  readonly ownDirectory?: (absDir: string) => void;
}

export class RenameSync {
  readonly #workspaceId: string;
  readonly #boundFolder: string;
  readonly #custody: CustodyStore;
  readonly #server: RenameServerClient;
  readonly #fs: RenameFsAdapter;
  readonly #safety: EffectGate | undefined;
  readonly #assertAdmitted: ((relPath: string) => void) | undefined;
  readonly #ownDirectory: ((absDir: string) => void) | undefined;

  constructor(config: RenameSyncConfig) {
    this.#workspaceId = config.workspaceId;
    this.#boundFolder = config.boundFolder;
    this.#custody = config.custody;
    this.#server = config.server;
    this.#fs = config.fsAdapter ?? defaultRenameFs;
    this.#safety = config.safety;
    this.#assertAdmitted = config.assertAdmitted;
    this.#ownDirectory = config.ownDirectory;
  }

  async propagateDiskRename(rename: DiskRename, seq: number): Promise<RenamePathResponse> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: rename.docId };
    const permit = this.#safety?.require('remote-document-rename', {
      docId: rename.docId,
      relPath: rename.toPath,
    });
    if (this.#custody.readPublication(key) !== null)
      throw new Error('Cannot rename a document with unresolved publication custody');
    this.#custody.readPublicationAbsence(key);
    const fromDocName = serverDocName(rename.fromPath);
    const toDocName = serverDocName(rename.toPath);
    if (
      fromDocName === toDocName &&
      (this.#server.conditionalRename === undefined ||
        !renameChangesKind(rename.fromPath, rename.toPath))
    ) {
      countRenameGuard();
      throw new RenameGuardError(toDocName, rename.fromPath, rename.toPath);
    }
    let response: RenamePathResponse;
    if (this.#server.conditionalRename !== undefined) {
      const outcome = await this.#server.conditionalRename(rename.fromPath, rename.toPath, permit);
      if (outcome.kind !== 'renamed')
        throw new ConditionalRenameRefusedError(rename.fromPath, rename.toPath, outcome.kind);
      response = { renamed: [{ fromDocName, toDocName }] };
    } else {
      response = await crossWith(permit, () =>
        this.#server.renamePath(fromDocName, toDocName, () => {
          this.#assertAdmitted?.(rename.fromPath);
          this.#assertAdmitted?.(rename.toPath);
        }),
      );
    }

    const hints = await this.#statHints(join(this.#boundFolder, rename.toPath));
    this.#custody.commitMapping({ workspaceId: this.#workspaceId, docId: rename.docId }, seq, {
      relPath: rename.toPath,
      contentHash: rename.contentHash,
      ...hints,
    });
    return response;
  }

  async applyServerRename(
    intent: ServerRename,
  ): Promise<'applied' | 'stale' | 'held' | 'occupied'> {
    const permit = this.#safety?.require('local-landing', {
      docId: intent.key.docId,
      relPath: intent.toRelPath,
    });
    if (this.#custody.readPublication(intent.key) !== null) return 'held';
    const durableSeq = this.#custody.readReplica(intent.key)?.seq ?? null;
    if (durableSeq !== null && intent.generation <= durableSeq) return 'stale';
    this.#custody.readPublicationAbsence(intent.key);

    const { fromAbsPath: fromAbs, toAbsPath: toAbs } = intent;
    for (const [abs, rel] of [
      [fromAbs, intent.fromRelPath],
      [toAbs, intent.toRelPath],
    ] as const) {
      if (!isWithinFolder(abs, this.#boundFolder)) {
        throw new WriteEscapeError(rel, 'path-traversal');
      }
    }
    const hash = contentHash(intent.content);
    const baseBytes = encoder.encode(intent.content);
    const hints = (await this.#holdsBytes(fromAbs, baseBytes))
      ? await this.#statHints(fromAbs)
      : { inode: null, fileBirth: null, size: null, mtimeMs: null };
    const assertAdmitted = intent.assertAdmitted ?? this.#assertAdmitted;
    const assertPathsAdmitted = () => {
      assertAdmitted?.(intent.fromRelPath);
      assertAdmitted?.(intent.toRelPath);
    };
    assertPathsAdmitted();
    if (permit === undefined) await mkdir(dirname(toAbs), { recursive: true });
    else {
      this.#ownDirectory?.(dirname(toAbs));
      await ensureDirectoryInRoot(permit, this.#boundFolder, dirname(toAbs), assertPathsAdmitted);
    }

    assertPathsAdmitted();
    if (landingTaken(fromAbs, toAbs)) return 'occupied';
    crossWith(permit, () =>
      this.#custody.commitReplicaPhase({
        key: intent.key,
        seq: intent.generation,
        replicaUpdate: intent.replicaUpdate,
        baseBytes,
        mapping: { relPath: intent.toRelPath, contentHash: hash, ...hints },
      }),
    );
    await crossWith(permit, () => this.#fs.rename(fromAbs, toAbs));

    this.#custody.commitBase(intent.key, intent.generation, baseBytes);
    return 'applied';
  }

  async #holdsBytes(absPath: string, bytes: Uint8Array): Promise<boolean> {
    try {
      return Buffer.compare(await readFile(absPath), bytes) === 0;
    } catch {
      return false;
    }
  }

  async #statHints(absPath: string): Promise<{
    inode: FileId | null;
    fileBirth: string | null;
    size: number | null;
    mtimeMs: number | null;
  }> {
    try {
      const { inode, fileBirth, size, mtimeMs } = fileStatHints(absPath);
      return { inode, fileBirth, size, mtimeMs };
    } catch {
      return { inode: null, fileBirth: null, size: null, mtimeMs: null };
    }
  }
}

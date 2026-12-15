import { createHash } from 'node:crypto';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudAssetContentType,
  SKILL_FILE_ASSET_EXT,
} from '@inkeep/openknowledge-core/asset-type';
import { commitStagedChanges } from './bash/commit-staged.ts';
import type { StagedChanges, StagedStoredFile } from './bash/crdt-fs.ts';
import type { ExecCallDeps } from './bash/exec-call.ts';
import type { BrainActionAccess } from './brain-action-authority.ts';
import { skillFolderFiles } from './brain-create-route.ts';
import { getLogger } from './runtime-logger.ts';
import type { AgentWriteAttribution, DocRegistry } from './storage/providers.ts';

const log = getLogger('stored-files');

export interface StoredFileWriteDeps {
  readonly docRegistry: Pick<DocRegistry, 'resolvePath' | 'pathForId'>;
  readonly exec: () => Pick<ExecCallDeps, 'commit' | 'queue'>;
}

export interface StoredFileCaller {
  readonly attribution: AgentWriteAttribution;
  readonly actionAccess?: BrainActionAccess;
}

export interface StoredFileWrite {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly replaces?: { readonly sha256: string };
}

export type StoredFileWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'busy' | 'refused' };

export async function stagedStoredFile(
  docRegistry: StoredFileWriteDeps['docRegistry'],
  path: string,
  bytes: Uint8Array,
): Promise<StagedStoredFile> {
  const assetClass = skillFolderFiles(docRegistry)(path)
    ? SKILL_FILE_ASSET_EXT
    : await cloudAssetClassFor(
        path.slice(path.lastIndexOf('/') + 1),
        bytes.subarray(0, ASSET_CLASS_PROBE_BYTES),
      );
  return {
    path,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    assetClass,
    contentType: cloudAssetContentType(assetClass),
  };
}

export function stagedFileChanges(
  file: StagedStoredFile,
  deletedDocs: StagedChanges['catalog']['deletedDocs'],
): StagedChanges {
  return {
    wrote: [],
    unchanged: [],
    documents: [],
    files: [file],
    catalog: {
      deletedDocs,
      renamedDocs: [],
      deletedFolders: [],
      createdFolders: [],
      renamedFolders: [],
      renamedAssets: [],
      deletedAssets: [],
      createdAssets: [],
    },
    movedDocs: [],
    movedAssets: [],
    stagedBytes: file.bytes.byteLength,
    assetLinkRewrites: 0,
    linkRewriteOnlyDocuments: 0,
  };
}

export async function writeStoredFile(
  deps: StoredFileWriteDeps,
  write: StoredFileWrite,
  caller: StoredFileCaller,
): Promise<StoredFileWriteResult> {
  const staged = await stagedStoredFile(deps.docRegistry, write.path, write.bytes);
  const file =
    write.replaces === undefined
      ? staged
      : { ...staged, replaces: { path: write.path, sha256: write.replaces.sha256 } };
  const exec = deps.exec();
  const outcome = await exec.queue.enter(() =>
    commitStagedChanges(exec.commit, {
      changes: stagedFileChanges(file, []),
      attribution: caller.attribution,
      ...(caller.actionAccess === undefined ? {} : { actionAccess: caller.actionAccess }),
      command: `${write.replaces === undefined ? 'store' : 'replace'} the file ${write.path}`,
    }),
  );
  if (outcome === undefined) return { ok: false, reason: 'busy' };
  if (outcome.kind === 'committed') return { ok: true };
  log.info(
    { outcome: outcome.kind },
    'a stored file was not written because the commit was refused',
  );
  return { ok: false, reason: 'refused' };
}

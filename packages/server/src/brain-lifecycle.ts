import type { Document, Hocuspocus } from '@hocuspocus/server';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AgentSessionManager } from './agent-sessions.ts';
import type { BrainActionAuthority } from './brain-action-authority.ts';
import { acquireDocumentAdmission } from './brain-admission.ts';
import {
  type BrainDerivedViewChannel,
  type CC1SignalScope,
  directoryScopeOf,
  skillBundleScopeOf,
} from './cc1-broadcast.ts';
import { type DocumentAdmission, namespaceAdmissionKey } from './document-admission.ts';
import { forceUnloadCurrentDocument } from './forced-unload.ts';
import type { RecentlyRemovedDocs } from './recently-removed-docs.ts';
import type { RenamedAssetMapping, RenamedFolderMapping } from './rename-mappings.ts';
import {
  describeResidentRetirementBlocks,
  type ResidentRetirementBlock,
  ResidentRetirementError,
  type ResidentRetirementOwner,
  type ResidentRetirementRemoval,
  residentUnloadCause,
} from './resident-retirement.ts';
import type { ContentPathAdmission } from './server-content-policy.ts';
import { createStoreFileOps } from './services/store-file-ops.ts';
import type {
  LinkRewriteReport,
  LinkRewriteStop,
  RenameReferenceTally,
} from './services/store-rename-references.ts';
import { foldCatalogName } from './storage/asset-naming-policy.ts';
import type {
  DocDeleteEntry,
  DocLifetime,
  DocMutationAttribution,
  DocRegistry,
  DocRenameMapping,
  DocRenameRequest,
  FolderNode,
  LinkRenameWindows,
  ResidentBinding,
  ResidentLifetimes,
  ResidentRemoval,
  StagedWritesCommit,
} from './storage/providers.ts';
import { assertNeverResidentBinding, markResidentRemoved } from './storage/providers.ts';
import type { SymlinkFinder } from './symlinked-path-refusal.ts';

export interface BrainLifecycleOptions {
  hocuspocus: Pick<
    Hocuspocus,
    'documents' | 'closeConnections' | 'shouldUnloadDocument' | 'unloadDocument'
  >;
  sessionManager: Pick<
    AgentSessionManager,
    'closeAllForDoc' | 'closeForDocument' | 'holdClosingDocuments'
  >;
  docRegistry: Pick<
    DocRegistry,
    | 'list'
    | 'create'
    | 'createSeeded'
    | 'createFolder'
    | 'rename'
    | 'delete'
    | 'restoreDeleted'
    | 'swapAssetForDocument'
    | 'folderGraph'
    | 'catalogSnapshot'
    | 'pathForId'
    | 'idForPath'
  >;
  recentlyRemovedDocs: RecentlyRemovedDocs | undefined;
  closeDocuments?: (
    names: DocumentPath[],
    status: 'renamed' | 'deleted-upstream',
  ) => Promise<unknown>;
  residentClosing?: ResidentClosing;
  signal?: (channel: BrainDerivedViewChannel, scope?: CC1SignalScope) => void;
  tallyReferences?: (
    input: RenameReferenceTally,
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
  ) => Promise<LinkRewriteStop | undefined>;
  rewriteReferences?: (
    mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
    attribution: DocMutationAttribution,
    authority: BrainActionAuthority | undefined,
    keepOwnLinks?: ReadonlySet<DocumentPath>,
    onUncaptured?: StagedWritesCommit['onUncaptured'],
  ) => Promise<LinkRewriteReport>;
  linkRenameWindows?: LinkRenameWindows;
  removeDerivedDocument?: (name: DocumentPath) => void | Promise<void>;
  onDocumentsDeleted?: (deleted: readonly DocDeleteEntry[]) => Promise<void>;
  renamedAssetsForFolder?: (from: string, to: string) => readonly RenamedAssetMapping[];
  exactCreateNames?: boolean;
  readOnlySkillNames?: ReadonlySet<string>;
  maxDocBytes?: number;
  admission?: DocumentAdmission;
  findSymlink?: SymlinkFinder;
  admitContentPath?: ContentPathAdmission;
}

type RenameAdmissionRequest =
  | Pick<Extract<DocRenameRequest, { scope: 'doc' }>, 'scope' | 'from' | 'to'>
  | Pick<Extract<DocRenameRequest, { scope: 'subtree' }>, 'scope' | 'from' | 'to'>;

function renameAdmissionKeys(
  admission: DocumentAdmission,
  registry: Pick<DocRegistry, 'list'>,
  request: RenameAdmissionRequest,
) {
  if (request.scope !== 'subtree')
    return [...admission.keysForName(request.from), ...admission.keysForName(request.to)];
  const prefix = `${request.from}/`;
  return [
    ...admission.keysForSubtree(request.from),
    namespaceAdmissionKey(request.to),
    ...registry
      .list()
      .filter((name) => name.startsWith(prefix))
      .map((name) => namespaceAdmissionKey(`${request.to}${name.slice(request.from.length)}`)),
  ];
}

function renamedCatalogAssetsForFolder(
  folderGraph: () => readonly FolderNode[],
  from: string,
  to: string,
): RenamedAssetMapping[] {
  return folderGraph()
    .filter((node) => node.path === from || node.path.startsWith(`${from}/`))
    .flatMap((node) => node.assets ?? [])
    .map(({ path }) => ({ fromPath: path, toPath: `${to}${path.slice(from.length)}` }))
    .sort((a, b) => a.fromPath.localeCompare(b.fromPath));
}

const CONTENT_DERIVED_CHANNELS = ['backlinks', 'graph', 'tags', 'session-activity'] as const;

function blockedRetirementError(
  blocked: readonly ResidentRetirementBlock[],
): ResidentRetirementError {
  return new ResidentRetirementError(
    blocked,
    [],
    `Documents could not close while their resident retirement is held (${describeResidentRetirementBlocks(blocked)})`,
  );
}

export async function closeBrainDocuments(
  hocuspocus: BrainLifecycleOptions['hocuspocus'],
  sessions: BrainLifecycleOptions['sessionManager'],
  names: readonly DocumentPath[],
  status?: 'renamed' | 'deleted-upstream',
  closing?: ResidentClosing,
): Promise<void> {
  const release = sessions.holdClosingDocuments(names);
  try {
    const errors: unknown[] = [];
    for (const name of names) {
      const document = hocuspocus.documents.get(name);
      if (document && status) document.getMap(LIFECYCLE_ROOT).set('status', status);
    }
    if (closing !== undefined) {
      const closed: CloseTarget[] = [];
      for (const name of names) {
        const document = hocuspocus.documents.get(name);
        if (!document) continue;
        closed.push({ kind: 'bound', name, document, owner: undefined, removal: status });
      }
      const blocked = await retireResidents(closing, closed);
      if (blocked.length > 0) throw blockedRetirementError(blocked);
      return;
    }
    for (const name of names) {
      try {
        await sessions.closeAllForDoc(name);
      } catch (error) {
        errors.push(error);
      }
      const document = hocuspocus.documents.get(name);
      if (!document) continue;
      try {
        hocuspocus.closeConnections(name);
      } catch (error) {
        errors.push(error);
      }
      try {
        await forceUnloadCurrentDocument(hocuspocus, document);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Document lifecycle cleanup failed');
  } finally {
    release();
  }
}

type ResidentCloseLifetimes = Pick<ResidentLifetimes, 'binding' | 'retire'>;

export interface ResidentClosing {
  readonly lifetimes: ResidentCloseLifetimes;
  readonly retirement: ResidentRetirementOwner;
}

interface ExactCloseTarget {
  readonly name: DocumentPath;
  readonly owner: DocLifetime | undefined;
}

type CloseTarget =
  | {
      readonly kind: 'bound';
      readonly name: DocumentPath;
      readonly document: Document;
      readonly owner: DocLifetime | undefined;
      readonly removal: ResidentRetirementRemoval | undefined;
    }
  | {
      readonly kind: 'unbound';
      readonly name: DocumentPath;
      readonly document: Document;
    };

async function retireResidents(
  { lifetimes, retirement }: ResidentClosing,
  targets: readonly CloseTarget[],
): Promise<ResidentRetirementBlock[]> {
  const names = new Set<string>(targets.map((target) => target.name));
  const faults: unknown[] = [];
  for (const target of targets) {
    if (target.kind === 'unbound') {
      retirement.record({
        document: target.document,
        name: target.name,
        lifetime: undefined,
        removal: undefined,
        cause: residentUnloadCause(target.document),
      });
      continue;
    }
    const { name, document, owner, removal } = target;
    const lifetime = owner ?? boundLifetime(lifetimes.binding(document, name));
    if (lifetime === undefined) {
      faults.push(new Error(`The retirement of ${name} carries no lifetime to retry`));
      continue;
    }
    retirement.record({
      document,
      name,
      lifetime,
      removal,
      cause: residentUnloadCause(document),
    });
  }
  const report = await retirement.drain(names);
  const blocked = report.blocked.filter((block) => names.has(block.name));
  if (faults.length > 0)
    throw new ResidentRetirementError(blocked, faults, 'Document lifecycle cleanup failed');
  return blocked;
}

function ownedResident(
  hocuspocus: BrainLifecycleOptions['hocuspocus'],
  lifetimes: ResidentCloseLifetimes,
  { name, owner }: ExactCloseTarget,
): Document | undefined {
  const document = hocuspocus.documents.get(name);
  if (document === undefined || owner === undefined) return document;
  const lifetime = boundLifetime(lifetimes.binding(document, name));
  return lifetime?.docId === owner.docId && lifetime.epoch === owner.epoch ? document : undefined;
}

function boundLifetime(binding: ResidentBinding): DocLifetime | undefined {
  switch (binding.kind) {
    case 'current':
    case 'ended':
      return binding.lifetime;
    case 'first-edit':
    case 'invalid':
      return undefined;
    default:
      return assertNeverResidentBinding(binding);
  }
}

async function closeExactResidents(
  hocuspocus: BrainLifecycleOptions['hocuspocus'],
  sessions: BrainLifecycleOptions['sessionManager'],
  closing: ResidentClosing,
  targets: readonly ExactCloseTarget[],
  mark: ((document: Document) => void) | undefined,
  removal: ResidentRetirementRemoval | undefined,
): Promise<void> {
  const { lifetimes } = closing;
  const owned = targets.flatMap((target) => {
    const document = ownedResident(hocuspocus, lifetimes, target);
    return document === undefined ? [] : [{ name: target.name, document, owner: target.owner }];
  });
  for (const { document } of owned) {
    lifetimes.retire(document);
    mark?.(document);
  }
  const release = sessions.holdClosingDocuments(owned.map(({ name }) => name));
  try {
    const blocked = await retireResidents(
      closing,
      owned.map(({ name, document, owner }) => ({
        kind: 'bound' as const,
        name,
        document,
        owner,
        removal,
      })),
    );
    if (blocked.length > 0) throw blockedRetirementError(blocked);
  } finally {
    release();
  }
}

function exactRemovals(
  names: readonly DocumentPath[],
  removed: readonly DocDeleteEntry[],
): ExactCloseTarget[] {
  return names.map((name) => {
    const entry = removed.find((candidate) => candidate.path === name);
    if (entry?.epoch === undefined)
      throw new Error(`The removal of ${name} does not carry the exact lifetime it removed`);
    return { name, owner: { docId: entry.id, epoch: entry.epoch } };
  });
}

export async function closeRemovedResidents(
  hocuspocus: BrainLifecycleOptions['hocuspocus'],
  sessions: BrainLifecycleOptions['sessionManager'],
  closing: ResidentClosing,
  names: readonly DocumentPath[],
  status: 'renamed' | 'deleted-upstream',
  removed: readonly DocDeleteEntry[],
): Promise<void> {
  await closeExactResidents(
    hocuspocus,
    sessions,
    closing,
    exactRemovals(names, removed),
    (document) => document.getMap(LIFECYCLE_ROOT).set('status', status),
    status,
  );
}

function isUnboundResident(
  lifetimes: ResidentCloseLifetimes,
  document: Document,
  name: DocumentPath,
): boolean {
  const binding = lifetimes.binding(document, name);
  switch (binding.kind) {
    case 'first-edit':
    case 'invalid':
      return true;
    case 'current':
    case 'ended':
      return false;
    default:
      return assertNeverResidentBinding(binding);
  }
}

export async function closeUnboundResidents(
  hocuspocus: BrainLifecycleOptions['hocuspocus'],
  sessions: BrainLifecycleOptions['sessionManager'],
  closing: ResidentClosing | undefined,
  names: readonly DocumentPath[],
): Promise<void> {
  if (names.length === 0) return;
  if (closing === undefined) {
    const unbound = [
      ...new Set(
        names.filter((name) => {
          const document = hocuspocus.documents.get(name);
          return (
            document !== undefined &&
            document.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY) === undefined
          );
        }),
      ),
    ];
    if (unbound.length > 0) await closeBrainDocuments(hocuspocus, sessions, unbound);
    return;
  }
  const { lifetimes } = closing;
  const seen = new Set<Document>();
  const targets: CloseTarget[] = [];
  for (const name of names) {
    const document = hocuspocus.documents.get(name);
    if (
      document === undefined ||
      seen.has(document) ||
      !isUnboundResident(lifetimes, document, name)
    )
      continue;
    seen.add(document);
    lifetimes.retire(document);
    targets.push({ kind: 'unbound', name, document });
  }
  if (targets.length === 0) return;
  const release = sessions.holdClosingDocuments(targets.map(({ name }) => name));
  try {
    const blocked = await retireResidents(closing, targets);
    if (blocked.length > 0) throw blockedRetirementError(blocked);
  } finally {
    release();
  }
}

export function brainResidentUnload(
  hocuspocus: BrainLifecycleOptions['hocuspocus'],
  sessions: BrainLifecycleOptions['sessionManager'],
  closing?: ResidentClosing,
): (name: DocumentPath, removal?: ResidentRemoval, removed?: DocLifetime) => Promise<void> {
  if (closing !== undefined)
    return async (name, removal, removed) => {
      if (removal !== undefined && removed === undefined)
        throw new Error(`The removal of ${name} does not carry the exact lifetime it removed`);
      await closeExactResidents(
        hocuspocus,
        sessions,
        closing,
        [{ name, owner: removed }],
        removal && ((document) => markResidentRemoved(document, removal)),
        removal?.status,
      );
    };
  return (name, removal) => {
    const document = hocuspocus.documents.get(name);
    if (document && removal) markResidentRemoved(document, removal);
    return closeBrainDocuments(hocuspocus, sessions, [name]);
  };
}

export function createBrainLifecycle(options: BrainLifecycleOptions) {
  const { docRegistry, hocuspocus, recentlyRemovedDocs, residentClosing, admission } = options;
  return createStoreFileOps(docRegistry, {
    ...(admission === undefined
      ? {}
      : {
          admitRename: (request: RenameAdmissionRequest) =>
            acquireDocumentAdmission(
              admission,
              undefined,
              renameAdmissionKeys(admission, docRegistry, request),
              request.scope === 'doc' &&
                foldCatalogName(request.from) === foldCatalogName(request.to)
                ? 'load'
                : 'mutation',
            ),
        }),
    recentlyRemovedDocs,
    exactCreateNames: options.exactCreateNames,
    ...(options.readOnlySkillNames === undefined
      ? {}
      : { readOnlySkillNames: options.readOnlySkillNames }),
    maxDocBytes: options.maxDocBytes,
    ...(options.findSymlink === undefined ? {} : { findSymlink: options.findSymlink }),
    ...(options.admitContentPath === undefined
      ? {}
      : { admitContentPath: options.admitContentPath }),
    rewriteReferences: options.rewriteReferences,
    linkRenameWindows: options.linkRenameWindows,
    onDocumentsDeleted: options.onDocumentsDeleted,
    tallyReferences: options.tallyReferences,
    renamedAssetsForFolder:
      options.renamedAssetsForFolder ??
      ((from, to) => renamedCatalogAssetsForFolder(() => docRegistry.folderGraph(), from, to)),
    captureAndCloseDocuments:
      options.closeDocuments ??
      ((names, status) =>
        closeBrainDocuments(hocuspocus, options.sessionManager, names, status, residentClosing)),
    closeRemovedDocuments:
      residentClosing &&
      ((names, status, removed) =>
        closeRemovedResidents(
          hocuspocus,
          options.sessionManager,
          residentClosing,
          names,
          status,
          removed,
        )),
    closeUnboundDestinations: (destinations) =>
      closeUnboundResidents(hocuspocus, options.sessionManager, residentClosing, destinations),
    deleteDerivedDocumentsBestEffort: async (names) => {
      const errors: unknown[] = [];
      for (const name of names) {
        try {
          await options.removeDerivedDocument?.(name);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Derived document cleanup failed');
    },
    signalFiles: (entryPaths) => {
      options.signal?.('files', entryPaths && directoryScopeOf(entryPaths));
      for (const channel of CONTENT_DERIVED_CHANNELS) options.signal?.(channel);
    },
    signalComments: () => options.signal?.('comments'),
    signalContent: (documentNames) => {
      const skills = skillBundleScopeOf(documentNames);
      if (skills) options.signal?.('files', skills);
      for (const channel of CONTENT_DERIVED_CHANNELS) options.signal?.(channel);
    },
  });
}

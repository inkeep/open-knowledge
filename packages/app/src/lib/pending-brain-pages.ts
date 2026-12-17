import { foldCase, portableNameKey } from '@inkeep/openknowledge-core/case-fold';
import { isReservedCatalogPath } from '@inkeep/openknowledge-core/constants/cc1';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { fileRouteOfName, isAdmissibleDocumentName } from '@inkeep/openknowledge-core/route-admit';
import {
  type DocumentListEntry,
  DocumentListEntrySchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { isSecretPath } from '@inkeep/openknowledge-core/secret-paths';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { listAccountBoundCopies } from '@/editor/client-persistence';
import {
  draftsInPendingMoves,
  draftsLeftByPendingMoves,
  type PendingDraftScope,
  withPendingDrafts,
} from '@/editor/pending-draft-moves';
import { getBrowserBrainId, getBrowserBrainPrincipal } from './brain-capabilities';
import { getBrainScopeGeneration } from './brain-scope';
import { emitDocumentsChanged } from './documents-events';
import { pageExtensionOf } from './listed-entry';
import { presentedPendingBrain } from './pending-brain-presentation';
import {
  notePageMadeDuringSetup,
  pagesMadeDuringSetup,
  readPendingBrains,
  subscribePendingBrains,
} from './pending-brain-record';
import { cloudAccountRef, cloudBrainStorageScope } from './storage-scope';

export type PendingPageName =
  | { readonly kind: 'page'; readonly documentPath: DocumentPath }
  | {
      readonly kind: 'refused';
      readonly reason: 'invalid' | 'reserved' | 'secret' | 'after-setup';
    };

export type PendingPageClaim =
  | { readonly kind: 'claimed' }
  | { readonly kind: 'taken'; readonly by: string }
  | { readonly kind: 'setup-finished' }
  | { readonly kind: 'project-changed' }
  | { readonly kind: 'unlisted' };

export type PendingPageRenameAdmission =
  | Exclude<PendingPageClaim, { readonly kind: 'claimed' }>
  | { readonly kind: 'admitted' }
  | { readonly kind: 'not-a-draft' };

export type PendingPageDeletionAdmission = Exclude<
  PendingPageRenameAdmission,
  { readonly kind: 'taken' }
>;

type PendingBrainListing =
  | { readonly kind: 'listed'; readonly names: readonly string[] }
  | Extract<PendingPageClaim, { readonly kind: 'setup-finished' | 'project-changed' | 'unlisted' }>;

export function pendingPageDestination(path: string): PendingPageName {
  if (!validateDestinationPath(path).ok) return { kind: 'refused', reason: 'invalid' };
  return pendingPageName(path);
}

export function pendingPageName(path: string): PendingPageName {
  if (!isAdmissibleDocumentName(path)) return { kind: 'refused', reason: 'invalid' };
  if (isReservedCatalogPath(path)) return { kind: 'refused', reason: 'reserved' };
  if (
    path.includes('/') ||
    pageExtensionOf(path).toLowerCase() !== '.md' ||
    fileRouteOfName(path) !== 'page'
  )
    return { kind: 'refused', reason: 'after-setup' };
  if (isSecretPath(path)) return { kind: 'refused', reason: 'secret' };
  return { kind: 'page', documentPath: DocumentPathSchema.parse(path) };
}

async function storedPages(brainId: string): Promise<readonly string[]> {
  const scope = pendingDraftScope(brainId);
  if (scope === null)
    throw new Error('No account is bound, so the pages kept on this device cannot be listed');
  const left = draftsLeftByPendingMoves(scope);
  return (await listAccountBoundCopies(scope.storageScope, scope.accountId)).flatMap(
    ({ documentPath }) =>
      pendingPageName(documentPath).kind === 'page' && !left.has(documentPath)
        ? [documentPath]
        : [],
  );
}

function madeDuringSetup(brainId: string): readonly string[] {
  const scope = pendingDraftScope(brainId);
  return scope === null ? [] : pagesMadeDuringSetup(scope.accountId, brainId);
}

async function pendingBrainPages(brainId: string): Promise<readonly string[]> {
  const stored = await storedPages(brainId);
  return [...new Set([...madeDuringSetup(brainId), ...stored])].sort();
}

export async function pendingBrainListEntries(
  brainId: string,
): Promise<readonly DocumentListEntry[]> {
  return (await pendingBrainPages(brainId)).map((path) =>
    DocumentListEntrySchema.parse({
      kind: 'document',
      documentPath: path,
      path,
      docExt: pageExtensionOf(path),
    }),
  );
}

export async function pagesCarriedFromSetup(): Promise<readonly DocumentListEntry[]> {
  const brainId = getBrowserBrainId();
  const accountId = getBrowserBrainPrincipal()?.id;
  if (brainId === null || accountId === undefined || presentedPendingBrain() !== null) return [];
  const writingAwaitsServer = readPendingBrains(accountId).some(
    (record) => record.brainId === brainId && record.phase !== 'failed',
  );
  if (!writingAwaitsServer) return [];
  try {
    return await pendingBrainListEntries(brainId);
  } catch (error) {
    console.warn('[pending-brain] the pages written during setup could not be listed', error);
    return [];
  }
}

export function withPagesCarriedFromSetup<Entry extends { readonly kind: string }>(
  listed: readonly Entry[],
  carried: readonly Entry[],
  documentPathOf: (entry: Entry) => string | null,
): readonly Entry[] {
  if (carried.length === 0) return listed;
  const listedKeys = new Set(
    listed.flatMap((entry) => {
      const documentPath = documentPathOf(entry);
      return documentPath === null ? [] : [foldCase(documentPath)];
    }),
  );
  const missing = carried.filter((entry) => {
    const documentPath = documentPathOf(entry);
    return documentPath !== null && !listedKeys.has(foldCase(documentPath));
  });
  return missing.length === 0 ? listed : [...listed, ...missing];
}

async function listPendingBrainNames(
  brainId: string,
  generation: number,
): Promise<PendingBrainListing> {
  if (generation !== getBrainScopeGeneration()) return { kind: 'project-changed' };
  const stored = await storedPages(brainId).then(
    (names) => ({ listed: true, names }) as const,
    (error: unknown) => ({ listed: false, error }) as const,
  );
  if (generation !== getBrainScopeGeneration()) return { kind: 'project-changed' };
  const presented = presentedPendingBrain();
  if (presented === null) return { kind: 'setup-finished' };
  if (presented !== brainId) return { kind: 'project-changed' };
  if (!stored.listed) {
    console.warn('[pending-brain] the pages kept on this device could not be listed', stored.error);
    return { kind: 'unlisted' };
  }
  return { kind: 'listed', names: [...madeDuringSetup(brainId), ...stored.names] };
}

async function admitPendingBrainName(
  brainId: string,
  documentPath: string,
  replacing: string | null,
  generation: number,
): Promise<PendingPageRenameAdmission> {
  const listing = await listPendingBrainNames(brainId, generation);
  if (listing.kind !== 'listed') return listing;
  const listed = listing.names;
  if (replacing !== null && !listed.includes(replacing)) return { kind: 'not-a-draft' };
  const scope = pendingDraftScope(brainId);
  const moving = scope === null ? [] : [...draftsInPendingMoves(scope)];
  const key = portableNameKey(documentPath);
  const by = [...listed, ...moving].find(
    (name) => name !== replacing && portableNameKey(name) === key,
  );
  if (by !== undefined) return { kind: 'taken', by };
  return { kind: 'admitted' };
}

export function pendingDraftScope(brainId: string): PendingDraftScope | null {
  const accountId = getBrowserBrainPrincipal()?.id;
  return accountId === undefined
    ? null
    : { accountId, storageScope: cloudBrainStorageScope(cloudAccountRef(accountId), brainId) };
}

export async function claimPendingBrainPage(
  brainId: string,
  documentPath: string,
): Promise<PendingPageClaim> {
  const scope = pendingDraftScope(brainId);
  if (scope === null) return { kind: 'unlisted' };
  const generation = getBrainScopeGeneration();
  return withPendingDrafts(scope, async (): Promise<PendingPageClaim> => {
    const admission = await admitPendingBrainName(brainId, documentPath, null, generation);
    switch (admission.kind) {
      case 'admitted':
        if (generation !== getBrainScopeGeneration()) return { kind: 'project-changed' };
        notePageMadeDuringSetup(scope.accountId, brainId, documentPath);
        if (pagesMadeDuringSetup(scope.accountId, brainId).includes(documentPath))
          return { kind: 'claimed' };
        console.warn('[pending-brain] the pending record did not keep a page made during setup', {
          brainId,
          documentPath,
          recordPhase:
            readPendingBrains(scope.accountId).find((record) => record.brainId === brainId)
              ?.phase ?? null,
        });
        return { kind: 'unlisted' };
      case 'not-a-draft':
        return { kind: 'unlisted' };
      default:
        return admission;
    }
  });
}

export function admitPendingBrainRename(
  brainId: string,
  fromDocumentPath: string,
  toDocumentPath: string,
  generation: number,
): Promise<PendingPageRenameAdmission> {
  return admitPendingBrainName(brainId, toDocumentPath, fromDocumentPath, generation);
}

export async function admitPendingBrainDeletion(
  brainId: string,
  documentPath: string,
  generation: number,
): Promise<PendingPageDeletionAdmission> {
  const listing = await listPendingBrainNames(brainId, generation);
  if (listing.kind !== 'listed') return listing;
  if (!listing.names.includes(documentPath)) return { kind: 'not-a-draft' };
  return { kind: 'admitted' };
}

function pagesMadeDuringSetupHere(): string {
  const brainId = getBrowserBrainId();
  return brainId === null ? '[]' : JSON.stringify(madeDuringSetup(brainId));
}

export function followPagesMadeDuringSetup(): () => void {
  let followed: string | null = null;
  return subscribePendingBrains(() => {
    const pages = pagesMadeDuringSetupHere();
    if (pages === followed) return;
    followed = pages;
    emitDocumentsChanged(['files']);
  });
}

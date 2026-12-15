import { foldCase } from '@inkeep/openknowledge-core/case-fold';
import type { DocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { hasTextDocumentExtension } from '@inkeep/openknowledge-core/constants/upload';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';
import { currentRoute, pushRoute } from './app-route';
import { assetFileName } from './asset-file-name';
import { getBrainScopeGeneration } from './brain-scope';
import { cloudCreateOfflineCopy, isCloudBrain } from './cloud-connection-copy';
import { type CreatePageError, createPageRequest } from './create-page-request';
import { filePathToDocName, hashFromDocPath, urlHasLeftScopedBrain } from './doc-hash';
import { documentPathOf } from './document-paths';
import { emitDocumentsChanged } from './documents-events';
import { resolveErrorMessage } from './error-state';
import {
  forgetAwaitedListedAddress,
  stillAwaits,
  writeAddressOnceListed,
} from './followed-rename-address';
import { showUnconfirmedChange } from './unconfirmed-change-toast';
import {
  showWorkspaceStorageRefusal,
  workspaceStorageRefusalMessage,
} from './workspace-storage-refusal';

export function createPageErrorMessage(error: CreatePageError): string {
  switch (error.kind) {
    case 'http': {
      if (error.outOfStorage === true) return workspaceStorageRefusalMessage('documentStorage');
      const status = error.status;
      return error.title ?? t`Server error (HTTP ${status})`;
    }
    case 'unconfirmed':
      return t`Your page may already be created. Check Files before trying again.`;
    case 'network':
      return isCloudBrain() ? cloudCreateOfflineCopy() : t`Network error — please try again`;
  }
}

export class CreatePageFailure extends Error {
  readonly error: CreatePageError;

  constructor(error: CreatePageError) {
    super(createPageErrorMessage(error));
    this.name = 'CreatePageFailure';
    this.error = error;
  }
}

export function showCreatePageError(error: CreatePageError): void {
  if (error.kind === 'unconfirmed') showUnconfirmedChange(createPageErrorMessage(error));
  else if (error.kind === 'http' && error.outOfStorage === true)
    showWorkspaceStorageRefusal('documentStorage');
  else
    toast.show({
      title:
        (error.kind === 'http' ? error.noticeTitle : undefined) ?? createPageErrorMessage(error),
      tone: 'error',
    });
}

export function showCreatePageFailure(err: unknown): void {
  if (
    err instanceof CreatePageFailure &&
    err.error.kind === 'http' &&
    err.error.outOfStorage === true
  ) {
    showWorkspaceStorageRefusal('documentStorage');
    return;
  }
  toast.show({
    title:
      (err instanceof CreatePageFailure && err.error.kind === 'http'
        ? err.error.noticeTitle
        : undefined) ?? resolveErrorMessage(err, t`Failed to create page`),
    tone: 'error',
    lifetime: { kind: 'until-closed' },
  });
}

export type AddCreatedPage = (
  docName: string,
  docExt: undefined,
  path: DocumentPath | undefined,
) => void;

export function createdPagePath(
  docName: string,
  requestedPath: DocumentPath,
): DocumentPath | undefined {
  if (filePathToDocName(requestedPath) !== docName) return undefined;
  const suffix = requestedPath.slice(docName.length);
  return suffix === suffix.toLowerCase() ? requestedPath : undefined;
}

export function whenCreatedPagePath(
  docName: string,
  requestedPath: DocumentPath,
  stillWanted: () => boolean,
  onPath: (path: DocumentPath) => void,
): void {
  const path = createdPagePath(docName, requestedPath);
  if (path !== undefined) {
    onPath(path);
    return;
  }
  const awaited = writeAddressOnceListed(
    docName,
    (index) => index.pathOf(docName) ?? null,
    onPath,
    stillWanted,
  );
  if (awaited === null) return;
  void documentPathOf(docName).catch(() => {
    if (!stillAwaits(awaited)) return;
    forgetAwaitedListedAddress();
    const fileName = assetFileName(requestedPath);
    toast.show({ title: t`Couldn't open ${fileName}.`, tone: 'error', scope: 'brain' });
  });
}

export function registerCreatedPage(
  docName: string,
  requestedPath: DocumentPath,
  addPage: AddCreatedPage,
): void {
  addPage(docName, undefined, createdPagePath(docName, requestedPath));
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
}

export interface CreatePageSeed {
  initialDir: string;
  suggestedName: string;
}

export function createdFileName(typed: string, pageExtension: DocExtension = '.md'): string {
  const name = typed.trim();
  if (/\.(md|mdx)$/i.test(name) || hasTextDocumentExtension(name)) return name;
  return `${name}${pageExtension}`;
}

export function createPagePathFromSeed(seed: CreatePageSeed): string {
  const dir = seed.initialDir.trim().replace(/^\/+|\/+$/g, '');
  const fileName = createdFileName(seed.suggestedName);
  return dir ? `${dir}/${fileName}` : fileName;
}

export async function createPageFromSeedAndUpdate(
  seed: CreatePageSeed,
  options: {
    addPage: AddCreatedPage;
    onCreated?: (docName: string, requestedPath: DocumentPath) => void;
  },
): Promise<{ docName: string; requestedPath: DocumentPath }> {
  const requestedPath = storedDocumentPath(createPagePathFromSeed(seed));
  const result = await createPageRequest({ path: requestedPath });
  if (!result.ok) throw new CreatePageFailure(result.error);
  const { docName } = result;
  registerCreatedPage(docName, requestedPath, options.addPage);
  options.onCreated?.(docName, requestedPath);
  return { docName, requestedPath };
}

function createLeftScope(createStartedInScopeGeneration: number): boolean {
  return getBrainScopeGeneration() !== createStartedInScopeGeneration || urlHasLeftScopedBrain();
}

export function writeCreatedPageHash(
  docName: string,
  requestedPath: DocumentPath,
  createStartedInScopeGeneration: number,
): boolean {
  if (createLeftScope(createStartedInScopeGeneration)) return false;
  const routeWhenCreated = currentRoute();
  whenCreatedPagePath(
    docName,
    requestedPath,
    () =>
      currentRoute() === routeWhenCreated &&
      getBrainScopeGeneration() === createStartedInScopeGeneration,
    (path) => pushRoute(hashFromDocPath(path)),
  );
  return true;
}

export function openCreatedPage(
  docName: string,
  requestedPath: DocumentPath,
  addPage: AddCreatedPage,
  createStartedInScopeGeneration: number,
) {
  if (createLeftScope(createStartedInScopeGeneration)) return;
  const path = createdPagePath(docName, requestedPath);
  if (path !== undefined) pushRoute(hashFromDocPath(path));
  registerCreatedPage(docName, requestedPath, addPage);
  if (path === undefined) {
    writeCreatedPageHash(docName, requestedPath, createStartedInScopeGeneration);
  }
}

function nameKey(name: string): string {
  return foldCase(name).normalize('NFC');
}

export function nextFreeName(
  takenNames: Iterable<string>,
  candidate: (attempt: number) => string,
): string {
  const taken = new Set([...takenNames].map(nameKey));
  for (let attempt = 1; ; attempt++) {
    const name = candidate(attempt);
    if (!taken.has(nameKey(name))) return name;
  }
}

export function nextUntitledDocName(dir: string, takenDocNames: ReadonlySet<string>): string {
  const prefix = dir ? `${dir}/` : '';
  return nextFreeName(
    takenDocNames,
    (attempt) => `${prefix}untitled${attempt === 1 ? '' : `-${attempt}`}`,
  );
}

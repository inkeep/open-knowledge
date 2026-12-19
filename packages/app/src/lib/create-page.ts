import { foldCase } from '@inkeep/openknowledge-core/case-fold';
import {
  type DocExtension,
  docExtensionOf,
  wikiLinkStem,
} from '@inkeep/openknowledge-core/constants/doc-extensions';
import { hasTextDocumentExtension } from '@inkeep/openknowledge-core/constants/upload';
import { type DocumentPath, newPagePath } from '@inkeep/openknowledge-core/document-path';
import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';
import { pushRoute } from './app-route';
import { getBrainScopeGeneration } from './brain-scope';
import { cloudCreateOfflineCopy, isCloudBrain } from './cloud-connection-copy';
import { type CreatePageError, createPageRequest } from './create-page-request';
import { hashFromDocPath, urlHasLeftScopedBrain } from './doc-hash';
import { emitDocumentsChanged } from './documents-events';
import { resolveErrorMessage } from './error-state';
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

export type AddCreatedPage = (path: DocumentPath) => void;

export function registerCreatedPage(path: DocumentPath, addPage: AddCreatedPage): void {
  addPage(path);
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
}

export interface CreatePageSeed {
  initialDir: string;
  suggestedName: string;
}

// oxlint-disable-next-line ok/no-document-name-guess -- the default extension for a page a person names while creating it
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
    onCreated?: (path: DocumentPath) => void;
  },
): Promise<{ path: DocumentPath }> {
  const result = await createPageRequest({ path: createPagePathFromSeed(seed) });
  if (!result.ok) throw new CreatePageFailure(result.error);
  const { path } = result;
  registerCreatedPage(path, options.addPage);
  options.onCreated?.(path);
  return { path };
}

function createLeftScope(createStartedInScopeGeneration: number): boolean {
  return getBrainScopeGeneration() !== createStartedInScopeGeneration || urlHasLeftScopedBrain();
}

export function writeCreatedPageHash(
  path: DocumentPath,
  createStartedInScopeGeneration: number,
): boolean {
  if (createLeftScope(createStartedInScopeGeneration)) return false;
  pushRoute(hashFromDocPath(path));
  return true;
}

export function openCreatedPage(
  path: DocumentPath,
  addPage: AddCreatedPage,
  createStartedInScopeGeneration: number,
) {
  if (!writeCreatedPageHash(path, createStartedInScopeGeneration)) return;
  registerCreatedPage(path, addPage);
}

function nameKey(name: string): string {
  return foldCase(name).normalize('NFC');
}

export function nextFreeName<Name extends string>(
  takenNames: Iterable<string>,
  candidate: (attempt: number) => Name,
): Name {
  const taken = new Set([...takenNames].map(nameKey));
  for (let attempt = 1; ; attempt++) {
    const name = candidate(attempt);
    if (!taken.has(nameKey(name))) return name;
  }
}

export function nextFreePagePath(
  dir: string,
  takenPaths: ReadonlySet<string>,
  fileName: string = newPagePath('untitled'),
): DocumentPath {
  const prefix = dir ? `${dir}/` : '';
  const extension = docExtensionOf(fileName);
  const base = wikiLinkStem(fileName);
  const stem = nextFreeName(
    [...takenPaths].map(wikiLinkStem),
    (attempt) => `${prefix}${base}${attempt === 1 ? '' : `-${attempt}`}`,
  );
  return newPagePath(stem, extension === '' ? undefined : extension);
}

export function nextUntitledPagePath(dir: string, takenPaths: ReadonlySet<string>): DocumentPath {
  return nextFreePagePath(dir, takenPaths);
}

import type { beforeSyncPayload } from '@hocuspocus/server';
import { isManagedArtifactDocName, isReservedBrainStatePath } from '@inkeep/openknowledge-core';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import {
  type DocumentKindFacts,
  isEditableTextDoc,
  isExcalidrawDoc,
  isManagedArtifactDoc,
  isMermaidDoc,
  isSystemDoc,
} from '../cc1-broadcast.ts';
import type { ContentFilter } from '../content-filter.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import { namesDocumentLineage } from '../doc-lineage-guard.ts';
import type { RuntimeLogger } from '../runtime-logger.ts';
import {
  type DocCreateRefusal,
  type DocName,
  type SocketEditWriter,
  UnregisteredDocumentEditError,
} from './providers.ts';

export interface FirstEdit {
  readonly documentName: DocName;
  readonly writer: SocketEditWriter;
  readonly connection?: object;
  readonly authority?: BrainActionAuthority;
}

type FirstEditPageRefusal =
  | 'invalid-path'
  | 'outside-content'
  | 'reserved-name'
  | 'reserved-path'
  | 'outside-scope';

type FirstEditCreateRefusal =
  | 'unavailable'
  | FirstEditPageRefusal
  | Exclude<DocCreateRefusal, 'duplicate'>
  | 'case-clash';

type FirstEditRefusal =
  | FirstEditCreateRefusal
  | 'read-only'
  | 'foreign-lineage'
  | 'still-unregistered';

export type FirstEditCreateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: FirstEditCreateRefusal };

const foreignLineageRefusals = new WeakSet<UnregisteredDocumentEditError>();

export function isForeignLineageRefusal(error: unknown): boolean {
  return error instanceof UnregisteredDocumentEditError && foreignLineageRefusals.has(error);
}

const FIRST_EDIT_VIEW_CONTEXT_KEY = 'okFirstEditView';

export function firstEditViewContext(): Record<string, true> {
  return { [FIRST_EDIT_VIEW_CONTEXT_KEY]: true };
}

export function isFirstEditView(context: unknown): boolean {
  return (
    typeof context === 'object' &&
    context !== null &&
    (context as Record<string, unknown>)[FIRST_EDIT_VIEW_CONTEXT_KEY] === true
  );
}

export function reservedPageNameRefusal(
  filePath: string,
  docName: string,
): 'reserved-name' | 'reserved-path' | undefined {
  if (isSystemDoc(docName)) return 'reserved-name';
  if (isReservedBrainStatePath(filePath) || isManagedArtifactDocName(docName))
    return 'reserved-path';
  return undefined;
}

export function pageInScope(
  filter: Pick<ContentFilter, 'isExcluded' | 'isDirExcluded'>,
  docName: string,
): boolean {
  if (filter.isExcluded(`${docName}.md`)) return false;
  const segments = docName.split('/');
  for (let depth = 1; depth < segments.length; depth++)
    if (filter.isDirExcluded(segments.slice(0, depth).join('/'))) return false;
  return true;
}

export function isPageDocumentName(docExtensions: DocumentKindFacts, name: string): boolean {
  return !(
    isManagedArtifactDoc(name) ||
    isMermaidDoc(name) ||
    isExcalidrawDoc(name) ||
    isEditableTextDoc(docExtensions, name) ||
    isSupportedDocFile(name)
  );
}

export function createPagesOnFirstEdit(
  beforeSync: (payload: beforeSyncPayload) => Promise<unknown> | undefined,
  createOnFirstEdit: (edit: FirstEdit) => Promise<FirstEditCreateResult>,
  log: Pick<RuntimeLogger, 'error' | 'warn'>,
): (payload: beforeSyncPayload) => Promise<unknown> {
  const creating = new Map<DocName, Promise<FirstEditCreateResult>>();
  const createOnce = (edit: FirstEdit): Promise<FirstEditCreateResult> => {
    let pending = creating.get(edit.documentName);
    if (!pending) {
      pending = createOnFirstEdit(edit)
        .catch((err: unknown) => {
          log.error(
            { err, documentName: edit.documentName },
            'creating a page on its first edit failed',
          );
          throw err;
        })
        .finally(() => creating.delete(edit.documentName));
      creating.set(edit.documentName, pending);
    }
    return pending;
  };
  const refuse = (
    documentName: DocName,
    reason: FirstEditRefusal,
    error: UnregisteredDocumentEditError,
  ): never => {
    log.warn({ documentName, reason }, 'refused to create a page on its first edit');
    throw error;
  };
  return async (payload) => {
    try {
      return await beforeSync(payload);
    } catch (error) {
      if (
        !(error instanceof UnregisteredDocumentEditError) ||
        error.documentName !== payload.documentName
      )
        throw error;
      const { documentName } = payload;
      if (payload.connection.readOnly) return refuse(documentName, 'read-only', error);
      if (namesDocumentLineage(payload.payload)) {
        foreignLineageRefusals.add(error);
        return refuse(documentName, 'foreign-lineage', error);
      }
      const created = await createOnce({
        documentName,
        writer: error.writer,
        connection: payload.connection,
        authority: error.authority,
      });
      if (!created.ok) return refuse(documentName, created.reason, error);
      try {
        return await beforeSync(payload);
      } catch (retryError) {
        if (
          retryError instanceof UnregisteredDocumentEditError &&
          retryError.documentName === documentName
        )
          return refuse(documentName, 'still-unregistered', retryError);
        throw retryError;
      }
    }
  };
}

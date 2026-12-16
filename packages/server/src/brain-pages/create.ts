import { textFileYieldsToPageSibling } from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { RawWriterId } from '../agent-id.ts';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import { catalogRouteScope, createsStoredFile, routedCreatePath } from '../brain-create-route.ts';
import {
  admittedCreatePath,
  admittedFolderName,
  admittedNewPath,
  checkDestination,
  linkedParentPath,
  refusedDestination,
} from '../brain-document-name.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import type { BoundFolderIdentity } from '../folder-sync/admission.ts';
import {
  createPageOverTextSibling,
  overTextSibling,
  takenFromTextSibling,
  textSiblingReleaseOf,
} from '../page-create-over-text-sibling.ts';
import { getLogger } from '../runtime-logger.ts';
import { secretPathProblem } from '../secret-path-refusal.ts';
import type { DocRegistry } from '../storage/providers.ts';
import { type PageWrite, recordPageCreator, textSiblingTakeover } from './context.ts';
import { createStoredFile, type ImportedFileUpload } from './import.ts';
import { nameCollision, parentFolderCollision, unavailable } from './problems.ts';

const log = getLogger('brain-pages');

export async function createBrainFolder(
  { application, attribution, actionAccess }: PageWrite,
  path: string,
): Promise<{ path: string }> {
  const authority = await actionAccess?.require();
  checkDestination(path, 'folder');
  const name = admittedFolderName(linkedParentPath(application.docRegistry, path));
  if (name !== path) checkDestination(name, 'folder');
  const result = await application.createFolder?.({ path: name, attribution, authority });
  if (!result) throw unavailable('Folder creation');
  if (result.ok) return { path: name };
  if (result.reason === 'invalid-name') throw refusedDestination(name, 'folder');
  if (result.reason === 'case-clash') throw caseClashProblem(name, result.clashesWith);
  if (result.reason === 'asset-collision') throw nameCollision(name);
  if (result.reason === 'secret-path') throw secretPathProblem(name);
  throw result.reason === 'duplicate'
    ? operationProblem(409, 'doc-already-exists', `A folder named ${name} already exists.`)
    : operationProblem(400, 'reserved-doc-name', `${name} is a reserved name.`);
}

interface PageInput {
  readonly path: string;
  readonly content?: string;
  readonly boundFolder?: BoundFolderIdentity;
  readonly suppliedWriterId?: RawWriterId;
}

export async function createBrainDocument(
  write: PageWrite,
  input: PageInput & { readonly content: string },
): Promise<{ docName: DocumentPath }> {
  const authority = await write.actionAccess?.require();
  const path = routedCreatePath(input.path, write.application.readOnlySkillNames);
  const { content, ...target } = input;
  return createDocumentAt(
    write,
    content === '' && isSupportedDocFile(path) ? target : input,
    path,
    authority,
  );
}

function sameStemCollision(
  registry: Pick<DocRegistry, 'stemHolder' | 'pathForId'>,
  requested: string,
): string {
  const holder = registry.stemHolder?.(requested);
  const stored = (holder === undefined ? undefined : registry.pathForId(holder)) ?? requested;
  return `A document stored as '${stored}' already exists under a different file extension.`;
}

export async function createBrainPage(
  write: PageWrite,
  input: PageInput,
  uploadFile?: ImportedFileUpload,
): Promise<{ docName: DocumentPath }> {
  const { application, actionAccess } = write;
  const authority = await actionAccess?.require();
  const { content } = input;
  const routeScope = catalogRouteScope(application.docRegistry);
  if (uploadFile && textFileYieldsToPageSibling(input.path, routeScope.pageExists))
    throw operationProblem(
      409,
      'doc-already-exists',
      sameStemCollision(application.docRegistry, input.path),
    );
  if (uploadFile && createsStoredFile(input.path, content ?? '', routeScope)) {
    const created = await createStoredFile(
      write,
      authority,
      admittedNewPath(input.path, application.readOnlySkillNames),
      uploadFile,
      new TextEncoder().encode(content ?? ''),
    );
    return { docName: storedDocumentPath(created.path) };
  }
  const path = uploadFile
    ? routedCreatePath(input.path, application.readOnlySkillNames)
    : admittedCreatePath(input.path, application.readOnlySkillNames);
  return createDocumentAt(write, input, path, authority);
}

async function createDocumentAt(
  write: PageWrite,
  input: PageInput,
  requested: DocumentPath,
  authority: BrainActionAuthority | undefined,
): Promise<{ docName: DocumentPath }> {
  const { application, attribution } = write;
  const { content } = input;
  const { createDocument, createDocumentWithContent, releaseTextSibling } = application;
  const createPage =
    content !== undefined
      ? createDocumentWithContent &&
        ((path: DocumentPath) => createDocumentWithContent(path, attribution, content, authority))
      : createDocument && ((path: DocumentPath) => createDocument(path, attribution, authority));
  if (!createPage) throw unavailable('Document creation');
  const create =
    releaseTextSibling === undefined
      ? createPage
      : createPageOverTextSibling(createPage, textSiblingReleaseOf(releaseTextSibling));
  const takeover = textSiblingTakeover(write);
  const result = await overTextSibling(
    () => create(requested),
    async () =>
      takenFromTextSibling(
        await takeover({ kind: 'create', path: requested, content: content ?? '' }),
      ),
  );
  if (result.ok) {
    const path = 'path' in result ? result.path : requested;
    recordPageCreator(application, path, content, input.suppliedWriterId);
    if (input.boundFolder !== undefined) {
      // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- sets the bit only with the bound folder identity boundFolderIdentityOf minted
      const marked = await application.docRegistry.setExecutable?.({
        name: path,
        executable: true,
        boundFolder: input.boundFolder,
        authority,
      });
      if (marked?.ok && marked.changed)
        log.info(
          {
            event: 'document.executable.changed',
            principalId: attribution.onBehalfOf ?? attribution.actor,
            bindingId: input.boundFolder.bindingId,
            docName: marked.name,
            executable: true,
          },
          'A bound folder created a document executable',
        );
    }
    return { docName: path };
  }
  switch (result.reason) {
    case 'case-clash':
      throw caseClashProblem(requested, result.clashesWith);
    case 'secret-path':
      throw secretPathProblem(requested);
    case 'parent-collision':
      throw parentFolderCollision();
    case 'asset-collision':
      throw nameCollision(input.path);
    case 'duplicate':
      throw operationProblem(409, 'doc-already-exists', 'File already exists.');
    case 'name-collision':
      throw operationProblem(
        409,
        'doc-already-exists',
        sameStemCollision(application.docRegistry, requested),
      );
    case 'invalid-name':
      throw refusedDestination(requested);
    case 'reserved-name':
      throw operationProblem(
        400,
        'reserved-doc-name',
        `'${requested}' is a reserved document name.`,
      );
  }
}

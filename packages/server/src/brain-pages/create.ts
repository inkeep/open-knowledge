import { textFileYieldsToPageSibling } from '@inkeep/openknowledge-core';
import type { RawWriterId } from '../agent-id.ts';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import { catalogRouteScope, createsStoredFile, routedCreateSuffix } from '../brain-create-route.ts';
import {
  admittedCreateName,
  admittedFolderName,
  createSuffix,
  linkedParentPath,
} from '../brain-document-name.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import type { BoundFolderIdentity } from '../folder-sync/admission.ts';
import {
  createPageOverTextSibling,
  overTextSibling,
  takenFromTextSibling,
  textSiblingReleaseOf,
} from '../page-create-over-text-sibling.ts';
import { getLogger } from '../runtime-logger.ts';
import { secretPathProblem } from '../secret-path-refusal.ts';
import type { DocFileSuffix } from '../storage/providers.ts';
import { type PageWrite, recordPageCreator, textSiblingTakeover } from './context.ts';
import { createStoredFile, type ImportedFileUpload } from './import.ts';
import { nameCollision, parentFolderCollision, unavailable } from './problems.ts';

const log = getLogger('brain-pages');

export async function createBrainFolder(
  { application, attribution, actionAccess }: PageWrite,
  path: string,
): Promise<{ path: string }> {
  const authority = await actionAccess?.require();
  const name = admittedFolderName(linkedParentPath(application.docRegistry, path));
  const result = await application.createFolder?.({ name, attribution, authority });
  if (!result) throw unavailable('Folder creation');
  if (result.ok) return { path: name };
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
): Promise<{ docName: string }> {
  const authority = await write.actionAccess?.require();
  const name = admittedCreateName(input.path, write.application.readOnlySkillNames);
  const suffix = routedCreateSuffix(input.path, name);
  const { content, ...target } = input;
  return createDocumentAt(
    write,
    content === '' && suffix !== '' ? target : input,
    name,
    suffix,
    authority,
  );
}

export async function createBrainPage(
  write: PageWrite,
  input: PageInput,
  uploadFile?: ImportedFileUpload,
): Promise<{ docName: string }> {
  const { application, actionAccess } = write;
  const authority = await actionAccess?.require();
  const name = admittedCreateName(input.path, application.readOnlySkillNames);
  const { content } = input;
  const routeScope = catalogRouteScope(application.docRegistry);
  if (uploadFile && textFileYieldsToPageSibling(input.path, routeScope.pageExists))
    throw operationProblem(
      409,
      'doc-already-exists',
      `A document stored as '${name}' already exists under a different file extension.`,
    );
  if (uploadFile && createsStoredFile(input.path, content ?? '', routeScope)) {
    const created = await createStoredFile(
      write,
      authority,
      name,
      uploadFile,
      new TextEncoder().encode(content ?? ''),
    );
    return { docName: created.path };
  }
  const suffix = uploadFile ? routedCreateSuffix(input.path, name) : createSuffix(input.path, name);
  return createDocumentAt(write, input, name, suffix, authority);
}

async function createDocumentAt(
  write: PageWrite,
  input: PageInput,
  name: string,
  suffix: DocFileSuffix,
  authority: BrainActionAuthority | undefined,
): Promise<{ docName: string }> {
  const { application, attribution } = write;
  const { content } = input;
  const { createDocument, createDocumentWithContent, releaseTextSibling } = application;
  const createPage =
    content !== undefined
      ? createDocumentWithContent &&
        ((pageName: string, pageSuffix: DocFileSuffix) =>
          createDocumentWithContent(pageName, pageSuffix, attribution, content, authority))
      : createDocument &&
        ((pageName: string, pageSuffix: DocFileSuffix) =>
          createDocument(pageName, pageSuffix, attribution, authority));
  if (!createPage) throw unavailable('Document creation');
  const create =
    releaseTextSibling === undefined
      ? createPage
      : createPageOverTextSibling(createPage, textSiblingReleaseOf(releaseTextSibling));
  const takeover = textSiblingTakeover(write);
  const result = await overTextSibling(
    () => create(name, suffix),
    async () =>
      takenFromTextSibling(
        await takeover({ kind: 'create', path: `${name}${suffix}`, content: content ?? '' }),
      ),
  );
  if (result.ok) {
    recordPageCreator(application, name, content, input.suppliedWriterId);
    if (input.boundFolder !== undefined) {
      // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- sets the bit only with the bound folder identity boundFolderIdentityOf minted
      const marked = await application.docRegistry.setExecutable?.({
        name,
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
    return { docName: name };
  }
  switch (result.reason) {
    case 'case-clash':
      throw caseClashProblem(`${name}${suffix}`, result.clashesWith);
    case 'secret-path':
      throw secretPathProblem(`${name}${suffix}`);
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
        `A document stored as '${name}' already exists under a different file extension.`,
      );
    case 'reserved-name':
      throw operationProblem(400, 'reserved-doc-name', `'${name}' is a reserved document name.`);
  }
}

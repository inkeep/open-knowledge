import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseAgentBodyFields, type RawWriterId } from '../agent-id.ts';
import type { BrainApplication } from '../brain-application.ts';
import { refusedDestination } from '../brain-document-name.ts';
import { StaleEtagError } from '../brain-editing.ts';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import { agentWriteProblem } from '../brain-responses.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import {
  CONCURRENT_OVERWRITE_REFUSED_TYPE,
  ConcurrentOverwriteRefusedError,
} from '../concurrent-overwrite-refused-error.ts';
import { secretPathProblem } from '../secret-path-refusal.ts';
import type { LinkRewriteReport } from '../services/store-rename-references.ts';
import type { DocRegistry, DocRenameRefusal, WriterActor } from '../storage/providers.ts';
import { documentEtag } from '../version-hash.ts';
import type { SkillFolderDeleteOptions, StudioSkillDocuments } from './studio-writes.ts';

export interface StudioWriter {
  readonly actor: string;
  readonly session: string;
  readonly refusalHandler: string;
  readonly onBehalfOf?: string;
  readonly displayName?: string;
  readonly writer?: WriterActor;
  readonly suppliedWriterId?: RawWriterId;
}

function renameRefused(
  reason: Exclude<DocRenameRefusal, 'secret-path'>,
  subject: 'skill folder' | 'skill file',
  to: string,
): BrainOperationError {
  switch (reason) {
    case 'not-found':
      return operationProblem(
        404,
        'document-not-found',
        subject === 'skill folder' ? 'Skill folder not found.' : 'Skill file not found.',
      );
    case 'duplicate':
      return operationProblem(409, 'document-already-exists', `The new ${subject} already exists.`);
    case 'asset-collision':
      return operationProblem(
        409,
        'name-collision',
        `A file already holds the new ${subject}'s name.`,
      );
    case 'invalid-name':
      return refusedDestination(to, subject === 'skill folder' ? 'folder' : 'file');
    case 'reserved-name':
    case 'into-own-subtree':
      return operationProblem(400, 'invalid-request', `The ${subject} cannot move (${reason}).`);
  }
}

export function studioSkillDocuments(
  application: Pick<BrainApplication, 'renameDocuments' | 'deleteDocuments' | 'editDocument'> & {
    readonly docRegistry: Pick<DocRegistry, 'idForPath'>;
  },
  writer: StudioWriter,
): StudioSkillDocuments {
  const agent = {
    ...parseAgentBodyFields(
      writer.displayName === undefined ? {} : { agentName: writer.displayName },
    ),
    suppliedWriterId: writer.suppliedWriterId,
  };
  const attribution = (summary: string) => ({
    actor: writer.actor,
    session: writer.session,
    ...(writer.onBehalfOf === undefined ? {} : { onBehalfOf: writer.onBehalfOf }),
    ...(writer.writer === undefined ? {} : { writer: writer.writer }),
    summary,
  });
  const edit = async (
    kind: 'frontmatter-patch' | 'agent-write-md',
    path: string,
    body: Record<string, unknown>,
    summary: string,
    ifMissing?: () => Error,
    ifMatch?: string,
  ) => {
    await application.editDocument({
      kind,
      documentPath: path,
      body,
      agent,
      actor: writer.actor,
      summary: { kind: 'value', value: summary },
      attribution: attribution(summary),
      refusalHandler: writer.refusalHandler,
      ...(ifMissing && { refuseMissing: ifMissing }),
      ifMatch,
    });
  };
  const rename = async (
    subject: 'skill folder' | 'skill file',
    from: string,
    to: string,
    summary: string,
  ) => {
    const result = await application.renameDocuments?.({
      ...(subject === 'skill file'
        ? { scope: 'doc', from: storedDocumentPath(from), to: storedDocumentPath(to) }
        : { scope: 'subtree', from, to }),
      attribution: attribution(summary),
    });
    if (!result) throw operationProblem(501, 'not-implemented', 'Rename is unavailable.');
    if (!result.ok) {
      if (result.reason === 'case-clash') throw caseClashProblem(to, result.clashesWith);
      if (result.reason === 'secret-path') throw secretPathProblem(to);
      throw renameRefused(result.reason, subject, to);
    }
    return result.links;
  };
  const remove = async (
    subject: 'skill folder' | 'skill file',
    path: string,
    summary: string,
    options: SkillFolderDeleteOptions = {},
  ) => {
    const result = await application.deleteDocuments?.({
      ...(subject === 'skill file'
        ? { scope: 'doc', path: storedDocumentPath(path) }
        : {
            scope: 'subtree',
            path,
            ...(options.expectedId && { expectedId: options.expectedId }),
            ...(options.permanent && { permanent: true }),
            ...(options.includeTrashEntry && { includeTrashEntry: true }),
            ...(options.ifMissing && { requiredDocument: storedDocumentPath(`${path}/SKILL.md`) }),
            ...(options.symlinksToRemove && { symlinksToRemove: options.symlinksToRemove }),
          }),
      attribution: attribution(summary),
    });
    if (!result) throw operationProblem(501, 'not-implemented', 'Delete is unavailable.');
    if (!result.ok && options.ifMissing) throw options.ifMissing();
    return result;
  };
  const byPath = (links: LinkRewriteReport | undefined) =>
    links === undefined
      ? undefined
      : {
          skipped: links.skipped.map(({ documentPath, reason }) => ({
            path: documentPath,
            reason,
          })),
          ...(links.notRewritten === undefined ? {} : { notRewritten: links.notRewritten }),
        };
  return {
    renameFolder: async (from, to, summary) =>
      byPath(await rename('skill folder', from, to, summary)),
    renameFile: async (from, to, summary) => byPath(await rename('skill file', from, to, summary)),
    deleteFolder: (folder, summary, options) => remove('skill folder', folder, summary, options),
    deleteFile: async (path, summary) => (await remove('skill file', path, summary)).ok,
    patchFrontmatter: async (path, patch, summary, listChanges, ifMissing) => {
      try {
        await edit(
          'frontmatter-patch',
          path,
          { patch, ...(listChanges === undefined ? {} : { listChanges }) },
          summary,
          ifMissing,
        );
        return undefined;
      } catch (error) {
        if (
          error instanceof BrainOperationError &&
          error.problem.type === 'urn:openknowledge:error:invalid-frontmatter-patch'
        )
          return error.problem;
        throw error;
      }
    },
    replaceMarkdown: async (path, markdown, summary, condition) => {
      let ifMatch: string | undefined;
      if (condition?.base !== undefined) {
        const id = application.docRegistry.idForPath(storedDocumentPath(path));
        if (id === undefined) throw condition.ifMissing();
        ifMatch = documentEtag(id, condition.base);
      }
      try {
        await edit(
          'agent-write-md',
          path,
          { markdown, position: 'replace' },
          summary,
          condition?.ifMissing,
          ifMatch,
        );
      } catch (error) {
        if (condition?.base === undefined) throw error;
        const problem = agentWriteProblem(
          error instanceof StaleEtagError ? new ConcurrentOverwriteRefusedError(path) : error,
          writer.refusalHandler,
        );
        if (problem?.type !== CONCURRENT_OVERWRITE_REFUSED_TYPE) throw error;
        throw new BrainOperationError(
          {
            ...problem,
            options: {
              ...problem.options,
              detail: 'The skill changed. Read it again before retrying.',
            },
          },
          { cause: error },
        );
      }
    },
  };
}

import { epochMillisToIso } from '@inkeep/openknowledge-core';
import { parseAgentBodyFields, type RawWriterId } from '../agent-id.ts';
import type { BrainApplication } from '../brain-application.ts';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import { type DocExtensions, splitDocFilename } from '../doc-extensions.ts';
import { secretPathProblem } from '../secret-path-refusal.ts';
import type { LinkRewriteReport } from '../services/store-rename-references.ts';
import type { DocMutationScope, DocRenameRefusal, WriterActor } from '../storage/providers.ts';
import type { StudioSkillDocuments } from './studio-writes.ts';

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
) {
  switch (reason) {
    case 'not-found':
      return operationProblem(
        404,
        'doc-not-found',
        subject === 'skill folder' ? 'Skill folder not found.' : 'Skill file not found.',
      );
    case 'duplicate':
      return operationProblem(409, 'doc-already-exists', `The new ${subject} already exists.`);
    case 'asset-collision':
      return operationProblem(
        409,
        'name-collision',
        `A file already holds the new ${subject}'s name.`,
      );
    case 'reserved-name':
    case 'into-own-subtree':
      return operationProblem(400, 'invalid-request', `The ${subject} cannot move (${reason}).`);
  }
}

export function studioSkillDocuments(
  application: Pick<BrainApplication, 'renameDocuments' | 'deleteDocuments' | 'editDocument'>,
  writer: StudioWriter,
  docExtensions: Pick<DocExtensions, 'docNameToRelativePath'>,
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
  ) => {
    await application.editDocument({
      kind,
      docName: splitDocFilename(path).name,
      body,
      agent,
      actor: writer.actor,
      summary: { kind: 'value', value: summary },
      attribution: attribution(summary),
      refusalHandler: writer.refusalHandler,
    });
  };
  const rename = async (
    scope: DocMutationScope,
    from: string,
    to: string,
    summary: string,
    subject: 'skill folder' | 'skill file',
  ) => {
    const target = scope === 'doc' ? splitDocFilename(to) : { name: to, suffix: undefined };
    const result = await application.renameDocuments?.({
      scope,
      from: scope === 'doc' ? splitDocFilename(from).name : from,
      to: target.name,
      ...(target.suffix === undefined ? {} : { suffix: target.suffix }),
      attribution: attribution(summary),
    });
    if (!result) throw operationProblem(501, 'not-implemented', 'Rename is unavailable.');
    if (!result.ok) {
      if (result.reason === 'case-clash') throw caseClashProblem(to, result.clashesWith);
      if (result.reason === 'secret-path') throw secretPathProblem(to);
      throw renameRefused(result.reason, subject);
    }
    return result.links;
  };
  const remove = async (
    scope: DocMutationScope,
    name: string,
    summary: string,
    options: { readonly permanent?: true } = {},
  ) => {
    const result = await application.deleteDocuments?.({
      scope,
      name,
      attribution: attribution(summary),
      ...(options.permanent === true ? { permanent: true } : {}),
    });
    if (!result) throw operationProblem(501, 'not-implemented', 'Delete is unavailable.');
    return result;
  };
  const byPath = (links: LinkRewriteReport | undefined) =>
    links === undefined
      ? undefined
      : {
          skipped: links.skipped.map(({ docName, reason }) => ({
            path: docExtensions.docNameToRelativePath(docName),
            reason,
          })),
          ...(links.notRewritten === undefined ? {} : { notRewritten: links.notRewritten }),
        };
  return {
    renameFolder: async (from, to, summary) =>
      byPath(await rename('subtree', from, to, summary, 'skill folder')),
    renameFile: async (from, to, summary) =>
      byPath(await rename('doc', from, to, summary, 'skill file')),
    deleteFolder: async (folder, summary, options) => {
      const result = await remove('subtree', folder, summary, options);
      return {
        ok: result.ok,
        ...(result.ok && result.trashEntryId !== undefined
          ? {
              trashEntryId: result.trashEntryId,
              ...(result.trashEntryExpiresAt === undefined
                ? {}
                : { trashEntryExpiresAt: epochMillisToIso(result.trashEntryExpiresAt) }),
            }
          : {}),
      };
    },
    deleteFile: async (path, summary) =>
      (await remove('doc', splitDocFilename(path).name, summary)).ok,
    patchFrontmatter: async (path, patch, summary, listChanges) => {
      try {
        await edit(
          'frontmatter-patch',
          path,
          { patch, ...(listChanges === undefined ? {} : { listChanges }) },
          summary,
        );
        return true;
      } catch (error) {
        if (
          listChanges === undefined &&
          error instanceof BrainOperationError &&
          error.problem.type === 'urn:openknowledge:error:invalid-frontmatter-patch'
        )
          return false;
        throw error;
      }
    },
    replaceMarkdown: (path, markdown, summary) =>
      edit('agent-write-md', path, { markdown, position: 'replace' }, summary),
  };
}

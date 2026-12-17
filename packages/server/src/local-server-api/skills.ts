import { managedArtifactScopeOf, type SkillScope } from '@inkeep/openknowledge-core';
import {
  CONNECTION_TYPE_HEADER,
  type ConnectionType,
  resolveConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  type LocalApiHandlerOutputs,
  type LocalApiInputs,
  localApiContract,
} from '@inkeep/openknowledge-core/local-api';
import type { Warnings } from '@inkeep/openknowledge-core/public-api';
import { implement, type ORPCErrorConstructorMap } from '@orpc/server';
import { BrainOperationError } from '../brain-operation-error.ts';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';
import { readListedSkillFile } from '../machine-skill-operations.ts';
import { inboundRequestId } from '../public-api/boundary.ts';
import { requestAgentForWrite } from '../public-api/request-agent-fields.ts';
import { skillNamePage } from '../public-api/skill-list-page.ts';
import { SkillMoveScopeFailure } from '../skill-operation-refusal.ts';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

export interface SkillScopeMove {
  readonly name: string;
  readonly toName?: string;
  readonly fromScope: SkillScope;
  readonly toScope: SkillScope;
  readonly summary?: string;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly requestWriter?: {
    readonly connectionType: ConnectionType | null;
    readonly sessionId: string | null;
    readonly sessionName: string | null;
  };
}

export interface MovedSkill {
  readonly path?: string;
  readonly droppedLocations: string[];
  readonly warnings?: Warnings;
}

export interface LocalSkillsApiDeps {
  editExternal(
    input: LocalApiInputs['skills']['openExternal'],
  ): LocalApiHandlerOutputs['skills']['openExternal'];
  moveScope(input: SkillScopeMove, requestId: string | undefined): Promise<MovedSkill>;
  detected(): Promise<LocalApiHandlerOutputs['skills']['detected']['list']['items'] | undefined>;
}

type MoveScopeErrors = ORPCErrorConstructorMap<
  (typeof localApiContract.skills.moveScope)['~orpc']['errorMap']
>;

const CODE_LIKE = /^[A-Z][A-Z0-9_]*$/;

function moveScopeRefused(errors: MoveScopeErrors, failure: SkillMoveScopeFailure) {
  const { reason, code, detail, ...fields } = failure.data;
  const coded = detail !== undefined && CODE_LIKE.test(detail);
  const message = detail === undefined || coded ? failure.message : `${failure.message} ${detail}`;
  const moved = coded ? { ...fields, detail } : fields;
  const answer = { message, cause: failure };
  if (code !== undefined) return errors[code]({ ...answer, data: moved });
  switch (reason) {
    case 'invalid_request':
      return errors.BAD_REQUEST({ ...answer, data: moved });
    case 'not_found':
      return errors.NOT_FOUND({ ...answer, data: moved });
    case 'reserved_name':
      return errors.RESERVED_DOCUMENT_NAME({ ...answer, data: moved });
    case 'already_exists':
      return errors.DOCUMENT_ALREADY_EXISTS({ ...answer, data: moved });
    case 'conflict':
      return errors.CONCURRENT_OVERWRITE_REFUSED({ ...answer, data: moved });
    default:
      return errors.STORAGE_ERROR({ ...answer, data: moved });
  }
}

export function createLocalSkillsApi(
  deps: Partial<LocalSkillsApiDeps>,
  semantics: LocalCallSemantics,
) {
  const api = implement({ skills: localApiContract.skills })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);
  const { editExternal, moveScope, detected } = deps;

  return {
    skills: {
      ...(detected && {
        detected: {
          list: api.skills.detected.list.handler(async ({ input, errors }) => {
            try {
              const listed = await detected();
              if (listed === undefined) throw errors.NOT_FOUND();
              const byPath = new Map(listed.map((skill) => [skill.path, skill]));
              const { names, nextCursor, totalCount } = skillNamePage(
                'detected',
                byPath.keys(),
                input,
              );
              return {
                items: names.flatMap((path) => byPath.get(path) ?? []),
                nextCursor,
                ...(input.includeTotalCount ? { totalCount } : {}),
              };
            } catch (cause) {
              if (!(cause instanceof BrainOperationError)) throw cause;
              throw errors.BAD_REQUEST({ message: cause.message, cause });
            }
          }),
          files: {
            get: api.skills.detected.files.get.handler(async ({ input, errors }) => {
              const skill = (await detected())?.find((item) => item.path === input.skillPath);
              const file = await readListedSkillFile(
                skill && { dir: skill.path, filePaths: skill.filePaths },
                input.path,
              );
              if (file === undefined) throw errors.NOT_FOUND();
              return file;
            }),
          },
        },
      }),
      ...(editExternal && {
        openExternal: api.skills.openExternal.handler(async ({ input, errors }) => {
          try {
            return editExternal(input);
          } catch (error) {
            if (!(error instanceof BrainOperationRefusal)) throw error;
            const { status, type } = error.failureClass();
            const answer = { message: error.message, cause: error };
            if (type === 'urn:openknowledge:error:excluded-from-brain')
              throw errors.EXCLUDED_FROM_BRAIN(answer);
            if (status === 404) throw errors.NOT_FOUND(answer);
            if (status === 400) throw errors.BAD_REQUEST(answer);
            throw error;
          }
        }),
      }),
      ...(moveScope && {
        moveScope: api.skills.moveScope.handler(async (call) => {
          const { context, errors } = call;
          let input: SkillScopeMove;
          try {
            const { headers } = context.request;
            const { identity, fields } = requestAgentForWrite(context);
            const connectionType = resolveConnectionType({
              client: undefined,
              headers: {
                [CONNECTION_TYPE_HEADER]: headers.get(CONNECTION_TYPE_HEADER) ?? undefined,
              },
            });
            input = {
              ...call.input,
              ...fields,
              requestWriter: {
                connectionType: typeof connectionType === 'string' ? connectionType : null,
                sessionId: identity.kind === 'identified' ? identity.connectionId : null,
                sessionName: identity.kind === 'absent' ? null : (identity.agentName ?? null),
              },
              fromScope: managedArtifactScopeOf(call.input.fromScope),
              toScope: managedArtifactScopeOf(call.input.toScope),
            };
          } catch (error) {
            if (!(error instanceof BrainOperationRefusal) || error.code !== 'BAD_REQUEST')
              throw error;
            throw errors.BAD_REQUEST({ message: error.message, cause: error });
          }
          try {
            const moved = await moveScope(input, inboundRequestId(context.request));
            return {
              path: moved.path ?? null,
              droppedLocations: moved.droppedLocations,
              ...(moved.warnings === undefined ? {} : { warnings: moved.warnings }),
            };
          } catch (error) {
            if (!(error instanceof SkillMoveScopeFailure)) throw error;
            throw moveScopeRefused(errors, error);
          }
        }),
      }),
    },
  };
}

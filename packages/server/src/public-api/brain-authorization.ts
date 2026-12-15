import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  type AgentIdentityHeaderValues,
  type BrainAuthorizationDecision,
  type BrainLimitStatuses,
  causeError,
  getPublicApiMeta,
  parseAgentIdentityHeaderValues,
} from '@inkeep/openknowledge-core/public-api';
import type { DocumentCapabilityInputs } from '@inkeep/openknowledge-core/public-api/capabilities';
import { getOpenAPIMeta } from '@orpc/openapi';
import { type AnyMiddleware, type Context, os, type Router } from '@orpc/server';
import type { BrainPermissionAccess, DocumentRequestAccess } from '../brain-action-authority.ts';
import type { CommentsAuthorityContext, CommentsAuthorityResult } from '../comments/providers.ts';
import { declaredLease } from '../entry-actions.ts';
import type { ResolvedClient, ResolvedPrincipal } from '../identity/principal-resolver.ts';
import { resolveActor, type WriterActor } from '../identity/resolve-actor.ts';
import type { ForwardedCreator } from '../mcp/brain/generated/binding/types.ts';
import { memberAgentAttribution } from './agent-run.ts';
import { guardDeclaredBrainAction } from './brain-action-guard.ts';
import type { DocumentAccessService } from './document-access-service.ts';
import {
  createPublicApiPolicyHandler,
  type PublicApiHandler,
  type PublicApiHandlerOptions,
  withholdCapacityFigures,
} from './handler.ts';
import { invalidAgentIdentity } from './request-agent-fields.ts';

export {
  brainAccess,
  brainOwnership,
} from './brain-ownership.ts';

export const BRAIN_CREDENTIAL_REQUIRED_MESSAGE = 'A project credential is required';

export type AuthorizedBrainContext = Omit<CommentsAuthorityContext, 'actionAccess'> & {
  readonly actionAccess?: BrainPermissionAccess;
};

export type BrainPublicAuthorization =
  | Exclude<CommentsAuthorityResult, { outcome: 'resolved' }>
  | {
      readonly outcome: 'resolved';
      readonly resourceAccess?: DocumentRequestAccess;
      readonly context: AuthorizedBrainContext;
      readonly documentAccessService?: DocumentAccessService;
      readonly principal?: ResolvedPrincipal;
      readonly client?: ResolvedClient;
      readonly writer?: WriterActor;
      readonly creator?: ForwardedCreator;
      readonly getAuthorization?: () => Promise<{
        readonly decision: Extract<BrainAuthorizationDecision, { allowed: true }>;
        readonly workspaceReadOnly: boolean;
        readonly limits: BrainLimitStatuses;
        readonly assertCurrent: () => void;
      }>;
      readonly documentCapabilityInputs?: () => Promise<DocumentCapabilityInputs>;
    };

export type BrainAccessDecisionRead = NonNullable<
  Extract<BrainPublicAuthorization, { outcome: 'resolved' }>['getAuthorization']
>;

export type BrainPublicAuthorizer = (request: Request) => Promise<BrainPublicAuthorization>;

export interface BrainRequestContext {
  readonly request: Request;
  readonly authorize?: BrainPublicAuthorizer;
  readonly documentAccessService?: DocumentAccessService;
  readonly agentIdentity?: AgentIdentityHeaderValues;
}

export interface BrainAuthorizationOptions {
  readonly authorize: BrainPublicAuthorizer;
}

export interface BrainAbandonedWorkOptions {
  readonly timeoutMs?: PublicApiHandlerOptions<BrainRequestContext>['timeoutMs'];
  readonly onAbandoned?: (work: Promise<unknown>, request: Request) => void;
  readonly capacity?: PublicApiHandlerOptions<BrainRequestContext>['capacity'];
}

export function brainHandlerOptions({
  timeoutMs,
  onAbandoned,
  capacity,
}: BrainAbandonedWorkOptions): PublicApiHandlerOptions<BrainRequestContext> {
  return {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(capacity === undefined ? {} : { capacity }),
    ...(onAbandoned === undefined
      ? {}
      : { onAbandoned: (work, context) => onAbandoned(work, context.request) }),
  };
}

export function localBrainAuthorizer(brainId: string): BrainAuthorizationOptions['authorize'] {
  return async () => ({
    outcome: 'resolved',
    context: { workspaceId: brainId, actor: { kind: 'principal', id: 'local' } },
  });
}

export function declaredActor(
  context: AuthorizedBrainContext,
  procedure: Parameters<typeof getPublicApiMeta>[0],
): CommentsAuthorityContext {
  const { actionAccess: permissions, ...actor } = context;
  const lease =
    permissions === undefined
      ? undefined
      : declaredLease(permissions, getPublicApiMeta(procedure)?.permission);
  return lease === undefined ? actor : { ...actor, actionAccess: lease };
}

function onceAsked<T>(read: (() => Promise<T>) | undefined): (() => Promise<T>) | undefined {
  if (read === undefined) return undefined;
  let answer: Promise<T> | undefined;
  return () => {
    answer ??= read();
    return answer;
  };
}

export function brainAuthorization(
  { authorize }: BrainAuthorizationOptions,
  documentOperations: readonly string[] = [],
) {
  return os
    .$context<BrainRequestContext>()
    .errors({ BAD_REQUEST: {}, UNAUTHORIZED: {}, FORBIDDEN: {}, SERVICE_UNAVAILABLE: {} })
    .middleware(async ({ context, next, errors, signal, procedure }) => {
      const authorization = await (context.authorize ?? authorize)(context.request);
      switch (authorization.outcome) {
        case 'anonymous':
        case 'refused':
          throw errors.UNAUTHORIZED({ message: BRAIN_CREDENTIAL_REQUIRED_MESSAGE });
        case 'forbidden':
          throw errors.FORBIDDEN({ message: 'Project access denied' });
        case 'unavailable':
          throw errors.SERVICE_UNAVAILABLE({
            message: 'Project identity unavailable',
            cause: authorization.cause,
          });
        case 'resolved': {
          if (
            authorization.resourceAccess?.scope === 'documents' &&
            !documentOperations.includes(getOpenAPIMeta(procedure)?.operationId ?? '')
          )
            throw errors.FORBIDDEN({ message: 'Project access denied' });
          if (authorization.resourceAccess?.scope === 'documents')
            withholdCapacityFigures(context.request);
          signal?.throwIfAborted();
          const { principal } = authorization;
          const effect = getPublicApiMeta(procedure)?.effect;
          const agentIdentity =
            effect === 'read'
              ? ({ kind: 'absent' } as const)
              : parseAgentIdentityHeaderValues(
                  context.request.headers.get('openknowledge-session-id'),
                  context.request.headers.get('openknowledge-session-name'),
                );
          if (agentIdentity.kind === 'invalid') {
            const invalid = invalidAgentIdentity(agentIdentity.field);
            throw causeError('AGENT_HEADER_INVALID', {
              message: `${invalid.message} ${invalid.detail}`,
              data: { field: agentIdentity.field },
            });
          }
          const resolution =
            authorization.writer === undefined
              ? resolveActor({
                  principalId: authorization.context.actor.id,
                  client: authorization.client,
                  headers: Object.fromEntries(context.request.headers),
                })
              : ({ kind: 'actor', actor: authorization.writer } as const);
          if (resolution.kind === 'refused')
            throw causeError('AGENT_HEADER_INVALID', {
              message: resolution.detail,
              data: { field: CONNECTION_TYPE_HEADER },
            });
          await guardDeclaredBrainAction(procedure, {
            resourceAccess: authorization.resourceAccess,
            getAuthorization: authorization.getAuthorization,
            actionAccess: authorization.context.actionAccess,
          });
          const agent =
            agentIdentity.kind !== 'identified' ||
            agentIdentity.agentName === undefined ||
            effect === 'read' ||
            principal === undefined ||
            authorization.resourceAccess?.documentAccess?.assertAvailable !== undefined
              ? undefined
              : memberAgentAttribution(
                  {
                    principal,
                    ...(authorization.client === undefined ? {} : { client: authorization.client }),
                  },
                  Object.fromEntries(context.request.headers),
                  {
                    connectionId: agentIdentity.connectionId,
                    agentName: agentIdentity.agentName,
                  },
                );
          const resolved = {
            actor: declaredActor(authorization.context, procedure),
            documentCapabilityInputs: onceAsked(authorization.documentCapabilityInputs),
            resourceAccess: authorization.resourceAccess,
            principal,
            client: authorization.client,
            getAuthorization: authorization.getAuthorization,
            documentAccessService: authorization.documentAccessService,
            agentIdentity,
            ...(authorization.creator === undefined
              ? {}
              : { forwardedCreator: authorization.creator }),
            ...(effect === 'read' ? {} : { writer: resolution.actor }),
          };
          if (agent === undefined) return next({ context: resolved });
          return next({ context: { ...resolved, agent } });
        }
      }
    });
}

export function createBrainPublicApiHandler<T extends Context>(
  router: Router<T>,
  authorization: AnyMiddleware,
  options?: Omit<PublicApiHandlerOptions<T>, 'authorization'>,
): PublicApiHandler<T> {
  return createPublicApiPolicyHandler(router, { ...options, authorization });
}

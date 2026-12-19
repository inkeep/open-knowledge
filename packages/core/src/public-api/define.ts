import { type AnySchema, defineMeta, type ErrorMap, oc, ProcedureContract } from '@orpc/contract';
import { type OpenAPIV3_2, openapi } from '@orpc/openapi';
import {
  LOCAL_ENDPOINT_STATE_ERROR_CODES,
  LOCAL_ENDPOINT_STATE_HEADER,
  type LocalEndpointState,
} from '../local-api/endpoint.ts';
import { CONNECTION_TYPE_PARAMETER } from './agent-headers.ts';
import { LOCAL_API_PATH_PREFIX } from './brain-api-mount.ts';
import { BRAIN_ID_PARAMETER } from './brain-identity.ts';
import {
  type CredentialPolicy,
  credentialPolicySecurity,
  type SignedInCredentialPolicy,
} from './credential-policy.ts';
import {
  type DeclaredScope,
  type DeclaresMemberRefusal,
  type DeclaresScope,
  declaredScope,
  isWorkspaceScope,
  scopeCanRefuseMember,
} from './declared-scope.ts';
import {
  checkedDeprecation,
  checkedOperationDeprecation,
  type DeprecationFields,
  deprecationHeaders,
} from './deprecation.ts';
import { PUBLIC_API_ERROR_STATUS_MAP } from './error-codes.ts';
import {
  BRAIN_ACCESS_CAUSES,
  type BrainAccessCauses,
  type BrainServerPath,
  brainAccessCauses,
  type ControlPlaneBrainCauses,
  controlPlaneBrainCauses,
  isBrainServerPath,
} from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { errorWithProblemTypeOnly, type WithProblemTypeOnly } from './errors/type-field.ts';
import { BadRequestDetailsSchema } from './input-validation-issues.ts';
import { type DefaultOrder, describeDefaultOrder } from './list-order.ts';
import type { SortByFields } from './list-sort.ts';
import {
  isLocalContractPermission,
  type PublicApiPermission,
  renderPermissionDescription,
} from './permission.ts';
import {
  InvitationNotFoundSchema,
  type ScopeNotFoundSchema,
  WorkspaceMemberNotFoundSchema,
  WorkspaceNotFoundSchema,
} from './schemas.ts';
import { operationTag } from './tools/index.ts';

export { PUBLIC_API_SECURITY_SCHEME } from './credential-policy.ts';

export const INSTANCE_SECRET_SCHEME = 'OkServerInstanceSecret';
export const LOCAL_ENDPOINT_SECURITY_SCHEME = 'OkLocalCapability';

const LOCAL_ENDPOINT_REFUSALS = {
  '403': {
    description:
      'The desktop background process rejected the request because the app’s origin or capability was invalid. The response has no body or CORS headers.',
  },
  '421': {
    description:
      'The desktop background process rejected the request because the host was invalid. The response has no body or CORS headers.',
  },
  '503': {
    description:
      'The desktop background process is shutting down. The operation did not start. The response has no body.',
  },
} as const;

function hasExplicitUnavailableCause(response: OpenAPIV3_2.ResponseObject): boolean {
  const media = response.content?.['application/json'];
  if (!media || !('schema' in media)) return false;
  const { schema } = media;
  if (!schema || typeof schema !== 'object' || !('oneOf' in schema)) return false;
  const listed = schema.oneOf?.slice(0, -1) ?? [];
  return listed.some(
    (branch) =>
      typeof branch === 'object' &&
      '$ref' in branch &&
      branch.$ref !== '#/components/schemas/ServiceUnavailable',
  );
}

function localEndpointResponses(
  operationId: string,
  responses: OpenAPIV3_2.ResponsesObject,
  states: readonly LocalEndpointState[],
  takesInput: boolean,
): OpenAPIV3_2.ResponsesObject {
  const stateOf = new Map(
    states.map((state) => [
      String(PUBLIC_API_ERROR_STATUS_MAP[LOCAL_ENDPOINT_STATE_ERROR_CODES[state]]),
      state,
    ]),
  );
  for (const [status, state] of stateOf)
    if (!Object.hasOwn(responses, status))
      throw new Error(
        `${operationId} declares the local endpoint state ${state} but its errors define no ${LOCAL_ENDPOINT_STATE_ERROR_CODES[state]} answer`,
      );
  return {
    ...LOCAL_ENDPOINT_REFUSALS,
    ...Object.fromEntries(
      Object.entries(responses).flatMap(([status, response]) => {
        const state = stateOf.get(status);
        if (state !== undefined)
          return [
            [
              status,
              {
                ...response,
                headers: {
                  [LOCAL_ENDPOINT_STATE_HEADER]: {
                    description: 'Background process status for this request.',
                    schema: { type: 'string', const: state },
                  },
                },
              },
            ],
          ];
        if (status === '503' && 'content' in response && hasExplicitUnavailableCause(response))
          return [
            [
              status,
              {
                ...response,
                description:
                  'Service unavailable. An empty response means the desktop background process is shutting down and the operation did not start.',
              },
            ],
          ];
        return status.startsWith('2') ||
          (takesInput && status === '400') ||
          !ROOT_ERROR_STATUSES.has(status)
          ? [[status, response]]
          : [];
      }),
    ),
  };
}

export { LOCAL_API_PATH_PREFIX };

const OPERATION_SUMMARY_MAX_LENGTH = 80;

export { deprecatedUntil } from './deprecation.ts';

function liftDeprecation<T>(parameter: T): T {
  const schema = (parameter as { schema?: { deprecated?: unknown; 'x-sunset'?: unknown } }).schema;
  if (schema?.deprecated !== true) return parameter;
  return {
    ...parameter,
    deprecated: true,
    ...(schema['x-sunset'] === undefined ? {} : { 'x-sunset': schema['x-sunset'] }),
  };
}

export type PublicApiStability = 'draft' | 'alpha' | 'beta' | 'stable';

export type OutsideService = 'skills.sh' | 'github';

export function renderOperationDescription(
  description: string,
  permission: PublicApiPermission,
  defaultOrder?: DefaultOrder,
): string {
  const prose =
    defaultOrder === undefined
      ? description
      : `${description}\n\n${describeDefaultOrder(defaultOrder)}`;
  return renderPermissionDescription(prose, permission);
}

export interface PublicApiHeader {
  readonly name: string;
  readonly description: string;
  readonly schema?: {
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: string;
    readonly enum?: string[];
  };
}

const SUCCESS_STATUSES = [200, 201] as const;

type SuccessStatus = (typeof SUCCESS_STATUSES)[number];

export interface PublicApiMeta {
  readonly permission: PublicApiPermission;
  readonly description: string;
  readonly stability: PublicApiStability;
  readonly effect: 'read' | 'create' | 'update' | 'delete' | 'action';
  readonly ifMatch?: 'handler';
  readonly streamPreviewJson?: true;
  readonly idempotent?: boolean;
  readonly credentials?: CredentialPolicy;
  readonly headers?: readonly PublicApiHeader[];
  readonly defaultOrder?: DefaultOrder;
  readonly sortBy?: SortByFields;
  readonly pagination?: { readonly cursor: string; readonly items: string; readonly next: string };
  readonly reachesOutside?: readonly OutsideService[];
  readonly unlisted?: true;
  readonly mcp?: {
    readonly omit?: readonly string[];
    readonly fixed?: Readonly<Record<string, unknown>>;
    readonly summary?: string;
    readonly op?: string;
    readonly retired?: readonly string[];
  };
  readonly successStatuses?: readonly SuccessStatus[];
  readonly earlierAnswer?: (answer: unknown) => unknown;
}

const [publicApiMeta, readPublicApiMeta] = defineMeta(
  'ok',
  (incoming: PublicApiMeta, current: PublicApiMeta | undefined) => ({ ...current, ...incoming }),
);

export const getPublicApiMeta = readPublicApiMeta;

export function isPublishedProcedure(procedure: Parameters<typeof readPublicApiMeta>[0]): boolean {
  return readPublicApiMeta(procedure)?.unlisted !== true;
}

const [deprecationMeta, readDeprecationMeta] = defineMeta(
  'okDeprecation',
  checkedOperationDeprecation,
);

export const publicApiDeprecation = deprecationMeta;

export const getPublicApiDeprecation = readDeprecationMeta;

export function publicApiDeprecationHeaders(
  procedure: Parameters<typeof readDeprecationMeta>[0],
): readonly (readonly [string, string])[] {
  const deprecation = readDeprecationMeta(procedure);
  return deprecation === undefined ? [] : deprecationHeaders(deprecation);
}

const ROOT_ERRORS = {
  BAD_REQUEST: { data: BadRequestDetailsSchema.optional() },
  UNAUTHORIZED: {},
  FORBIDDEN: {},
  SERVICE_UNAVAILABLE: {},
} as const;

const ROOT_ERROR_STATUSES: ReadonlySet<string> = new Set(
  Object.entries(PUBLIC_API_ERROR_STATUS_MAP)
    .filter(([code]) => Object.hasOwn(ROOT_ERRORS, code))
    .map(([, status]) => String(status)),
);

const root = oc.errors(ROOT_ERRORS);

type ScopeNotFoundError = WithProblemTypeOnly<typeof ScopeNotFoundSchema>;

const SCOPE_NOT_FOUND_ERRORS = {
  workspace: errorWithProblemTypeOnly(WorkspaceNotFoundSchema),
  member: errorWithProblemTypeOnly(WorkspaceMemberNotFoundSchema),
  invitation: errorWithProblemTypeOnly(InvitationNotFoundSchema),
} as const;

function namesWorkspaceMember(path: string): boolean {
  return path.includes('/members/{userId}') || path.endsWith('/leave');
}

function scopeNotFoundError(scope: DeclaredScope, path: string): ScopeNotFoundError {
  if (scope.kind === 'invitation') return SCOPE_NOT_FOUND_ERRORS.invitation as ScopeNotFoundError;
  return (
    namesWorkspaceMember(path) ? SCOPE_NOT_FOUND_ERRORS.member : SCOPE_NOT_FOUND_ERRORS.workspace
  ) as ScopeNotFoundError;
}
const MEMBER_REFUSED_ERRORS = causes('INSUFFICIENT_ROLE');
const CLOUD_ERRORS = causes('MEMBERSHIP_PENDING');

type BrainActionRequirement =
  | { readonly kind: 'brain-relation' }
  | { readonly kind: 'action'; readonly resource: 'brain' };

type RequiresBrainAction<P> = P extends { readonly requires: infer R }
  ? [R] extends [BrainActionRequirement]
    ? true
    : false
  : false;

type AnsweredByCloud<P> = P extends { readonly exempt: string }
  ? false
  : P extends { readonly requires: { readonly kind: 'local-server' | 'local-endpoint' } }
    ? false
    : true;

type BrainAccessErrors<P, Effect, Path> = PublicApiRoute['path'] extends Path
  ? BrainAccessCauses<P>
  : Path extends BrainServerPath
    ? BrainAccessCauses<P>
    : ControlPlaneBrainCauses<P, Effect>;

type ScopeErrors<P, Effect, Path> = (DeclaresScope<P> extends true
  ? { readonly NOT_FOUND: ScopeNotFoundError } & (DeclaresMemberRefusal<P> extends true
      ? typeof MEMBER_REFUSED_ERRORS
      : Record<never, never>)
  : Record<never, never>) &
  (RequiresBrainAction<P> extends true
    ? BrainAccessErrors<P, Effect, Path>
    : Record<never, never>) &
  (AnsweredByCloud<P> extends true ? typeof CLOUD_ERRORS : Record<never, never>);

type CloudAccessCode = keyof typeof BRAIN_ACCESS_CAUSES | keyof typeof CLOUD_ERRORS;

const CLOUD_ACCESS_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(BRAIN_ACCESS_CAUSES),
  ...Object.keys(CLOUD_ERRORS),
]);

export function withoutCloudAccessCauses<
  Input extends AnySchema,
  Output extends AnySchema,
  Errors extends ErrorMap,
>(
  contract: ProcedureContract<Input, Output, Errors>,
): ProcedureContract<Input, Output, Omit<Errors, CloudAccessCode>> {
  const definition = contract['~orpc'];
  return new ProcedureContract({
    ...definition,
    errorMap: Object.fromEntries(
      Object.entries(definition.errorMap).filter(([code]) => !CLOUD_ACCESS_CODES.has(code)),
    ) as Omit<Errors, CloudAccessCode>,
  });
}

function requiresBrainAction(permission: PublicApiPermission): boolean {
  const requires = permission.requires;
  return (
    requires?.kind === 'brain-relation' ||
    (requires?.kind === 'action' && requires.resource === 'brain')
  );
}

function scopeErrors<D extends Pick<PublicApiMeta, 'permission' | 'effect'>, Path extends string>(
  { permission, effect }: D,
  path: Path,
): ScopeErrors<D['permission'], D['effect'], Path> {
  const scope = declaredScope(permission);
  const answeredByCloud = permission.exempt === undefined && !isLocalContractPermission(permission);
  return {
    ...(isWorkspaceScope(scope) ? { NOT_FOUND: scopeNotFoundError(scope, path) } : {}),
    ...(isWorkspaceScope(scope) && scopeCanRefuseMember(scope) ? MEMBER_REFUSED_ERRORS : {}),
    ...(requiresBrainAction(permission)
      ? isBrainServerPath(path)
        ? brainAccessCauses(permission)
        : controlPlaneBrainCauses(permission, effect)
      : {}),
    ...(answeredByCloud ? CLOUD_ERRORS : {}),
  } as ScopeErrors<D['permission'], D['effect'], Path>;
}

export interface PublicApiRoute extends DeprecationFields {
  readonly inputStructure?: 'compact' | 'detailed';
  readonly outputStructure?: 'compact' | 'detailed';
  readonly method: 'GET' | 'QUERY' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: `/v1/${string}`;
  readonly operationId: string;
  readonly summary: string;
  readonly description: string;
  readonly successStatus?: number;
  readonly successResponses?: Readonly<Partial<Record<SuccessStatus, OpenAPIV3_2.ResponseObject>>>;
}

export interface LocalApiRoute extends PublicApiRoute {
  readonly path: `${typeof LOCAL_API_PATH_PREFIX}${string}`;
  readonly tags: readonly string[];
}

export function headerParameter({ name, description, schema }: PublicApiHeader) {
  return {
    in: 'header' as const,
    name,
    description,
    required: false,
    schema: { type: 'string' as const, ...schema },
  };
}

function operationHeaders(
  signedIn: boolean,
  declared: readonly PublicApiHeader[],
): readonly PublicApiHeader[] {
  if (!signedIn) return declared;
  return [
    ...declared.filter(({ name }) => name !== CONNECTION_TYPE_PARAMETER.name),
    CONNECTION_TYPE_PARAMETER,
  ];
}

function declaredSuccessStatuses(route: PublicApiRoute): readonly SuccessStatus[] {
  const { successResponses } = route;
  if (successResponses !== undefined)
    return SUCCESS_STATUSES.filter((status) => successResponses[status] !== undefined);
  const status = route.successStatus ?? 200;
  if (status !== 200 && status !== 201)
    throw new Error(`${route.operationId} answers ${status}; an operation answers 200 or 201`);
  return [status];
}

type CredentialsFor<Permission extends PublicApiPermission> = Permission extends {
  readonly exempt: string;
}
  ? { readonly credentials: 'none' }
  : Permission extends { readonly requires: { readonly kind: 'local-server' | 'local-endpoint' } }
    ? { readonly credentials?: never }
    : { readonly credentials: SignedInCredentialPolicy };

export function procedure<
  const Declared extends Omit<PublicApiMeta, 'description' | 'successStatuses'>,
  const Path extends PublicApiRoute['path'],
>(
  route: (PublicApiRoute | LocalApiRoute) & { readonly path: Path },
  declared: Declared & CredentialsFor<Declared['permission']>,
) {
  const meta: Declared = declared;
  const {
    stability,
    effect,
    headers = [],
    credentials,
    earlierAnswer: _earlierAnswer,
    ifMatch: _ifMatch,
    streamPreviewJson: _streamPreviewJson,
    unlisted,
    ...ok
  } = meta;
  const {
    deprecatedAt: _deprecatedAt,
    sunset,
    replacement,
    successResponses,
    ...openapiRoute
  } = route;
  const deprecation = checkedDeprecation(route.operationId, route);
  if (route.summary.length > OPERATION_SUMMARY_MAX_LENGTH)
    throw new Error(
      `${route.operationId} has a summary of ${route.summary.length} characters; a summary names the action in at most ${OPERATION_SUMMARY_MAX_LENGTH}, and conditions, errors and advice belong in its description`,
    );
  if (route.description.trim() === '')
    throw new Error(`${route.operationId} needs a description saying what the operation does`);
  if (meta.permission.exempt !== undefined && (route.method !== 'GET' || effect !== 'read'))
    throw new Error(`${route.operationId} is exempt from authentication but is not a GET read`);
  const localOnly = isLocalContractPermission(meta.permission);
  if (localOnly !== route.path.startsWith(LOCAL_API_PATH_PREFIX))
    throw new Error(
      `${route.operationId} must declare the local-server or local-endpoint permission exactly when its path is under ${LOCAL_API_PATH_PREFIX}`,
    );
  if (localOnly && credentials !== undefined)
    throw new Error(
      `${route.operationId} is a local contract operation, whose permission already names how a host on this computer admits it; it takes no Cloud credential policy`,
    );
  if (!localOnly && credentials === undefined)
    throw new Error(
      `${route.operationId} must declare \`credentials\`, the credential policy Cloud admits it with and publishes as its security`,
    );
  if (!localOnly && (meta.permission.exempt !== undefined) !== (credentials === 'none'))
    throw new Error(
      `${route.operationId} must declare \`credentials: 'none'\` exactly when its permission is an exemption`,
    );
  if (unlisted === true && localOnly)
    throw new Error(
      `${route.operationId} is under ${LOCAL_API_PATH_PREFIX}, whose OpenAPI document lists every operation; only a public contract operation can be unlisted`,
    );
  if ('tags' in route !== localOnly)
    throw new Error(
      `${route.operationId} must name its tags exactly when its path is under ${LOCAL_API_PATH_PREFIX}; every other operation is tagged with its tool in TOOL_CATALOG`,
    );
  const tags = 'tags' in route ? route.tags : [operationTag(route.operationId)];
  const refusedStatuses = meta.permission.exempt !== undefined ? ['401', '403'] : ['401'];
  return root.errors(scopeErrors<Declared, Path>(meta, route.path)).meta(
    openapi({
      ...openapiRoute,
      tags: [...tags],
      spec: (operation) => {
        const { requestBody, ...rest } = operation;
        const isEmptyStrictJsonBody = (): boolean => {
          if (!requestBody || !('content' in requestBody)) return false;
          const entries = Object.entries(requestBody.content);
          if (entries.length === 0) return true;
          if (
            requestBody.required === true ||
            entries.length !== 1 ||
            entries[0]?.[0] !== 'application/json'
          )
            return false;
          const media = entries[0][1];
          if (media === undefined || !('schema' in media)) return false;
          const schema = media.schema as
            | {
                readonly type?: string;
                readonly properties?: Record<string, unknown>;
                readonly additionalProperties?: unknown;
                readonly anyOf?: unknown[];
                readonly oneOf?: unknown[];
                readonly allOf?: unknown[];
                readonly $ref?: string;
              }
            | undefined;
          return (
            schema?.type === 'object' &&
            schema.$ref === undefined &&
            schema.anyOf === undefined &&
            schema.oneOf === undefined &&
            schema.allOf === undefined &&
            (schema.additionalProperties === undefined || schema.additionalProperties === false) &&
            schema.properties !== undefined &&
            Object.keys(schema.properties).length === 0
          );
        };
        const body = isEmptyStrictJsonBody() ? undefined : requestBody;
        const parameters = [
          ...(rest.parameters ?? []).map(liftDeprecation),
          ...operationHeaders(meta.permission.exempt === undefined && !localOnly, headers).map(
            headerParameter,
          ),
          ...(meta.permission.requires?.kind === 'local-server' &&
          meta.permission.requires.admission !== 'managed-instance'
            ? [headerParameter(BRAIN_ID_PARAMETER)]
            : []),
        ];
        const requirement = meta.permission.requires;
        const success = Object.entries(rest.responses ?? {}).find(
          ([status]) => status === String(route.successStatus ?? 200),
        )?.[1];
        const responses = {
          ...rest.responses,
          ...Object.fromEntries(
            Object.entries(successResponses ?? {}).map(([status, response]) => [
              status,
              { ...success, ...response },
            ]),
          ),
        };
        return {
          ...rest,
          ...(successResponses === undefined ? {} : { responses }),
          ...(parameters.length === 0 ? {} : { parameters }),
          ...(body === undefined ? {} : { requestBody: body }),
          ...(meta.permission.exempt === undefined && !localOnly && credentials !== undefined
            ? { security: credentialPolicySecurity(credentials) }
            : requirement?.kind === 'local-endpoint'
              ? {
                  security: [{ [LOCAL_ENDPOINT_SECURITY_SCHEME]: [] }],
                  responses: localEndpointResponses(
                    route.operationId,
                    responses,
                    requirement.states,
                    parameters.length > 0 || body !== undefined,
                  ),
                }
              : {
                  security:
                    requirement?.kind === 'local-server' &&
                    requirement.admission === 'managed-instance'
                      ? [{ [INSTANCE_SECRET_SCHEME]: [] }]
                      : [],
                  responses: Object.fromEntries(
                    Object.entries(rest.responses ?? {}).filter(
                      ([status]) => !refusedStatuses.includes(status),
                    ),
                  ),
                }),
          description: renderOperationDescription(
            route.description,
            meta.permission,
            meta.defaultOrder,
          ),
          'x-stability-level': stability,
          ...(sunset === undefined ? {} : { 'x-sunset': sunset }),
          ...(replacement === undefined ? {} : { 'x-openknowledge-replacement': replacement }),
          'x-openknowledge': {
            effect,
            ...(effect === 'delete' ? { destructive: true } : {}),
            ...ok,
          },
        };
      },
    }),
    publicApiMeta({
      description: route.summary,
      ...meta,
      successStatuses: declaredSuccessStatuses(route),
    }),
    ...(deprecation === undefined ? [] : [deprecationMeta(deprecation)]),
  );
}

import type { OpenAPIV3_1 } from '@orpc/openapi';
import * as z from 'zod';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '../cloud-request-headers.ts';
import { URN_UUID_RE } from '../schemas/api/_shared.ts';
import { ASSET_DOWNLOAD_ROUTES } from './asset-download-routes.ts';
import { brainPublicApiSuffix, LOCAL_API_PATH_PREFIX } from './brain-api-mount.ts';
import { BRAIN_PUBLIC_API_ROUTES, brainPublicApiRoute } from './brain-routes.ts';
import type { PublicApiMeta } from './define.ts';
import type { PUBLIC_API_ERROR_CODES } from './error-codes.ts';
import type { CauseCode } from './errors/causes/index.ts';
import { TRANSFER_CAUSES } from './errors/causes/transfer.ts';
import type { ErrorName } from './errors/names.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import { FILE_TRANSFER_IMPORT_ROUTES, FILE_TRANSFER_OPERATIONS } from './file-transfer-routes.ts';
import { GUARDED_OPERATION_ANSWERS } from './guarded-answers.generated.ts';
import { ClientOutdatedRefusalSchema } from './schemas.ts';

export interface GuardedOperation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly effect: PublicApiMeta['effect'] | undefined;
  readonly signedOut?: boolean;
  readonly localEndpoint?: boolean;
}

export type GuardErrorCode = (typeof PUBLIC_API_ERROR_CODES)[number] | CauseCode;

export type GuardHost = 'cloud' | 'local';

export interface GuardRefusal {
  readonly code: GuardErrorCode;
  readonly hosts: readonly GuardHost[];
  readonly data?: z.ZodType;
  readonly headers: Readonly<Record<string, OpenAPIV3_1.HeaderObject>>;
  readonly appliesTo: (operation: GuardedOperation) => boolean;
  readonly problem?: ErrorName;
  readonly retryAfterSeconds?: number;
  readonly meaning?: string;
  readonly marked?: boolean;
  readonly beforeRouting?: true;
}

const GUARDED_PROCEDURES: ReadonlySet<string> = new Set(
  BRAIN_PUBLIC_API_ROUTES.map((route) => route.operationId),
);

const RATE_LIMITED_BRAIN_OPERATIONS: ReadonlySet<string> = new Set(
  BRAIN_PUBLIC_API_ROUTES.filter((route) => route.family !== 'uploads').map(
    (route) => route.operationId,
  ),
);

export function usesBrainRequestLimit(operationId: string | undefined): boolean {
  return operationId !== undefined && RATE_LIMITED_BRAIN_OPERATIONS.has(operationId);
}

const FOLDER_SYNC_PROCEDURES: ReadonlySet<string> = new Set(
  BRAIN_PUBLIC_API_ROUTES.filter((route) => route.family === 'folderSync').map(
    (route) => route.operationId,
  ),
);

const FILE_TRANSFERS: ReadonlySet<string> = new Set(
  FILE_TRANSFER_OPERATIONS.map((operation) => operation.operationId),
);

const IMPORT_ROUTES: ReadonlySet<string> = new Set(
  Object.values(FILE_TRANSFER_IMPORT_ROUTES).map(({ method, path }) => `${method} ${path}`),
);

const IMPORT_TRANSFERS: ReadonlySet<string> = new Set(
  FILE_TRANSFER_OPERATIONS.filter(({ method, path }) => IMPORT_ROUTES.has(`${method} ${path}`)).map(
    (operation) => operation.operationId,
  ),
);

const ASSET_DOWNLOADS: ReadonlySet<string> = new Set(
  Object.values(ASSET_DOWNLOAD_ROUTES).map((route) => route.operationId),
);

export function isFileTransferOperation({
  operationId,
}: Pick<GuardedOperation, 'operationId'>): boolean {
  return FILE_TRANSFERS.has(operationId);
}

export function isAssetDownloadOperation({
  operationId,
}: Pick<GuardedOperation, 'operationId'>): boolean {
  return ASSET_DOWNLOADS.has(operationId);
}

function isGuardedProcedure({ operationId }: GuardedOperation): boolean {
  return GUARDED_PROCEDURES.has(operationId);
}

function isFolderSyncProcedure({ operationId }: GuardedOperation): boolean {
  return FOLDER_SYNC_PROCEDURES.has(operationId);
}

function servedByLocalServer({ localEndpoint }: GuardedOperation): boolean {
  return localEndpoint !== true;
}

function readsRequestBody(operation: GuardedOperation): boolean {
  return isGuardedProcedure(operation) || isFileTransferOperation(operation);
}

function isBrainOperation(operation: Pick<GuardedOperation, 'operationId'>): boolean {
  return (
    GUARDED_PROCEDURES.has(operation.operationId) ||
    isFileTransferOperation(operation) ||
    isAssetDownloadOperation(operation)
  );
}

function isChange({ effect }: GuardedOperation): boolean {
  return effect !== undefined && effect !== 'read';
}

export const RETRY_AFTER_HEADERS = {
  'Retry-After': {
    description:
      'Wait this many seconds or until the given HTTP date. Before repeating a write, check whether the change took effect.',
    schema: { type: 'string' },
  },
} as const;

const CLOUD = ['cloud'] as const;

const LOCAL = ['local'] as const;

const CLOUD_AND_LOCAL = ['cloud', 'local'] as const;

export const CLIENT_OUTDATED_REFUSAL = {
  code: 'CONFLICT',
  hosts: CLOUD,
  data: ClientOutdatedRefusalSchema.extend(problemTypeField).meta({
    id: 'ClientOutdatedRefusal',
    description: 'Update the app to the minimum supported version before making changes.',
  }),
  headers: {
    [CLOUD_RESPONSE_HEADER.minAppVersion]: {
      description: 'Minimum app version required to make changes. Included with `client-outdated`.',
      schema: { type: 'string' },
    },
  },
  appliesTo: ({ effect }) => effect !== undefined && effect !== 'read',
} as const satisfies GuardRefusal;

export const GUARD_REFUSALS = {
  'client-outdated': CLIENT_OUTDATED_REFUSAL,
  'request-rejected': {
    code: 'BAD_REQUEST',
    hosts: CLOUD,
    problem: 'invalid-request',
    headers: {},
    appliesTo: isBrainOperation,
  },
  'agent-header': {
    code: 'AGENT_HEADER_INVALID',
    hosts: CLOUD_AND_LOCAL,
    data: TRANSFER_CAUSES.AGENT_HEADER_INVALID.data,
    problem: 'agent-header-invalid',
    headers: {},
    appliesTo: isGuardedProcedure,
  },
  'credential-required': {
    code: 'UNAUTHORIZED',
    hosts: CLOUD,
    problem: 'connection-unauthorized',
    headers: {
      'WWW-Authenticate': {
        description: 'Bearer challenge for a cloud brain when credentials are missing or invalid.',
        schema: { type: 'string' },
      },
    },
    appliesTo: isBrainOperation,
  },
  'access-denied': {
    code: 'FORBIDDEN',
    hosts: CLOUD,
    problem: 'forbidden',
    headers: {},
    appliesTo: isBrainOperation,
  },
  'brain-not-found': {
    code: 'NOT_FOUND',
    hosts: CLOUD,
    problem: 'not-found',
    headers: {},
    appliesTo: isBrainOperation,
  },
  'principal-mismatch': {
    code: 'PRINCIPAL_MISMATCH',
    hosts: CLOUD,
    problem: 'principal-mismatch',
    headers: {
      [CLOUD_RESPONSE_HEADER.authError]: {
        description: `Returns \`${CLOUD_AUTH_ERROR.principalMismatch}\` when \`${CLOUD_REQUEST_HEADER.expectedPrincipalId}\` differs from the authenticated account ID.`,
        schema: { type: 'string', enum: [CLOUD_AUTH_ERROR.principalMismatch] },
      },
    },
    appliesTo: isBrainOperation,
    marked: true,
  },
  'payload-too-large': {
    code: 'PAYLOAD_TOO_LARGE',
    hosts: CLOUD_AND_LOCAL,
    problem: 'payload-too-large',
    headers: {},
    appliesTo: readsRequestBody,
  },
  'unsupported-media-type': {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    hosts: CLOUD,
    headers: {},
    appliesTo: isGuardedProcedure,
  },
  'request-limit': {
    code: 'BRAIN_BUSY',
    hosts: CLOUD,
    problem: 'brain-busy',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isBrainOperation,
    retryAfterSeconds: 1,
    marked: true,
  },
  'account-request-limit': {
    code: 'TOO_MANY_REQUESTS',
    hosts: CLOUD,
    headers: RETRY_AFTER_HEADERS,
    appliesTo: ({ operationId }) => usesBrainRequestLimit(operationId),
  },
  internal: {
    code: 'INTERNAL_SERVER_ERROR',
    hosts: CLOUD_AND_LOCAL,
    data: z
      .object({
        instance: z.string().regex(URN_UUID_RE).optional().meta({
          description: 'Unique identifier for this failure in `urn:uuid:` format.',
        }),
      })
      .extend(problemTypeField)
      .meta({
        id: 'FailureReference',
        description: 'Include the `x-request-id` response header when reporting this error.',
      }),
    problem: 'internal',
    headers: {},
    appliesTo: isBrainOperation,
    meaning:
      'The server encountered an unexpected error. Include `x-request-id` when reporting it.',
  },
  'brain-importing': {
    code: 'BRAIN_IMPORTING',
    hosts: CLOUD,
    problem: 'brain-importing',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: (operation) =>
      isBrainOperation(operation) && !IMPORT_TRANSFERS.has(operation.operationId),
    retryAfterSeconds: 5,
    marked: true,
  },
  'brain-unavailable': {
    code: 'SERVICE_UNAVAILABLE',
    hosts: CLOUD,
    problem: 'api-unavailable',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isBrainOperation,
  },
  'brain-overloaded': {
    code: 'BRAIN_BUSY',
    hosts: CLOUD,
    problem: 'brain-busy',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isFileTransferOperation,
    marked: true,
  },
  'gateway-timeout': {
    code: 'GATEWAY_TIMEOUT',
    hosts: CLOUD,
    problem: 'api-timeout',
    headers: {},
    appliesTo: isBrainOperation,
  },
  'write-outcome-unknown': {
    code: 'WRITE_OUTCOME_UNKNOWN',
    hosts: CLOUD,
    problem: 'write-outcome-unknown',
    headers: {},
    appliesTo: (operation) => isGuardedProcedure(operation) && isChange(operation),
  },
  'folder-sync-upgrade-required': {
    code: 'UPGRADE_REQUIRED',
    hosts: CLOUD,
    problem: 'upgrade-required',
    headers: {},
    appliesTo: ({ operationId }) => operationId === 'brains_uploads_parts_update',
  },
  'folder-sync-binding-not-current': {
    code: 'FOLDER_SYNC_BINDING_NOT_CURRENT',
    hosts: CLOUD,
    problem: 'folder-sync-binding-not-current',
    headers: {},
    appliesTo: ({ operationId }) => operationId === 'brains_uploads_parts_update',
  },
  'folder-sync-operation-required': {
    code: 'FOLDER_SYNC_OPERATION_REQUIRED',
    hosts: CLOUD,
    problem: 'folder-sync-operation-required',
    headers: {},
    appliesTo: ({ operationId }) => operationId === 'brains_uploads_parts_update',
  },
  'brain-mismatch': {
    code: 'BRAIN_MISMATCH',
    hosts: LOCAL,
    problem: 'brain-mismatch',
    headers: {},
    appliesTo: isFolderSyncProcedure,
  },
  'loopback-required': {
    code: 'LOOPBACK_REQUIRED',
    hosts: LOCAL,
    problem: 'loopback-required',
    headers: {},
    appliesTo: servedByLocalServer,
    beforeRouting: true,
  },
  'host-not-allowed': {
    code: 'HOST_NOT_ALLOWED',
    hosts: LOCAL,
    problem: 'host-not-allowed',
    headers: {},
    appliesTo: servedByLocalServer,
    beforeRouting: true,
  },
  'origin-not-allowed': {
    code: 'INVALID_ORIGIN',
    hosts: LOCAL,
    problem: 'invalid-origin',
    headers: {},
    appliesTo: servedByLocalServer,
    beforeRouting: true,
  },
  'server-stopping': {
    code: 'SERVICE_UNAVAILABLE',
    hosts: LOCAL,
    problem: 'api-unavailable',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isFolderSyncProcedure,
  },
  'brain-opening': {
    code: 'BRAIN_BUSY',
    hosts: LOCAL,
    problem: 'brain-busy',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isFolderSyncProcedure,
  },
  'read-deadline': {
    code: 'GATEWAY_TIMEOUT',
    hosts: LOCAL,
    problem: 'api-timeout',
    headers: {},
    appliesTo: (operation) => isFolderSyncProcedure(operation) && operation.effect === 'read',
  },
  'body-not-json': {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    hosts: LOCAL,
    problem: 'unsupported-media-type',
    headers: {},
    appliesTo: isFolderSyncProcedure,
  },
} as const satisfies Readonly<Record<string, GuardRefusal>>;

function isAccountOperation(operation: GuardedOperation): boolean {
  return !isBrainOperation(operation);
}

function isSignedInAccountOperation(operation: GuardedOperation): boolean {
  return isAccountOperation(operation) && !operation.signedOut;
}

export function allowsDeactivatedAccount({
  operationId,
}: Pick<GuardedOperation, 'operationId'>): boolean {
  return operationId === 'me_get' || operationId === 'me_deletion_reactivate';
}

function canSendAccountBody(operation: GuardedOperation): boolean {
  return isAccountOperation(operation) && operation.method !== 'GET' && operation.method !== 'HEAD';
}

const ACCOUNT_GUARD_REFUSALS: readonly GuardRefusal[] = [
  { code: 'BAD_REQUEST', hosts: CLOUD, headers: {}, appliesTo: isAccountOperation },
  { ...GUARD_REFUSALS['agent-header'], hosts: CLOUD, appliesTo: isSignedInAccountOperation },
  {
    code: 'UNAUTHORIZED',
    hosts: CLOUD,
    headers: {
      'WWW-Authenticate': {
        description: 'Bearer challenge for a missing or invalid credential.',
        schema: { type: 'string' },
      },
    },
    appliesTo: isAccountOperation,
  },
  {
    code: 'FORBIDDEN',
    hosts: CLOUD,
    headers: {
      'WWW-Authenticate': {
        description: 'Bearer challenge when the credential has insufficient scope.',
        schema: { type: 'string' },
      },
    },
    appliesTo: isSignedInAccountOperation,
  },
  {
    code: 'ACCOUNT_DEACTIVATED',
    hosts: CLOUD,
    headers: {
      [CLOUD_RESPONSE_HEADER.authError]: {
        description: 'Returns `account-deactivated` for a deleted account.',
        schema: { type: 'string' },
      },
    },
    appliesTo: (operation) =>
      isSignedInAccountOperation(operation) && !allowsDeactivatedAccount(operation),
  },
  { code: 'NOT_FOUND', hosts: CLOUD, headers: {}, appliesTo: isAccountOperation },
  { ...GUARD_REFUSALS['principal-mismatch'], appliesTo: isSignedInAccountOperation },
  { code: 'PAYLOAD_TOO_LARGE', hosts: CLOUD, headers: {}, appliesTo: canSendAccountBody },
  { ...GUARD_REFUSALS['unsupported-media-type'], appliesTo: canSendAccountBody },
  {
    code: 'TOO_MANY_REQUESTS',
    hosts: CLOUD,
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isAccountOperation,
  },
  { ...GUARD_REFUSALS.internal, hosts: CLOUD, appliesTo: isAccountOperation },
  {
    code: 'SERVICE_UNAVAILABLE',
    hosts: CLOUD,
    headers: RETRY_AFTER_HEADERS,
    appliesTo: isAccountOperation,
  },
  {
    code: 'GATEWAY_TIMEOUT',
    hosts: CLOUD,
    headers: {},
    appliesTo: (operation) => isAccountOperation(operation) && operation.effect === 'read',
  },
  {
    ...GUARD_REFUSALS['write-outcome-unknown'],
    appliesTo: (operation) => isAccountOperation(operation) && isChange(operation),
  },
];

type GuardCauseOf<Host extends GuardHost> = {
  [Cause in keyof typeof GUARD_REFUSALS]: Host extends (typeof GUARD_REFUSALS)[Cause]['hosts'][number]
    ? Cause
    : never;
}[keyof typeof GUARD_REFUSALS];

export type CloudGuardCause = GuardCauseOf<'cloud'>;

export type LocalGuardCause = GuardCauseOf<'local'>;

const PROCEDURE_GUARDS = Object.values<GuardRefusal>(GUARD_REFUSALS).filter((refusal) =>
  refusal.hosts.includes('cloud'),
);
export function guardRefusalsOf(host: GuardHost): GuardRefusal[] {
  return [...Object.values<GuardRefusal>(GUARD_REFUSALS), ...ACCOUNT_GUARD_REFUSALS].filter(
    (refusal) => refusal.hosts.includes(host),
  );
}

const WORKER_GUARDS = guardRefusalsOf('cloud');

export function listsLocalGuardRefusal(
  cause: LocalGuardCause,
  method: string,
  pathname: string,
): boolean {
  const refusal: GuardRefusal = GUARD_REFUSALS[cause];
  const route = brainPublicApiRoute(method, pathname);
  if (route === undefined)
    return (
      refusal.beforeRouting === true &&
      (pathname.startsWith(LOCAL_API_PATH_PREFIX) || brainPublicApiSuffix(pathname) !== undefined)
    );
  return listsGuardRefusal(
    {
      operationId: route.operationId,
      method: route.method,
      path: `/v1/brains/{brainId}/${route.suffix}`,
      effect: route.effect,
    },
    refusal,
  );
}

export type MarkedGuardCause = {
  [Cause in CloudGuardCause]: (typeof GUARD_REFUSALS)[Cause] extends { readonly marked: true }
    ? Cause
    : never;
}[CloudGuardCause];

export const RELAYED_GUARD_CAUSE: Readonly<Partial<Record<number, CloudGuardCause>>> = {
  400: 'request-rejected',
  401: 'credential-required',
  403: 'access-denied',
  404: 'brain-not-found',
  413: 'payload-too-large',
  415: 'unsupported-media-type',
  429: 'request-limit',
  500: 'internal',
  503: 'brain-unavailable',
  504: 'gateway-timeout',
};

export function isMarkedGuardCause(value: string): value is MarkedGuardCause {
  return (
    Object.hasOwn(GUARD_REFUSALS, value) &&
    (GUARD_REFUSALS[value as CloudGuardCause] as GuardRefusal).marked === true
  );
}

export function listsGuardRefusal(operation: GuardedOperation, refusal: GuardRefusal): boolean {
  return refusal.appliesTo(operation);
}

function carriesOnlyType(data: unknown): boolean {
  return (
    data === undefined ||
    (typeof data === 'object' &&
      data !== null &&
      !Array.isArray(data) &&
      Object.keys(data).every((key) => key === 'type'))
  );
}

export function listedGuardRefusal(
  operation: GuardedOperation,
  code: string,
  data: unknown,
  layer: 'procedure' | 'worker' = 'procedure',
): GuardRefusal | undefined {
  const guards = layer === 'worker' ? WORKER_GUARDS : PROCEDURE_GUARDS;
  return guards.find(
    (refusal) =>
      refusal.code === code &&
      listsGuardRefusal(operation, refusal) &&
      (refusal.data === undefined
        ? carriesOnlyType(data)
        : (refusal.data instanceof z.ZodObject ? refusal.data.strict() : refusal.data).safeParse(
            data,
          ).success),
  );
}

export function declaresGuardedAnswer(
  operationId: string,
  status: number,
  answer: string,
): boolean {
  return GUARDED_OPERATION_ANSWERS[operationId]?.[String(status)]?.includes(answer) === true;
}

export function declaresGuardedStatus(operationId: string, status: number): boolean {
  return GUARDED_OPERATION_ANSWERS[operationId]?.[String(status)] !== undefined;
}

export function declaresBodilessStatus(operationId: string, status: number): boolean {
  return GUARDED_OPERATION_ANSWERS[operationId]?.[String(status)]?.length === 0;
}

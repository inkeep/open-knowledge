import { STATUS_CODES } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { getOpenAPIMeta, type OpenAPIGeneratorGenerateOptions } from '@orpc/openapi';
import type { ZodToJsonSchemaConverter } from '@orpc/zod';
import { z } from 'zod';
import {
  canonicalJson,
  isWorthSharing,
  SHARED_COMPONENT_KINDS,
  type SharedComponentKind,
} from '../openapi-components.ts';
import { problemType } from '../schemas/api/_envelope.ts';
import {
  AGENT_EDIT_IDENTITY_HEADERS,
  NO_CREDIT_SESSION_HEADERS,
  SESSION_ID_HEADER,
} from './agent-headers.ts';
import { BRAIN_ID_ONLY_DESCRIPTION } from './brain-reference.ts';
import type { PUBLIC_API_ERROR_CODES } from './error-codes.ts';
import {
  CAUSES,
  type CauseCode,
  causeOf,
  ERROR_STATUSES,
  isCauseCode,
  type Retryability,
} from './errors/causes/index.ts';
import { type ErrorName, PROBLEM_TYPE_PREFIX } from './errors/names.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import {
  GUARD_REFUSALS,
  type GuardedOperation,
  type GuardRefusal,
  isAssetDownloadOperation,
  isFileTransferOperation,
  RETRY_AFTER_HEADERS,
} from './guard-refusals.ts';
import type { PublicApiOperationExample } from './openapi-examples.ts';
import {
  ERROR_BODY_MODEL,
  ERROR_BODY_REF,
  UNLISTED_STATUS_DESCRIPTION,
} from './openapi-unlisted.ts';
import type { PublicApiProcedure } from './procedures.ts';
import { REFERENCE_WITHHELD } from './reference-withheld.ts';
import { REFUSAL_CAUSES } from './refusal-causes.ts';
import { ifMatchParameter, VERSION_IF_MATCH_HEADER } from './request-headers.ts';
import { OPEN_ENUM_KEY } from './response-enum.ts';
import { STANDARD_STRING_FORMATS } from './string-formats.ts';

type Json = unknown;

type PublicApiErrorCode = (typeof PUBLIC_API_ERROR_CODES)[number];

type ComponentName = NonNullable<OpenAPIGeneratorGenerateOptions<'3.1.1'>['componentName']>;

export const PROBLEM_TYPE_ONLY = 'RefusalProblemTypeOnly';

interface ErrorData {
  readonly $ref?: unknown;
  readonly anyOf?: readonly { readonly $ref?: unknown }[];
}

function dataBranchNames(data: ErrorData | undefined): (string | undefined)[] {
  const branches = typeof data?.$ref === 'string' ? [data] : (data?.anyOf ?? []);
  return branches.map(({ $ref }) => (typeof $ref === 'string' ? $ref.split('/').pop() : undefined));
}

function dataComponentName(data: ErrorData | undefined): string | undefined {
  const named = dataBranchNames(data).filter((name) => name !== PROBLEM_TYPE_ONLY);
  return named.length === 1 ? named[0] : undefined;
}

export function listedCauseCodes(procedures: readonly PublicApiProcedure[]): ReadonlySet<string> {
  return new Set(
    procedures.flatMap(({ procedure }) =>
      Object.keys(procedure['~orpc'].errorMap).filter(isCauseCode),
    ),
  );
}

export function errorComponentNames(listedCauses: ReadonlySet<string>): ComponentName {
  const claimed = new Set([...listedCauses].map(errorCodeComponentName));
  const refusalModelName = (name: string) => (claimed.has(name) ? `${name}Refusal` : name);
  return (defName, schema) => {
    if (typeof schema === 'boolean') return defName;
    const { defined, code, reason } = schema.properties ?? {};
    if (typeof defined === 'object' && defined.const === false) return ERROR_BODY_MODEL;
    if (defined === undefined || code === undefined)
      return reason === undefined ? defName : refusalModelName(defName);
    const data = dataComponentName(schema.properties?.data as ErrorData | undefined);
    return data === undefined ? defName : `${defName}${refusalModelName(data)}`;
  };
}

const ERROR_CODE_MEANINGS: Readonly<Record<PublicApiErrorCode, string>> = {
  BAD_REQUEST: 'The request is invalid.',
  UNAUTHORIZED: 'Credentials are missing or invalid.',
  FORBIDDEN: 'You don’t have permission to perform this operation.',
  NOT_FOUND: 'The resource does not exist or you don’t have access to it.',
  CONFLICT: 'The request conflicts with the current state of the resource.',
  PRECONDITION_FAILED:
    'A condition in the request no longer matches the resource. Review the current state before trying again.',
  PAYLOAD_TOO_LARGE: 'The request body or content exceeds a size limit.',
  UNSUPPORTED_MEDIA_TYPE:
    'Send JSON with `Content-Type` set to `application/json` or a `+json` media type.',
  UNPROCESSABLE_CONTENT:
    'The request is well formed, but its content cannot be applied. Check `data.type` for the cause.',
  TOO_MANY_REQUESTS:
    'You reached a request or usage limit. Follow `Retry-After` if present. Otherwise, check the operation’s limits.',
  SERVICE_UNAVAILABLE: 'The service is temporarily unavailable.',
  INTERNAL_SERVER_ERROR:
    'The operation failed unexpectedly. Check `data` for any changes that took effect.',
  GATEWAY_TIMEOUT:
    'The request timed out. Check whether the change took effect before retrying a write.',
};

const ERROR_MESSAGE_DESCRIPTION =
  'A diagnostic message in English. Use the HTTP status, `code` and `data` to handle errors.';

const UNSHAPED_DATA_DESCRIPTION = 'Additional details specific to this error.';

type ErrorEnvelope = {
  title?: string;
  description?: string;
  required?: readonly string[];
  properties?: Record<string, Record<string, unknown>>;
};

export function withoutDefinedFlags(...roots: readonly Json[]): void {
  const pending: Json[] = [...roots];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      pending.push(...node);
      continue;
    }
    if (!isJsonObject(node)) continue;
    const { properties } = node;
    if (isJsonObject(properties) && 'defined' in properties && 'code' in properties) {
      delete properties.defined;
      if (Array.isArray(node.required))
        node.required = node.required.filter((key: Json) => key !== 'defined');
    }
    pending.push(...Object.values(node));
  }
}

export function isErrorEnvelopeComponent(
  schema: Json,
): schema is Record<string, Json> & { readonly properties: Record<string, Json> } {
  if (!isJsonObject(schema) || !isJsonObject(schema.properties)) return false;
  const keys = Object.keys(schema.properties);
  return (
    keys.includes('code') &&
    keys.includes('message') &&
    keys.every((key) => key === 'code' || key === 'message' || key === 'data')
  );
}

const RETRY_MEANINGS: ReadonlyMap<Retryability, string> = new Map<Retryability, string>([
  [true, 'Retry the same request after the delay in `Retry-After`.'],
  [false, 'Retrying the same request does not help.'],
  [
    'varies',
    'Retry the same request only when the answer carries `Retry-After`, after that delay.',
  ],
]);

export function errorMeaning(code: string): string | undefined {
  const cause = causeOf(code);
  if (cause !== undefined)
    return `${cause.summary} ${cause.retryInstruction ?? RETRY_MEANINGS.get(cause.retryable)}`;
  return Object.hasOwn(ERROR_CODE_MEANINGS, code)
    ? ERROR_CODE_MEANINGS[code as keyof typeof ERROR_CODE_MEANINGS]
    : undefined;
}

export function describeErrorComponents(
  schemas: Record<string, Json>,
  statusMap: Readonly<Record<string, number>>,
  errorsSection: string,
  meanings: ReadonlyMap<string, string> = new Map(),
): void {
  for (const [name, value] of Object.entries(schemas)) {
    const schema = value as ErrorEnvelope;
    const properties = schema.properties;
    if (properties?.defined === undefined || properties.code === undefined) continue;
    schema.title = name;
    if (properties.message !== undefined)
      properties.message.description = ERROR_MESSAGE_DESCRIPTION;
    if (properties.defined.const === false) {
      schema.description = `An error in the JSON format most \`/v1\` errors use. Handle a code you do not recognize by its HTTP status, and retry only after \`Retry-After\`. See ${errorsSection}.`;
      properties.code.description = `Error code. See ${errorsSection}.`;
      if (properties.data !== undefined) properties.data.description = UNSHAPED_DATA_DESCRIPTION;
      continue;
    }
    const code = properties.code.const;
    if (typeof code !== 'string') continue;
    const status = statusMap[code];
    const meaning = meanings.get(name) ?? errorMeaning(code);
    if (status === undefined || meaning === undefined)
      throw new Error(`No status or meaning for the ${code} error in ${name}`);
    const data = properties.data as ErrorData | undefined;
    const dataName = dataComponentName(data);
    const typeOnly = dataBranchNames(data).includes(PROBLEM_TYPE_ONLY)
      ? ` or \`${PROBLEM_TYPE_ONLY}\``
      : '';
    const dataRequired = schema.required?.includes('data') === true;
    schema.description = [
      `${meaning}`,
      ...(dataName === undefined
        ? []
        : [
            dataRequired
              ? `\`data\` contains \`${dataName}\`${typeOnly}.`
              : `If present, \`data\` contains \`${dataName}\`${typeOnly}.`,
          ]),
    ].join(' ');
    properties.code.description = `\`${code}\` corresponds to HTTP \`${status}\`.`;
    if (properties.data !== undefined)
      properties.data.description =
        dataName === undefined && causeOf(code)?.data === undefined
          ? UNSHAPED_DATA_DESCRIPTION
          : `Error details for \`${code}\`.`;
  }
}

const COMPONENT_REF = '#/components/schemas/';

const GUARD_REFUSAL_MEANING = 'The server rejected the request before making any changes.';

interface ErrorBranch {
  readonly $ref?: string;
}

interface GuardableResponse {
  description?: string;
  headers?: Record<string, Json>;
  content?: Record<string, { schema?: Record<string, ErrorBranch[] | undefined> } | undefined>;
}

interface GuardableOperation {
  parameters?: ParameterObject[];
  readonly operationId: string;
  readonly security?: readonly unknown[];
  readonly 'x-openknowledge'?: {
    readonly effect?: GuardedOperation['effect'];
    readonly permission?: { readonly requires?: { readonly kind?: string } };
  };
  responses?: Record<string, GuardableResponse>;
}

export function errorCodeComponentName(code: string): string {
  return code
    .split('_')
    .map((part) => `${part.charAt(0)}${part.slice(1).toLowerCase()}`)
    .join('');
}

function addComponent(schemas: Record<string, Json>, name: string, schema: Json): void {
  if (
    Object.hasOwn(schemas, name) &&
    !isDeepStrictEqual(JSON.parse(JSON.stringify(schemas[name])), schema)
  )
    throw new Error(`A guard refusal component collides with a different ${name}`);
  schemas[name] = schema;
}

interface GuardData {
  readonly name: string;
  readonly schema: ErrorData;
}

function guardData(schemas: Record<string, Json>, data: z.ZodType): GuardData {
  const { $ref, anyOf, $defs } = JSON.parse(
    JSON.stringify(z.toJSONSchema(data, { io: 'output' })).replaceAll(
      '"#/$defs/',
      `"${COMPONENT_REF}`,
    ),
  ) as ErrorData & { readonly $defs?: Record<string, Json> };
  const schema = typeof $ref === 'string' ? { $ref } : { anyOf };
  const name = dataComponentName(schema);
  if (name === undefined) throw new Error('A guard refusal’s data schema needs an id');
  for (const [component, definition] of Object.entries($defs ?? {}))
    addComponent(schemas, component, definition);
  return { name, schema };
}

function componentOf(schemas: Record<string, Json>, { $ref }: ErrorBranch) {
  return $ref?.startsWith(COMPONENT_REF)
    ? (schemas[$ref.slice(COMPONENT_REF.length)] as ErrorEnvelope | undefined)
    : undefined;
}

function admitsOverlappingDataOf(
  schemas: Record<string, Json>,
  code: string,
  problem: ErrorName | undefined,
) {
  return (branch: ErrorBranch): boolean => {
    const properties = componentOf(schemas, branch)?.properties;
    return (
      properties?.code?.const === code &&
      (properties.data === undefined ||
        Object.keys(properties.data).length === 0 ||
        reachesOverlappingData(schemas, properties.data, problem, new Set()))
    );
  };
}

interface OpenDataComponent extends ErrorData {
  readonly additionalProperties?: unknown;
  readonly properties?: { readonly type?: { readonly const?: unknown } };
}

function reachesOverlappingData(
  schemas: Record<string, Json>,
  data: ErrorData | undefined,
  problem: ErrorName | undefined,
  seen: Set<string>,
): boolean {
  return dataBranchNames(data).some((name) => {
    if (name === undefined || name === PROBLEM_TYPE_ONLY || seen.has(name)) return false;
    if (name === 'InvalidRequestDetails') return true;
    seen.add(name);
    const component = schemas[name] as OpenDataComponent | undefined;
    if (
      problem !== undefined &&
      component?.additionalProperties !== false &&
      component?.properties?.type?.const === `${PROBLEM_TYPE_PREFIX}${problem}`
    )
      return true;
    return reachesOverlappingData(schemas, component, problem, seen);
  });
}

function statusOrder(key: string): number {
  return /^\d{3}$/.test(key) ? Number(key) : Number.POSITIVE_INFINITY;
}

function codeOnlyComponent(schemas: Record<string, Json>, code: string): string {
  const name = errorCodeComponentName(code);
  addComponent(schemas, name, {
    title: code,
    type: 'object',
    properties: {
      defined: { const: true },
      code: { const: code },
      message: { type: 'string' },
      data: {},
    },
    required: ['defined', 'code', 'message'],
  });
  return `${COMPONENT_REF}${name}`;
}

interface GuardComponent {
  readonly ref: string;
  readonly dataOptional: boolean;
}

interface GuardListing {
  readonly code: string;
  readonly problem: ErrorName | undefined;
  readonly component: GuardComponent | undefined;
  readonly missingBrain: GuardComponent | undefined;
  readonly headers: GuardRefusal['headers'];
}

interface PropertyConstraint {
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
}

interface DataComponentShape extends ErrorData {
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, PropertyConstraint | undefined>>;
}

function propertyAllows(constraint: PropertyConstraint | undefined, value: string): boolean {
  if (constraint === undefined) return true;
  if (constraint.const !== undefined) return constraint.const === value;
  if (constraint.enum !== undefined) return constraint.enum.includes(value);
  return true;
}

function componentAdmitsPayload(
  schema: DataComponentShape | undefined,
  payload: Readonly<Record<string, string>>,
): boolean {
  if (schema === undefined) return false;
  if (schema.required?.some((field) => !Object.hasOwn(payload, field))) return false;
  for (const [field, value] of Object.entries(payload))
    if (!propertyAllows(schema.properties?.[field], value)) return false;
  return true;
}

function dataAdmitsPayload(
  schemas: Record<string, Json>,
  data: ErrorData | undefined,
  payload: Readonly<Record<string, string>>,
  seen = new Set<string>(),
): boolean {
  if (data === undefined || Object.keys(data).length === 0) return true;
  return dataBranchNames(data).some((name) => {
    if (name === undefined || seen.has(name)) return false;
    if (name === PROBLEM_TYPE_ONLY) return Object.hasOwn(payload, 'type');
    seen.add(name);
    const component = schemas[name] as DataComponentShape | undefined;
    if (component?.$ref !== undefined || component?.anyOf !== undefined)
      return dataAdmitsPayload(schemas, component, payload, seen);
    return componentAdmitsPayload(component, payload);
  });
}

function admitsGuardRefusal(schemas: Record<string, Json>, listing: GuardListing) {
  const problem =
    listing.problem === undefined ? undefined : `${PROBLEM_TYPE_PREFIX}${listing.problem}`;
  return (branch: ErrorBranch): boolean => {
    const properties = componentOf(schemas, branch)?.properties;
    if (properties?.code?.const !== listing.code) return false;
    const { data } = properties;
    if (data === undefined || Object.keys(data).length === 0) return true;
    if (problem === undefined) return true;
    if (!dataAdmitsPayload(schemas, data, { type: problem })) return false;
    if (listing.code !== 'NOT_FOUND') return true;
    const nonTypeOnly = dataBranchNames(data).filter(
      (name): name is string => name !== undefined && name !== PROBLEM_TYPE_ONLY,
    );
    if (nonTypeOnly.length === 0) return true;
    return nonTypeOnly.some((name) =>
      dataAdmitsPayload(
        schemas,
        { $ref: `${COMPONENT_REF}${name}` },
        { type: problem, resource: 'brain' },
      ),
    );
  };
}

function namesMissingBrain(operation: GuardableOperation, listsNotFound: boolean): boolean {
  return listsNotFound || isFileTransferOperation(operation) || isAssetDownloadOperation(operation);
}

function listGuardRefusal(
  schemas: Record<string, Json>,
  operation: GuardableOperation,
  status: string,
  listing: GuardListing,
): void {
  const where = `${operation.operationId} ${status} response`;
  const responses = operation.responses ?? {};
  const response: GuardableResponse = responses[status] ?? {
    description: status,
    content: { 'application/json': { schema: { oneOf: [{ $ref: ERROR_BODY_REF }] } } },
  };
  const media = response.content?.['application/json'];
  const { oneOf, anyOf, ...rest } = media?.schema ?? {};
  const branches = oneOf ?? anyOf;
  if (
    media === undefined ||
    branches === undefined ||
    (oneOf !== undefined && anyOf !== undefined) ||
    Object.keys(rest).length > 0 ||
    branches.at(-1)?.$ref !== ERROR_BODY_REF
  )
    throw new Error(`${where} is not a JSON choice of errors that ends in ${ERROR_BODY_MODEL}`);
  const listed = branches.slice(0, -1);
  const listsCode = listed.some(
    (branch) => componentOf(schemas, branch)?.properties?.code?.const === listing.code,
  );
  const covered = listed.some(admitsGuardRefusal(schemas, listing));
  const ref =
    listing.component?.ref ??
    (covered
      ? undefined
      : listing.missingBrain !== undefined && namesMissingBrain(operation, listsCode)
        ? listing.missingBrain.ref
        : codeOnlyComponent(schemas, listing.code));
  if (ref !== undefined && !listed.some((branch) => branch.$ref === ref))
    media.schema = {
      [anyOf !== undefined ||
      listed.some(admitsOverlappingDataOf(schemas, listing.code, listing.problem)) ||
      (listsCode && (listing.component === undefined || listing.component.dataOptional))
        ? 'anyOf'
        : 'oneOf']: [...listed, { $ref: ref }, { $ref: ERROR_BODY_REF }],
    };
  for (const [name, header] of Object.entries(listing.headers))
    if (
      response.headers?.[name] !== undefined &&
      !isDeepStrictEqual(response.headers[name], header)
    )
      throw new Error(`${where} already declares a different ${name} header`);
  response.headers = { ...response.headers, ...structuredClone(listing.headers) };
  if (Object.keys(response.headers).length === 0) delete response.headers;
  operation.responses = Object.fromEntries(
    Object.entries({ ...responses, [status]: response }).sort(
      ([a], [b]) => statusOrder(a) - statusOrder(b) || 0,
    ),
  );
}

const REQUEST_ID_RESPONSE_HEADER = {
  description: 'The ID the server logged this failure under. Quote it when reporting the failure.',
  schema: { type: 'string' },
};

export function describeStatusResponses(paths: Record<string, Json>): void {
  for (const operation of documentOperations({ paths })) {
    const responses = operation.responses as Record<string, GuardableResponse> | undefined;
    for (const [status, response] of Object.entries(responses ?? {})) {
      if (response.description !== status || !/^\d{3}$/.test(status)) continue;
      const phrase = STATUS_CODES[status];
      if (!phrase) throw new Error(`Missing HTTP reason phrase for ${status}`);
      response.description = phrase;
    }
  }
}

export function declareCommonHeaders(paths: Record<string, Json>): void {
  for (const item of Object.values(paths))
    for (const value of Object.values(item as Record<string, Json>)) {
      if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
      const operation = value as GuardableOperation;
      if (!operation.parameters?.some((p) => p.in === 'header' && p.name === 'If-Match'))
        operation.parameters = [...(operation.parameters ?? []), ifMatchParameter()];
      const response = operation.responses?.['500'];
      if (response === undefined) continue;
      response.headers = { ...response.headers, 'x-request-id': REQUEST_ID_RESPONSE_HEADER };
    }
}

export function errorChoicesAsAnyOf(paths: Record<string, Json>): void {
  for (const item of Object.values(paths))
    for (const value of Object.values(item as Record<string, Json>)) {
      if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
      for (const response of Object.values((value as GuardableOperation).responses ?? {})) {
        const schema = response.content?.['application/json']?.schema;
        const branches = schema?.oneOf;
        if (schema === undefined || branches?.at(-1)?.$ref !== ERROR_BODY_REF) continue;
        delete schema.oneOf;
        schema.anyOf = branches;
      }
    }
}

function giveMeaning(meanings: Map<string, string>, name: string, meaning: string): void {
  if (meanings.has(name) && meanings.get(name) !== meaning)
    throw new Error(`Two guard refusals give ${name} different meanings`);
  meanings.set(name, meaning);
}

function inlineGuardData(schemas: Record<string, Json>, data: z.ZodType): Json {
  const {
    $defs,
    $schema: _dialect,
    ...schema
  } = JSON.parse(
    JSON.stringify(z.toJSONSchema(data, { io: 'output' })).replaceAll(
      '"#/$defs/',
      `"${COMPONENT_REF}`,
    ),
  ) as Record<string, Json> & { readonly $defs?: Record<string, Json> };
  for (const [component, definition] of Object.entries($defs ?? {}))
    addComponent(schemas, component, definition);
  return schema;
}

function causeGuardComponent(schemas: Record<string, Json>, code: CauseCode): GuardComponent {
  const name = errorCodeComponentName(code);
  const data: z.ZodType | undefined = CAUSES[code].data;
  const dataOptional = data === undefined || data.safeParse(undefined).success;
  if (!Object.hasOwn(schemas, name))
    addComponent(schemas, name, {
      title: code,
      type: 'object',
      properties: {
        defined: { const: true },
        code: { const: code },
        message: { type: 'string' },
        data: data === undefined ? {} : inlineGuardData(schemas, data),
      },
      required: dataOptional
        ? ['defined', 'code', 'message']
        : ['defined', 'code', 'message', 'data'],
    });
  return { ref: `${COMPONENT_REF}${name}`, dataOptional };
}

const MISSING_BRAIN_MEANING = 'The brain does not exist or you cannot reach it.';

const MissingBrainSchema = z
  .object({
    resource: z.literal('brain').meta({ description: 'Always `brain`.' }),
    type: z
      .literal(problemType('unknown-brain'))
      .meta({ description: problemTypeField.type.description }),
  })
  .meta({ id: 'MissingBrain', description: MISSING_BRAIN_MEANING });

export type ListedError = Pick<
  GuardRefusal,
  'code' | 'data' | 'headers' | 'appliesTo' | 'problem' | 'meaning'
>;

function guardComponent(
  schemas: Record<string, Json>,
  guard: ListedError,
  meanings: Map<string, string>,
): GuardComponent | undefined {
  if (isCauseCode(guard.code)) return causeGuardComponent(schemas, guard.code);
  if (guard.data === undefined) {
    if (guard.meaning !== undefined)
      giveMeaning(meanings, errorCodeComponentName(guard.code), guard.meaning);
    return undefined;
  }
  const data = guardData(schemas, guard.data);
  const name = `${errorCodeComponentName(guard.code)}${data.name}`;
  if (guard.meaning !== undefined || !Object.hasOwn(schemas, name) || meanings.has(name))
    giveMeaning(meanings, name, guard.meaning ?? GUARD_REFUSAL_MEANING);
  const dataOptional = guard.data.safeParse(undefined).success;
  addComponent(schemas, name, {
    title: guard.code,
    type: 'object',
    properties: {
      defined: { const: true },
      code: { const: guard.code },
      message: { type: 'string' },
      data: data.schema,
    },
    required: dataOptional
      ? ['defined', 'code', 'message']
      : ['defined', 'code', 'message', 'data'],
  });
  return { ref: `${COMPONENT_REF}${name}`, dataOptional };
}

export function publishGuardRefusals(
  paths: Record<string, Json>,
  schemas: Record<string, Json>,
  guards: readonly ListedError[],
): ReadonlyMap<string, string> {
  if (!Object.hasOwn(schemas, ERROR_BODY_MODEL))
    throw new Error(`No ${ERROR_BODY_MODEL} component to list guard refusals beside`);
  const meanings = new Map<string, string>();
  for (const guard of guards) {
    const component = guardComponent(schemas, guard, meanings);
    const missingBrain =
      guard === GUARD_REFUSALS['brain-not-found']
        ? guardComponent(
            schemas,
            { ...guard, data: MissingBrainSchema, meaning: MISSING_BRAIN_MEANING },
            meanings,
          )
        : undefined;
    const status = String(ERROR_STATUSES[guard.code]);
    let guarded = 0;
    for (const [path, item] of Object.entries(paths))
      for (const [method, value] of Object.entries(item as Record<string, Json>)) {
        if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
        const operation = value as GuardableOperation;
        if (
          !guard.appliesTo({
            operationId: operation.operationId,
            method: method.toUpperCase(),
            path,
            effect: operation['x-openknowledge']?.effect,
            signedOut: operation.security?.length === 0,
            localEndpoint:
              operation['x-openknowledge']?.permission?.requires?.kind === 'local-endpoint',
          })
        )
          continue;
        guarded += 1;
        listGuardRefusal(schemas, operation, status, {
          code: guard.code,
          problem: guard.problem,
          component,
          missingBrain,
          headers: guard.headers,
        });
      }
    if (guarded === 0) throw new Error(`The ${guard.code} guard refusal applies to no operation`);
  }
  return meanings;
}

function listsRetriedCause(schemas: Record<string, Json>, response: GuardableResponse): boolean {
  const schema = response.content?.['application/json']?.schema;
  return [...(schema?.oneOf ?? []), ...(schema?.anyOf ?? [])].some((branch) => {
    const retryable = causeOf(componentOf(schemas, branch)?.properties?.code?.const)?.retryable;
    return retryable !== undefined && retryable !== false;
  });
}

export function declareCauseRetryAfter(
  paths: Record<string, Json>,
  schemas: Record<string, Json>,
): void {
  for (const item of Object.values(paths))
    for (const value of Object.values(item as Record<string, Json>)) {
      if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
      for (const response of Object.values((value as GuardableOperation).responses ?? {}))
        if (listsRetriedCause(schemas, response) && response.headers?.['Retry-After'] === undefined)
          response.headers = { ...response.headers, ...structuredClone(RETRY_AFTER_HEADERS) };
    }
}

interface ParameterObject {
  readonly name: string;
  readonly in: string;
  example?: unknown;
}

interface MediaTypeObject {
  schema?: unknown;
  examples?: Record<string, { readonly summary: string; readonly value: unknown }>;
}

type ContentObject = Record<string, MediaTypeObject | undefined>;

interface OperationObject {
  readonly operationId?: string;
  readonly parameters?: readonly ParameterObject[];
  readonly requestBody?: { readonly content?: ContentObject };
  readonly responses?: Record<string, { readonly content?: ContentObject } | undefined>;
}

function jsonContent(content: ContentObject | undefined, where: string): MediaTypeObject {
  const media = content?.['application/json'];
  if (media === undefined) throw new Error(`${where} has no application/json content`);
  return media;
}

function exampleOperation(operation: OperationObject, example: PublicApiOperationExample): void {
  const where = String(operation.operationId);
  const { summary, input, output, errors } = example;
  if (input !== undefined) {
    const parameterNames = new Set<string>();
    for (const parameter of operation.parameters ?? []) {
      parameterNames.add(parameter.name);
      const value = input[parameter.name];
      if (value !== undefined) parameter.example = value;
    }
    if (operation.requestBody !== undefined) {
      const body = Object.entries(input).filter(([name]) => !parameterNames.has(name));
      jsonContent(operation.requestBody.content, `${where} request`).examples = {
        default: { summary, value: Object.fromEntries(body) },
      };
    }
  }
  if (output !== undefined) {
    const success = Object.entries(operation.responses ?? {}).find(([status]) =>
      status.startsWith('2'),
    );
    if (success === undefined) throw new Error(`${where} has no success response`);
    jsonContent(success[1]?.content, `${where} ${success[0]} response`).examples = {
      default: { summary, value: output },
    };
  }
  for (const [status, error] of Object.entries(errors ?? {}))
    jsonContent(operation.responses?.[status]?.content, `${where} ${status} response`).examples = {
      default: { summary: error.summary, value: error.value },
    };
}

type UnionBodyBranch = z.core.JSONSchema.JSONSchema;

export function preserveUnionRequestBodies(
  paths: Record<string, Json>,
  schemas: Record<string, Json>,
  procedures: readonly PublicApiProcedure[],
): void {
  for (const entry of procedures) {
    const input: z.ZodType | undefined = entry.input;
    if (
      entry.route.inputStructure === 'detailed' ||
      !(input instanceof z.ZodUnion || input instanceof z.ZodDiscriminatedUnion)
    )
      continue;
    const { $defs, ...schema } = JSON.parse(
      JSON.stringify(z.toJSONSchema(input, { io: 'input', unrepresentable: 'throw' })).replaceAll(
        '"#/$defs/',
        `"${COMPONENT_REF}`,
      ),
    ) as UnionBodyBranch & { $defs?: Record<string, UnionBodyBranch> };
    const pathKeys = [...entry.route.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
    const variants = schema.anyOf ?? schema.oneOf;
    if (variants === undefined) throw new Error(`${entry.route.operationId} has no union branches`);
    const named = new Set<string>();
    for (const variant of variants) {
      const name =
        typeof variant === 'object' && typeof variant.$ref === 'string'
          ? variant.$ref.slice(COMPONENT_REF.length)
          : undefined;
      if (name !== undefined) named.add(name);
      const branch = name === undefined ? variant : $defs?.[name];
      if (typeof branch !== 'object' || branch === null || branch.type !== 'object')
        throw new Error(`${entry.route.operationId} has a non-object compact union branch`);
      for (const key of pathKeys) {
        if (key === undefined) continue;
        delete branch.properties?.[key];
        if (branch.required !== undefined)
          branch.required = branch.required.filter((field) => field !== key);
      }
    }
    for (const [name, definition] of Object.entries($defs ?? {}))
      if (named.has(name)) schemas[name] = definition;
      else addComponent(schemas, name, definition);
    const item = paths[entry.route.path] as Record<string, OperationObject> | undefined;
    const operation = item?.[entry.route.method.toLowerCase()];
    jsonContent(operation?.requestBody?.content, `${entry.route.operationId} request`).schema =
      schema;
  }
}

export function addDocumentExamples(
  paths: Record<string, Json>,
  examples: readonly PublicApiOperationExample[],
): void {
  const operations = new Map(
    documentOperations({ paths }).map((operation) => [
      String(operation.operationId),
      operation as OperationObject,
    ]),
  );
  for (const example of examples) {
    const operationId = getOpenAPIMeta(example.procedure)?.operationId;
    const operation = operationId === undefined ? undefined : operations.get(operationId);
    if (operation === undefined) throw new Error(`No operation ${operationId} to example`);
    exampleOperation(operation, example);
  }
}

function isStringType(type: unknown): boolean {
  return type === 'string' || (Array.isArray(type) && type.includes('string'));
}

type SchemaOverride = NonNullable<
  NonNullable<ConstructorParameters<typeof ZodToJsonSchemaConverter>[0]>['override']
>;

export const withholdFromReference: SchemaOverride = ({ zodSchema, jsonSchema }) => {
  const withheld = REFERENCE_WITHHELD.get(zodSchema);
  if (withheld?.withhold === 'values' && Array.isArray(jsonSchema.enum)) {
    jsonSchema.enum = jsonSchema.enum.filter((value) => !withheld.values.includes(String(value)));
    jsonSchema.description = withheld.description;
  }
  const def = zodSchema._zod.def;
  if (def.type !== 'object' || jsonSchema.properties === undefined) return;
  for (const [key, field] of Object.entries(def.shape)) {
    if (REFERENCE_WITHHELD.get(field)?.withhold !== 'field') continue;
    delete jsonSchema.properties[key];
    jsonSchema.required = jsonSchema.required?.filter((name) => name !== key);
  }
};

export function stripRedundantFormatPatterns(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripRedundantFormatPatterns(item);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const record = node as Record<string, unknown>;
  if (
    isStringType(record.type) &&
    typeof record.format === 'string' &&
    STANDARD_STRING_FORMATS.has(record.format) &&
    typeof record.pattern === 'string'
  ) {
    delete record.pattern;
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === 'example' || key === 'examples') continue;
    stripRedundantFormatPatterns(value);
  }
}

export function documentOperations(document: {
  readonly paths?: object;
}): Record<string, unknown>[] {
  return Object.values(document.paths ?? {}).flatMap((item) =>
    Object.values(item ?? {})
      .filter((value) => typeof value === 'object' && value !== null && 'operationId' in value)
      .map((value) => value as Record<string, unknown>),
  );
}

const SCHEMA_DEFS_REF = '#/$defs/';

function liftDefs(node: unknown, schemas: Record<string, Json>): unknown {
  if (Array.isArray(node)) return node.map((item) => liftDefs(item, schemas));
  if (typeof node !== 'object' || node === null) return node;
  const { $defs, ...record } = node as Record<string, unknown>;
  for (const [name, schema] of Object.entries(($defs ?? {}) as Record<string, Json>))
    addSharedSchema(schemas, name, liftDefs(schema, schemas));
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      key === '$ref' && typeof value === 'string' && value.startsWith(SCHEMA_DEFS_REF)
        ? `${COMPONENT_REF}${value.slice(SCHEMA_DEFS_REF.length)}`
        : liftDefs(value, schemas),
    ]),
  );
}

function addSharedSchema(schemas: Record<string, Json>, name: string, schema: Json): void {
  if (Object.hasOwn(schemas, name) && canonicalJson(schemas[name]) !== canonicalJson(schema))
    throw new Error(`Two different schemas are registered as ${name}`);
  schemas[name] = schema;
}

export function mergeSchemaComponents<Schema>(
  ...sources: readonly Readonly<Record<string, Schema>>[]
): Record<string, Schema> {
  const schemas: Record<string, Schema> = {};
  for (const source of sources)
    for (const [name, schema] of Object.entries(source)) addSharedSchema(schemas, name, schema);
  return schemas;
}

export function liftSchemaDefs<T extends Record<string, Json>>(
  paths: T,
  schemas: Record<string, Json>,
): T {
  const lifted = liftDefs(paths, schemas) as T;
  for (const [name, schema] of Object.entries(schemas)) schemas[name] = liftDefs(schema, schemas);
  return lifted;
}

function pascalName(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('');
}

interface NamedBranch extends ErrorBranch {
  readonly allOf?: readonly (ErrorBranch & {
    readonly not?: unknown;
    readonly properties?: {
      readonly code?: { readonly enum?: readonly string[] };
      readonly data?: {
        readonly properties?: {
          readonly resource?: {
            readonly enum?: readonly string[];
            readonly [OPEN_ENUM_KEY]?: readonly string[];
          };
        };
      };
    };
  })[];
}

function branchModelNames(branch: NamedBranch): string[] {
  const [model, narrowing] = branch.allOf ?? [];
  if (branch.allOf?.some((member) => member.not !== undefined)) return [];
  if (model?.$ref === ERROR_BODY_REF)
    return (narrowing?.properties?.code?.enum ?? []).map(errorCodeComponentName);
  const ref = branch.$ref ?? model?.$ref;
  return ref?.startsWith(COMPONENT_REF) && ref !== ERROR_BODY_REF
    ? [ref.slice(COMPONENT_REF.length)]
    : [];
}

const MAX_COMPONENT_NAME = 80;

function responseNames(status: string, response: Record<string, unknown>) {
  const content = (response.content ?? {}) as Record<string, { schema?: Record<string, unknown> }>;
  const names = new Set<string>();
  const resources = new Set<string>();
  for (const media of Object.values(content)) {
    const schema = media.schema ?? {};
    const branches = (schema.oneOf ?? schema.anyOf ?? [schema]) as readonly NamedBranch[];
    for (const name of branches.flatMap(branchModelNames)) names.add(name);
    for (const branch of branches) {
      const resource = branch.allOf?.[1]?.properties?.data?.properties?.resource;
      for (const value of resource?.enum ?? resource?.[OPEN_ENUM_KEY] ?? []) resources.add(value);
    }
  }
  const models = [...names].join('Or');
  const base = !models
    ? response.description === UNLISTED_STATUS_DESCRIPTION
      ? 'UnlistedStatus'
      : `Status${status}`
    : names.size <= 3 && models.length <= MAX_COMPONENT_NAME
      ? models
      : `${pascalName(STATUS_CODES[status] ?? `Status${status}`)}Response`;
  const variants = [...names]
    .filter((name) => !base.startsWith(name))
    .map((name) => `${base}With${name}`);
  if (resources.size) variants.unshift(`${[...resources].map(pascalName).join('Or')}${base}`);
  return { base, variants };
}

function statusQualifier(base: string, status: string): string {
  return base === `Status${status}` ? '' : `Status${status}`;
}

function responseHeaderNames(response: Record<string, unknown>): string {
  const names = Object.keys((response.headers ?? {}) as Record<string, unknown>).map(pascalName);
  return names.length === 0 ? '' : `With${names.toSorted().join('And')}`;
}

interface SharedSite {
  readonly operationId?: string;
  readonly container: Record<string, unknown> | unknown[];
  readonly key: string | number;
  readonly value: Record<string, unknown>;
  readonly names: readonly [string, ...string[]];
  readonly numbered?: string;
  readonly variants?: readonly string[];
}

function parameterVariant(
  parameter: Record<string, unknown>,
  operations: readonly string[],
): string | undefined {
  const schema = parameter.schema as { pattern?: string; description?: string } | undefined;
  switch (parameter.name) {
    case 'brainId':
      if (operations.every((id) => /^brains_(imports|uploads)_/.test(id)))
        return 'FileTransferBrainId';
      if (schema?.description?.startsWith(BRAIN_ID_ONLY_DESCRIPTION)) return 'CloudBrainId';
      break;
    case 'assetId':
      if (operations.every((id) => id.endsWith('_download'))) return 'DownloadAssetId';
      return operations.every((id) => id.includes('_versions_'))
        ? 'VersionHistoryAssetId'
        : 'AssetId';
    case 'documentId':
      return operations.every((id) => id.includes('_access_')) ? 'AccessDocumentId' : 'DocumentId';
    case 'version':
      if (operations.every((id) => id.includes('_assets_'))) return 'AssetVersion';
      if (operations.every((id) => id.includes('_documents_'))) return 'DocumentVersion';
      break;
    case 'name':
      if (operations.every((id) => id.includes('_skills_'))) {
        if (operations.some((id) => id.endsWith('_reimport'))) return 'ImportedSkillName';
        return schema?.pattern === undefined ? 'SkillName' : 'WritableSkillName';
      }
      break;
    case 'If-Match':
      if (parameter.description === VERSION_IF_MATCH_HEADER.description) return 'VersionIfMatch';
      break;
    case SESSION_ID_HEADER:
      if (
        NO_CREDIT_SESSION_HEADERS.some(
          (header) =>
            header.name === SESSION_ID_HEADER && header.description === parameter.description,
        )
      )
        return 'UncreditedSessionId';
      if (
        AGENT_EDIT_IDENTITY_HEADERS.some(
          (header) =>
            header.name === SESSION_ID_HEADER && header.description === parameter.description,
        )
      )
        return 'EditSessionId';
      return 'AgentSessionId';
  }
  return undefined;
}

function contextLabel(parts: readonly string[], most = 3): string {
  const unique = [...new Set(parts)].sort();
  return unique.length <= most ? unique.map(pascalName).join('And') : '';
}

function contextualNames(group: readonly [SharedSite, ...SharedSite[]], kind: SharedComponentKind) {
  const site = group[0];
  const [base] = site.names;
  const operations = group.map(({ operationId }) => operationId ?? '').sort();
  const first = operations[0] ?? '';
  const names = [...site.names];
  if (first.includes('_')) {
    const parts = operations.map((id) =>
      id
        .replace(/^local_/, '')
        .replace(/^(?:device_|brains_)/, '')
        .split('_'),
    );
    const common = (parts[0] ?? []).filter((part) =>
      parts.every((tokens) => tokens.includes(part)),
    );
    const context = common.length
      ? pascalName(common.join('_'))
      : contextLabel(parts.map(([domain]) => domain ?? ''));
    const leaves = parts.map((tokens) => tokens.at(-1) ?? '');
    const actions = contextLabel(leaves);
    const wideActions = contextLabel(leaves, 4);
    const variant = kind === 'parameters' ? parameterVariant(site.value, operations) : undefined;
    names.push(
      variant ?? `${context}${base}`,
      `${context}${actions}${base}`,
      operations.every((id) => id.startsWith('brains_')) ? `Brain${base}` : base,
      ...(site.variants ?? []),
      ...(wideActions ? [`${wideActions}${base}`] : []),
    );
  }
  const bounded = names.filter((name) => name.length <= MAX_COMPONENT_NAME);
  const numbered = site.numbered ?? base;
  return { names: bounded, numbered: numbered.length <= MAX_COMPONENT_NAME ? numbered : base };
}

function countOf(names: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

function readableComponentNames(
  candidates: readonly { names: readonly string[]; numbered: string }[],
): string[] {
  const chosen = new Map<number, string>();
  let pending = candidates.map((_, index) => index);
  const depth = Math.max(0, ...candidates.map((site) => site?.names.length ?? 0));
  for (let level = 0; level < depth && pending.length > 0; level += 1) {
    const at = (index: number) => {
      const names = candidates[index]?.names ?? [''];
      return names[Math.min(level, names.length - 1)] ?? '';
    };
    const counts = countOf(pending.map(at));
    const taken = new Set(chosen.values());
    pending = pending.filter((index) => {
      const name = at(index);
      if (!name || counts.get(name) !== 1 || taken.has(name)) return true;
      chosen.set(index, name);
      return false;
    });
  }
  const taken = new Set(chosen.values());
  for (const index of pending) {
    const site = candidates[index];
    const name = site?.numbered ?? '';
    const stem = /\d$/.test(name) ? `${name}Variant` : name;
    let numbered = name;
    for (let ordinal = 2; taken.has(numbered); ordinal += 1) numbered = `${stem}${ordinal}`;
    if (!numbered || numbered.length > MAX_COMPONENT_NAME)
      throw new Error(`No short component name for ${name}`);
    taken.add(numbered);
    chosen.set(index, numbered);
  }
  return candidates.map((_, index) => chosen.get(index) ?? '');
}

function shareSites(
  sites: readonly SharedSite[],
  kind: SharedComponentKind,
  shared: Record<string, Json>,
): void {
  const groups = new Map<string, [SharedSite, ...SharedSite[]]>();
  for (const site of sites) {
    const key = canonicalJson(site.value);
    const group = groups.get(key);
    if (group) group.push(site);
    else groups.set(key, [site]);
  }
  const repeated = [...groups.entries()]
    .filter(([key, group]) => group.length > 1 && isWorthSharing(key))
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, group]) => group);
  const names = readableComponentNames(repeated.map((group) => contextualNames(group, kind)));
  for (const [index, group] of repeated.entries()) {
    const first = group[0];
    const name = names[index];
    if (name === undefined) continue;
    if (Object.hasOwn(shared, name)) throw new Error(`Two ${kind} components are named ${name}`);
    shared[name] = first.value;
    for (const site of group)
      (site.container as Record<string | number, unknown>)[site.key] = {
        $ref: `#/components/${kind}/${name}`,
      };
  }
}

export function shareRepeatedComponents<T extends { paths?: object; components?: object }>(
  document: T,
): T {
  const operations: Record<string, unknown>[] = [];
  const parameterLists: { list: unknown[]; operationId: string }[] = [];
  for (const item of Object.values(document.paths ?? {}) as Record<string, unknown>[]) {
    if (Array.isArray(item.parameters))
      parameterLists.push({ list: item.parameters, operationId: '' });
    for (const value of Object.values(item))
      if (typeof value === 'object' && value !== null && 'operationId' in value) {
        const operation = value as Record<string, unknown>;
        operations.push(operation);
        if (Array.isArray(operation.parameters))
          parameterLists.push({
            list: operation.parameters,
            operationId: String(operation.operationId),
          });
      }
  }
  const responses = operations.flatMap((operation) =>
    Object.entries((operation.responses ?? {}) as Record<string, Record<string, unknown>>).map(
      ([status, value]) => ({
        container: operation.responses as Record<string, unknown>,
        operationId: String(operation.operationId),
        status,
        value,
      }),
    ),
  );
  const components = { ...document.components } as Record<string, Record<string, Json>>;
  for (const kind of SHARED_COMPONENT_KINDS)
    if (components[kind] !== undefined)
      throw new Error(`The document already has components.${kind}`);
  const headers: Record<string, Json> = {};
  shareSites(
    responses.flatMap(({ value }) =>
      Object.entries((value.headers ?? {}) as Record<string, Record<string, unknown>>).map(
        ([name, header]) => ({
          container: value.headers as Record<string, unknown>,
          key: name,
          value: header,
          names: [pascalName(name)] as const,
        }),
      ),
    ),
    'headers',
    headers,
  );
  const shared: Partial<Record<SharedComponentKind, Record<string, Json>>> = { headers };
  shared.responses = {};
  shareSites(
    responses.map(({ container, status, value, operationId }) => {
      const { base, variants } = responseNames(status, value);
      const withHeaders = `${base}${responseHeaderNames(value)}`;
      return {
        container,
        operationId,
        key: status,
        value,
        names: [base, withHeaders, `${withHeaders}${statusQualifier(base, status)}`] as const,
        numbered: withHeaders,
        variants,
      };
    }),
    'responses',
    shared.responses,
  );
  shared.parameters = {};
  shareSites(
    parameterLists.flatMap(({ list, operationId }) =>
      list.map((value, index) => {
        const parameter = value as Record<string, unknown>;
        const base = pascalName(String(parameter.name ?? 'Parameter'));
        const model = (parameter.schema as ErrorBranch | undefined)?.$ref?.split('/').pop();
        return {
          container: list,
          operationId,
          key: index,
          value: parameter,
          names: [
            base,
            model ?? (parameter.example === undefined ? base : `${base}WithExample`),
          ] as const,
        };
      }),
    ),
    'parameters',
    shared.parameters,
  );
  for (const kind of SHARED_COMPONENT_KINDS) {
    const entries = Object.entries(shared[kind] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0) components[kind] = Object.fromEntries(entries);
  }
  return { ...document, components };
}

const UNION_KEYWORDS = ['anyOf', 'oneOf', 'allOf'] as const;

function isJsonObject(node: Json): node is Record<string, Json> {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
}

function unionLeaves(node: Json): Json[] {
  if (!isJsonObject(node)) return [];
  const branches = UNION_KEYWORDS.flatMap((keyword) => {
    const value = node[keyword];
    return Array.isArray(value) ? value : [];
  });
  return branches.length === 0 ? [node] : branches.flatMap(unionLeaves);
}

function referencedName(node: Json): string | undefined {
  return isJsonObject(node) && typeof node.$ref === 'string'
    ? node.$ref.split('/').pop()
    : undefined;
}

function reasonOf(node: Json): Record<string, Json> | undefined {
  if (!isJsonObject(node) || !isJsonObject(node.properties)) return undefined;
  const reason = node.properties.reason;
  return isJsonObject(reason) ? reason : undefined;
}

const REFUSAL_CAUSE_IDS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(REFUSAL_CAUSES).map(([reason, cause]) => [
    reason,
    String(z.globalRegistry.get(cause)?.id),
  ]),
);

export function refusalCausesDeclaredTwice(
  schemas: Readonly<Record<string, Json>>,
  variants: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(schemas)
    .flatMap(([name, schema]) =>
      unionLeaves(schema).flatMap((leaf) => {
        const declared = reasonOf(leaf)?.const;
        if (typeof declared !== 'string') return [];
        const cause = REFUSAL_CAUSE_IDS[declared];
        return cause === undefined ||
          cause === name ||
          `${cause}Refusal` === name ||
          variants[name] === declared
          ? []
          : [`${name} declares \`${declared}\`, which ${cause} publishes`];
      }),
    )
    .sort();
}

function errorDataComponents(schemas: Readonly<Record<string, Json>>): string[] {
  return Object.values(schemas).flatMap((schema) => {
    if (!isErrorEnvelopeComponent(schema)) return [];
    const { data } = schema.properties;
    if (!isJsonObject(data)) return [];
    return dataBranchNames(data).filter(
      (name): name is string => name !== undefined && name !== PROBLEM_TYPE_ONLY,
    );
  });
}

function reachableLeaves(
  schemas: Readonly<Record<string, Json>>,
  name: string,
  seen: Set<string>,
): { readonly owner: string; readonly leaf: Json }[] {
  if (seen.has(name)) return [];
  seen.add(name);
  return unionLeaves(schemas[name]).flatMap((leaf) => {
    const target = referencedName(leaf);
    return target === undefined ? [{ owner: name, leaf }] : reachableLeaves(schemas, target, seen);
  });
}

export function openRefusalReasons(
  schemas: Readonly<Record<string, Json>>,
  knownReasons: readonly string[],
): string[] {
  const seen = new Set<string>();
  const owners = errorDataComponents(schemas).flatMap((name) =>
    reachableLeaves(schemas, name, seen).flatMap(({ owner, leaf }) => {
      const reason = reasonOf(leaf);
      if (reason === undefined || reason.const !== undefined || reason.enum !== undefined)
        return [];
      const description = typeof reason.description === 'string' ? reason.description : '';
      return knownReasons.some((known) => description.includes(`\`${known}\``)) ? [owner] : [];
    }),
  );
  return [...new Set(owners)].sort();
}

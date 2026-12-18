import { SUPPORTED_DOC_EXTENSIONS } from '../constants/doc-extensions.ts';
import { SKILLS_SH_HOST } from '../constants/skills.ts';
import { SUPPORTED_LOCALES } from '../i18n/locales.ts';
import {
  canonicalJson,
  isReferenceAlias,
  isSingleValueSchema,
  isWorthSharing,
  SHARED_COMPONENT_MIN_BYTES,
} from '../openapi-components.ts';
import { ProblemTypeSchema } from '../schemas/api/_envelope.ts';
import { SETTINGS } from '../settings/list.ts';
import { ERROR_STATUSES } from './errors/causes/index.ts';
import {
  INCLUDE_TOTAL_COUNT,
  INCLUDE_TOTAL_COUNT_DESCRIPTION,
  LIST_TOTAL_COUNT_DESCRIPTION,
} from './list-count.ts';
import { DefaultOrderSchema, describeDefaultOrder } from './list-order.ts';
import {
  OTHER_SORT_SPELLINGS,
  SORT_BY,
  SORT_ORDERS,
  SORT_PARAMETERS,
  SORT_REFUSAL_CODES,
  SortByFieldsSchema,
} from './list-sort.ts';
import { PERMISSIONS_HEADING } from './permission.ts';
import { CLOSED_RESPONSE_ENUM, OPEN_ENUM_KEY } from './response-enum.ts';
import { CLOSED_RESPONSE_UNION, OPEN_UNION_KEY, UNKNOWN_KIND } from './response-union.ts';
import { STANDARD_STRING_FORMATS } from './string-formats.ts';

const COMPONENT_REF = /^#\/components\/schemas\/([^/]+)$/;
const LIST_OPERATION = /_list$/;
const SEARCH_OPERATION = /_search$/;
const SINGLE_GET_OPERATION = /_get$/;
const CHANGE_TOKEN_PARAMETER = 'changeToken';
const ADDRESSED_PATH = /\/\{[^/{}]+\}$/;
const PATH_PARAMETER = /\{[^/{}]+\}/g;
const PATH_PARAMETER_SEGMENT = /^\{[^/{}]+\}$/;
const INCLUDE_PARAMETER = /^include[A-Z]/;
const AT_NAME = /^[a-z][A-Za-z0-9]*At$/;
const COMPONENT_OF_KIND = /^#\/components\/([^/]+)\/([^/]+)$/;
const ISO_IN_NAME = /Iso|ISO/;
const TIME_WORDS: ReadonlySet<string> = new Set([
  'at',
  'timestamp',
  'ts',
  'date',
  'time',
  'datetime',
]);
const CHANGE_WORDS: ReadonlySet<string> = new Set([
  'created',
  'modified',
  'updated',
  'deleted',
  'published',
  'edited',
  'expires',
  'expired',
]);
const TIME_UNIT_WORDS: ReadonlySet<string> = new Set(['ms', 'millis', 'seconds', 'secs']);
const DEPRECATION_PHRASES = [
  'created before prefixed IDs',
  'the earlier form',
  'earlier name',
  'server from an earlier release',
  'servers from earlier releases',
  'current servers',
  'older clients',
  'retired',
  'legacy',
  'for compatibility',
] as const;
const INTERNAL_TERMS: readonly { readonly term: string; readonly pattern: RegExp }[] = [
  { term: 'OpenFGA', pattern: /\bopen[\s_-]?fga\b/i },
  { term: 'Durable Object', pattern: /\bdurable[\s_-]?objects?\b/i },
  { term: 'control plane', pattern: /\bcontrol[\s_-]?planes?\b/i },
  { term: 'brain object', pattern: /\bbrain[\s_-]?objects?\b/i },
  { term: 'outbox', pattern: /\boutbox(?:es)?\b/i },
  { term: 'reconciler', pattern: /\breconcilers?\b/i },
  { term: 'reconciliation sweep', pattern: /\breconciliation[\s_-]?sweeps?\b/i },
  { term: 'Cloudflare Worker', pattern: /\bcloudflare[\s_-]?workers?\b/i },
  { term: 'Neon', pattern: /\bneon\b/i },
  { term: 'R2', pattern: /\br2\b/i },
  { term: 'SQLite', pattern: /\bsqlite\b/i },
  { term: 'link table', pattern: /\blink[\s_-]?tables?\b/i },
  { term: 'committing transaction', pattern: /\bcommitting[\s_-]?transactions?\b/i },
  { term: 'execution generation', pattern: /\bexecution[\s_-]?generations?\b/i },
  { term: 'storage migration', pattern: /\bstorage[\s_-]?migrations?\b/i },
  { term: 'backfill', pattern: /\bback[\s_-]?fill(?:s|ed|ing)?\b/i },
  {
    term: 'created before prefixed IDs',
    pattern: /\bcreated[\s_-]?before[\s_-]?prefixed[\s_-]?ids\b/i,
  },
];
const PROSE_KEYS = ['description', 'summary'];
const EXAMPLE_KEYS = ['example', 'examples'];
const DECLARATION_MAPS = [
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'schemas',
  'parameters',
  'headers',
  'requestBodies',
  'responses',
  'securitySchemes',
  'links',
  'callbacks',
  'content',
  'encoding',
];
const OPERATION_DESCRIPTION_WORD_CAP = 80;
const FIELD_DESCRIPTION_WORD_CAP = 40;
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query'];
const ENUM_KEYS = ['enum', 'x-extensible-enum'];
const SNAKE_CASE_VALUE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const STANDARD_ENUM_VALUES: readonly string[] = [
  ...Object.keys(ERROR_STATUSES),
  ...SUPPORTED_LOCALES,
  ...HTTP_METHODS.map((method) => method.toUpperCase()),
  ...SUPPORTED_DOC_EXTENSIONS,
  '',
];
const REGISTERED_ENUM_VALUES: readonly string[] = [
  ...ProblemTypeSchema.options,
  ...SETTINGS.map(({ name }) => name),
  ...SORT_PARAMETERS,
];
const SORT_BY_SCHEMA = `parameters/query/${SORT_BY}/schema`;
const SORT_FIELD_VALUE = /^[a-z][A-Za-z0-9]*$/;
const OUTSIDE_PRODUCT_ENUM_VALUES: readonly string[] = ['claude-code', 'lm-studio', SKILLS_SH_HOST];
const EXEMPT_ENUM_VALUES: ReadonlySet<string> = new Set([
  ...STANDARD_ENUM_VALUES,
  ...REGISTERED_ENUM_VALUES,
  ...OUTSIDE_PRODUCT_ENUM_VALUES,
]);
const SUBSCHEMA_KEYWORDS = [
  'additionalItems',
  'additionalProperties',
  'allOf',
  'anyOf',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'oneOf',
  'prefixItems',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
];
const SUBSCHEMA_MAPS = [
  '$defs',
  'definitions',
  'dependentSchemas',
  'patternProperties',
  'properties',
];
const RECORD_ID_FIELD = /^(?:id|.+Id)$/;
const REFERENCE_KIND_FIELD = 'kind';
const ID_LIST_NAME = /^[a-z][A-Za-z0-9]*I[Dd]s$/;
const JSON_TYPES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'] as const;
const INERT_BESIDE_REF = ['description', 'title', 'examples', 'deprecated', '$comment'];
const INERT_BESIDE_UNION = ['discriminator', OPEN_UNION_KEY, CLOSED_RESPONSE_UNION];
const COMPOSITION_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else'];
const READ_COMPONENTS = ['schemas', 'parameters', 'requestBodies', 'responses'] as const;
const READ_EFFECT = 'read';
const NAME_WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g;
const NAME_QUALIFIER = 'with';
const LIST_PROPERTY = 'items';
const RECORD_VALUE_KEYWORDS = ['additionalProperties', 'unevaluatedProperties'];
const ITEMS_KEYWORD = 'items';
const RECORD_BRANCH_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const ALL_OF_KEYWORD = 'allOf';
const JSON_REPLY_MEDIA = 'application/json';
const SUCCESS_STATUS = /^2(?:\d\d|XX)$/;
const ERROR_BODY_FIELDS: readonly string[] = ['code', 'message', 'data'];
const ERROR_BODY_REQUIRED: readonly string[] = ['code', 'message'];
const PLAIN_TEXT_MEDIA = 'text/plain';
const METHOD_NOT_ALLOWED_STATUS = '405';
const HEAD_METHOD = 'head';
const INTERNAL_REPLY_FIELDS = [
  'deliveries',
  'deliveryId',
  'deliveryIds',
  'appliedRevision',
  'failureReason',
  'reopeningStartedAt',
  'elapsedMs',
  'jobId',
  'queueId',
] as const;
const INTERNAL_REPLY_FIELD_NAMES: ReadonlySet<string> = new Set(INTERNAL_REPLY_FIELDS);
const KEY_NAME_BRANCH_KEYWORDS = ['allOf', 'anyOf', 'oneOf'];
const INTERNAL_NAME_SAMPLE_KEYS: ReadonlySet<string> = new Set([
  'default',
  'description',
  'example',
  'examples',
  'summary',
  'title',
]);
const OMITTED_WHEN_KEY = 'x-openknowledge-omitted-when';
const OMISSION_CAUSES: readonly unknown[] = [
  'not_permitted',
  'not_supported',
  'not_applicable',
  'not_requested_in_body',
];
const WARNINGS_FIELD = 'warnings';
const WARNING_COMPONENT = 'Warning';
const REPLY_IN_PLACE_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'dependentSchemas'];
const CONDITION_KEYWORD = 'if';
const REPLY_CONDITIONAL_KEYWORDS = ['then', 'else'];
const REPLY_VALUE_KEYWORDS = [
  'prefixItems',
  'items',
  'contains',
  'unevaluatedItems',
  'patternProperties',
  'additionalProperties',
  'unevaluatedProperties',
];
const INCLUDE_PREFIX = 'include';
const INCLUDE_PARAMETER_FIELDS: Readonly<Record<string, readonly string[]>> = {
  includeDownloadLink: ['link', 'expiresAt'],
  includeContent: ['body', 'files', 'frontmatter'],
};
const OWN_ID_ALIASES = {
  DocumentInvitationManagement: ['invitationId'],
  DocumentInvitationPreview: ['invitationId'],
  WorkspaceInvitationPreview: ['invitationId'],
  Me: ['userId'],
  UploadRequestPending: ['requestId'],
} as const satisfies Readonly<Record<string, readonly string[]>>;
const SCHEMA_MAPS = ['properties', 'patternProperties', 'dependentSchemas'];
const ALIASABLE_RESOURCE_INPUT =
  /^(?:(?:workspace|brain)Ids?|[a-z][A-Za-z0-9]*(?:Workspace|Brain)Ids?)$/;
const WORKSPACE_PATH = /^\/v1\/workspaces\/\{workspaceId\}(?:\/|$)/;
const WORKSPACE_BRAIN_PATH = /^\/v1\/workspaces\/\{[^/{}]+\}\/brains\/\{brainId\}(?:\/|$)/;
const CANONICAL_BRAIN_PATH = /^\/v1\/brains\/\{brainId\}(?:\/|$)/;
const ACCEPTS_ALIAS_PHRASE = /\bID,?\s+or\s+(?:an\s+|the\s+current\s+or\s+a\s+former\s+)?alias\b/i;
const ID_ONLY_PHRASE = /\b(?:ID only|not an alias)\b/i;
const ALIAS_BRAIN_PATH_FORM = '/v1/workspaces/{workspaceId}/brains/{brainId}';
const VENDOR_HEADER = /^openknowledge(?:-[a-z0-9]+)+$/;
const STANDARD_HEADERS: ReadonlySet<string> = new Set(
  [
    'Accept-Ranges',
    'Allow',
    'baggage',
    'Cache-Control',
    'Content-Disposition',
    'Content-Length',
    'Content-Range',
    'Content-Type',
    'Deprecation',
    'ETag',
    'Idempotency-Key',
    'If-Match',
    'If-None-Match',
    'If-Range',
    'Last-Modified',
    'Location',
    'Mcp-Session-Id',
    'Range',
    'Retry-After',
    'Server-Timing',
    'Sunset',
    'traceparent',
    'tracestate',
    'WWW-Authenticate',
  ].map((name) => name.toLowerCase()),
);
const HEADER_NAME_EXCEPTIONS: ReadonlySet<string> = new Set([
  'x-request-id',
  'x-captcha-response',
  'x-retry-after',
]);
const VENDOR_EXTENSION = /^x-openknowledge(?:-[a-z0-9]+)*$/;
const OUTSIDE_TOOL_EXTENSIONS: ReadonlySet<string> = new Set([
  'x-displayName',
  'x-enumDescriptions',
  'x-extensible-enum',
  'x-stability-level',
  'x-sunset',
  'x-tagGroups',
]);
const EXTENSION_PREFIX = 'x-';
const DATA_KEYS = ['example', 'examples', 'default', 'const', 'enum'];
const SECURITY_KEY = 'security';
const NAME_MAP_KEYS: ReadonlySet<string> = new Set([
  '$defs',
  'callbacks',
  'content',
  'definitions',
  'dependentRequired',
  'dependentSchemas',
  'encoding',
  'headers',
  'links',
  'mapping',
  'parameters',
  'pathItems',
  'patternProperties',
  'properties',
  'requestBodies',
  'schemas',
  'scopes',
  'securitySchemes',
  'variables',
  'webhooks',
]);
const EXTENDABLE_MAP_KEYS: ReadonlySet<string> = new Set(['paths', 'responses']);

type Schema = Readonly<Record<string, unknown>>;
type Schemas = Readonly<Record<string, unknown>>;

export interface ListLimitException {
  readonly limitDefault?: number;
  readonly limitMax?: number;
}

export interface ListLimitPolicy {
  readonly limitDefault: number;
  readonly limitMax: number;
  readonly exceptions: Readonly<Record<string, ListLimitException>>;
}

export interface ApiPatternDocument {
  readonly name: string;
  readonly openapi: Readonly<Record<string, unknown>>;
}

interface PatternSource {
  readonly name: string;
  readonly openapi: Schema;
  readonly paths: Schema;
  readonly components: Schema;
  readonly schemas: Schemas;
}

interface DocumentOperation {
  readonly path: string;
  readonly method: string;
  readonly operation: Schema;
}

interface OperationContext {
  readonly operation: Schema;
  readonly operationId: string;
  readonly path: string;
  readonly limits: ListLimitPolicy;
  readonly countExceptions: ReadonlySet<string>;
  readonly location: string;
  readonly paged: boolean;
  readonly singleGets: SingleGets;
  readonly patchedCollections: ReadonlySet<string>;
  readonly listings: ReadonlyMap<string, readonly Schema[]>;
  readonly schemas: Schemas;
  read(node: unknown): Schema;
  alternatives(node: unknown): Schema[];
}

interface SingleGets {
  readonly shapes: ReadonlySet<string>;
  readonly components: ReadonlySet<string>;
}

function isSchema(node: unknown): node is Schema {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
}

function componentName(node: Schema): string | undefined {
  return typeof node.$ref === 'string' ? COMPONENT_REF.exec(node.$ref)?.[1] : undefined;
}

function namedComponent(node: unknown): string | undefined {
  if (!isSchema(node)) return undefined;
  const beside = Object.keys(node).filter(
    (keyword) => keyword !== '$ref' && !INERT_BESIDE_REF.includes(keyword),
  );
  return beside.length === 0 ? componentName(node) : undefined;
}

function reportsBesideRef(node: Schema, unevaluated: string[]): boolean {
  const beside = Object.keys(node).filter(
    (keyword) => keyword !== '$ref' && !INERT_BESIDE_REF.includes(keyword),
  );
  if (beside.length > 0) unevaluated.push(`a $ref with ${beside.join(' and ')} beside it`);
  return beside.length > 0;
}

function plainSchema(node: unknown, schemas: Schemas, unevaluated: string[]): Schema {
  const seen = new Set<string>();
  let current = node;
  while (isSchema(current)) {
    const schema = current;
    if (schema.$ref === undefined) {
      const composed = COMPOSITION_KEYWORDS.filter((keyword) => schema[keyword] !== undefined);
      if (composed.length === 0) return schema;
      unevaluated.push(composed.join(' and '));
      return {};
    }
    if (reportsBesideRef(schema, unevaluated)) return {};
    const name = componentName(schema);
    if (name === undefined || seen.has(name)) return schema;
    seen.add(name);
    current = schemas[name];
  }
  return {};
}

function alternativesOf(
  node: unknown,
  schemas: Schemas,
  unevaluated: string[],
  seen: ReadonlySet<string> = new Set(),
): Schema[] {
  if (!isSchema(node)) return [{}];
  if (node.$ref !== undefined) {
    if (reportsBesideRef(node, unevaluated)) return [{}];
    const name = componentName(node);
    if (name === undefined || seen.has(name)) return [node];
    return alternativesOf(schemas[name], schemas, unevaluated, new Set([...seen, name]));
  }
  const composed = COMPOSITION_KEYWORDS.filter((keyword) => node[keyword] !== undefined);
  const branches = [node.anyOf, node.oneOf].find(Array.isArray);
  if (composed.length !== 1 || branches === undefined)
    return [plainSchema(node, schemas, unevaluated)];
  const beside = Object.keys(node).filter(
    (keyword) =>
      !composed.includes(keyword) &&
      !INERT_BESIDE_REF.includes(keyword) &&
      !INERT_BESIDE_UNION.includes(keyword),
  );
  if (beside.length > 0) {
    unevaluated.push(`${beside.join(' and ')} beside ${composed.join(' and ')}`);
    return [{}];
  }
  return branches
    .flatMap((branch: unknown) => alternativesOf(branch, schemas, unevaluated, seen))
    .filter((branch) => !isNullBranch(branch));
}

function typesOf({ type }: Schema): ReadonlySet<string> {
  if (typeof type === 'string') return new Set([type]);
  if (Array.isArray(type)) return new Set(type.filter((entry) => typeof entry === 'string'));
  return new Set(JSON_TYPES);
}

function hasExactly(types: ReadonlySet<string>, ...expected: string[]): boolean {
  return types.size === expected.length && expected.every((type) => types.has(type));
}

function isNullBranch(branch: Schema): boolean {
  return hasExactly(typesOf(branch), 'null');
}

function responsesOf(operation: Schema): Schema {
  return isSchema(operation.responses) ? operation.responses : {};
}

function propertiesOf(schema: Schema): Schema {
  return isSchema(schema.properties) ? schema.properties : {};
}

function requiredOf(schema: Schema): readonly unknown[] {
  return Array.isArray(schema.required) ? schema.required : [];
}

function jsonSchemas(holder: unknown): unknown[] {
  if (!isSchema(holder) || !isSchema(holder.content)) return [];
  return Object.values(holder.content).flatMap((media) =>
    isSchema(media) && media.schema !== undefined ? [media.schema] : [],
  );
}

function queryParameter(operation: Schema, name: string): Schema | undefined {
  const found = parametersOf(operation).find(
    (candidate) => candidate.name === name && candidate.in === 'query',
  );
  return found !== undefined && found.required !== true ? found : undefined;
}

function isPageReply(reply: unknown, read: OperationContext['read']): boolean {
  const page = read(reply);
  const { items, nextCursor } = propertiesOf(page);
  return (
    hasExactly(typesOf(page), 'object') &&
    requiredOf(page).includes('items') &&
    requiredOf(page).includes('nextCursor') &&
    hasExactly(typesOf(read(items)), 'array') &&
    hasExactly(typesOf(read(nextCursor)), 'string', 'null')
  );
}

function branchFields(node: unknown, schemas: Schemas): Schema[] {
  return flattenUnionBranches([node], false, undefined, schemas).map(
    (leaf) => mergeFields(leaf.inherited, recordFields(leaf.schema, schemas)).properties,
  );
}

function successReplies(operation: Schema): unknown[] {
  return Object.entries(responsesOf(operation)).flatMap(([status, response]) =>
    SUCCESS_STATUS.test(status) ? jsonSchemas(response) : [],
  );
}

function returnsListPage(operation: Schema, schemas: Schemas): boolean {
  return successReplies(operation).some((reply) =>
    branchFields(reply, schemas).some(
      (properties) =>
        Object.hasOwn(properties, LIST_PROPERTY) && Object.hasOwn(properties, 'nextCursor'),
    ),
  );
}

function holdsFieldPath(
  node: unknown,
  path: readonly string[],
  schemas: Schemas,
  kinds?: readonly string[],
): boolean {
  const [name, ...rest] = path;
  if (name === undefined) return true;
  const branches = branchFields(node, schemas);
  const hasField = (properties: Schema) =>
    Object.hasOwn(properties, name) && holdsFieldPath(properties[name], rest, schemas);
  if (kinds === undefined) return branches.length > 0 && branches.every(hasField);
  return kinds.every((kind) => {
    const matching = branches.filter((branch) => kindLiteral(branch.kind, schemas) === kind);
    return matching.length > 0 && matching.every(hasField);
  });
}

function arrayItems(field: unknown, schemas: Schemas, seen: Set<Schema> = new Set()): Schema[] {
  const schema = followRefs(field, schemas);
  if (seen.has(schema)) return [];
  seen.add(schema);
  if (isSchema(schema.items)) return [schema.items];
  const branches = [schema.anyOf, schema.oneOf].find(Array.isArray);
  if (branches === undefined) return [];
  return branches
    .filter((branch: unknown) => !isNullSchemaNode(branch, schemas))
    .flatMap((branch: unknown) => arrayItems(branch, schemas, seen));
}

function listedRecordsHold(
  fields: readonly string[],
  { operation, schemas }: OperationContext,
  kinds?: readonly string[],
): boolean {
  const paths = fields.map((field) => field.split('.'));
  const branches = successReplies(operation).flatMap((reply) => branchFields(reply, schemas));
  return (
    branches.length > 0 &&
    branches.every((properties) => {
      const records = (
        Object.hasOwn(properties, LIST_PROPERTY)
          ? [properties[LIST_PROPERTY]]
          : Object.values(properties)
      ).flatMap((field) => arrayItems(field, schemas));
      return (
        records.length > 0 &&
        records.every((record) =>
          paths.every((path) => holdsFieldPath(record, path, schemas, kinds)),
        )
      );
    })
  );
}

function declaresDefaultOrder(context: OperationContext): boolean {
  const { operation } = context;
  const extension = operation['x-openknowledge'];
  if (!isSchema(extension) || typeof operation.description !== 'string') return false;
  const order = DefaultOrderSchema.safeParse(extension.defaultOrder);
  if (!order.success) return false;
  const statedOnce = operation.description.split(describeDefaultOrder(order.data)).length === 2;
  return (
    statedOnce &&
    (order.data.kind === 'natural' ||
      listedRecordsHold(
        order.data.keys.map(({ field }) => field),
        context,
      ))
  );
}

function isPaginated({ operation, read }: OperationContext): boolean {
  const cursor = queryParameter(operation, 'cursor');
  const replies = jsonSchemas(responsesOf(operation)['200']);
  return (
    cursor !== undefined &&
    hasExactly(typesOf(read(cursor.schema)), 'string') &&
    replies.length > 0 &&
    replies.every((reply) => isPageReply(reply, read))
  );
}

function numericLimit({ operation, read }: OperationContext): Schema | undefined {
  const limit = queryParameter(operation, 'limit');
  if (limit === undefined) return undefined;
  const schema = read(limit.schema);
  const types = typesOf(schema);
  return types.size > 0 && [...types].every((type) => type === 'integer' || type === 'number')
    ? schema
    : undefined;
}

function isItemsReply(reply: unknown, read: OperationContext['read']): boolean {
  const answer = read(reply);
  return (
    hasExactly(typesOf(answer), 'object') &&
    requiredOf(answer).includes('items') &&
    hasExactly(typesOf(read(propertiesOf(answer).items)), 'array')
  );
}

function answersWithItems({ operation, read }: OperationContext): boolean {
  const ok = responsesOf(operation)['200'];
  const media = isSchema(ok) && isSchema(ok.content) ? ok.content['application/json'] : undefined;
  return isSchema(media) && isItemsReply(media.schema, read);
}

function hasLimit(context: OperationContext): boolean {
  return numericLimit(context) !== undefined;
}

function hasLimitValues(context: OperationContext): boolean {
  const schema = numericLimit(context);
  if (schema === undefined) return true;
  const { limits, operationId } = context;
  const exception = limits.exceptions[operationId];
  const expectedDefault = exception?.limitDefault ?? limits.limitDefault;
  const expectedMaximum = exception?.limitMax ?? limits.limitMax;
  return (
    expectedDefault <= expectedMaximum &&
    schema.default === expectedDefault &&
    schema.maximum === expectedMaximum
  );
}

function okReply(operation: Schema): unknown[] {
  return jsonSchemas(responsesOf(operation)['200']);
}

function takesIncludeTotalCount({ operation, read }: OperationContext): boolean {
  const parameter = queryParameter(operation, INCLUDE_TOTAL_COUNT);
  if (parameter === undefined) return false;
  const schema = read(parameter.schema);
  return (
    hasExactly(typesOf(schema), 'boolean') && schema.description === INCLUDE_TOTAL_COUNT_DESCRIPTION
  );
}

function answersTotalCount({ operation, read }: OperationContext): boolean {
  const replies = okReply(operation);
  return (
    replies.length > 0 &&
    replies.every((reply) => {
      const page = read(reply);
      const counted = propertiesOf(page).totalCount;
      if (!isSchema(counted) || requiredOf(page).includes('totalCount')) return false;
      const schema = read(counted);
      return (
        hasExactly(typesOf(schema), 'integer') &&
        schema.minimum === 0 &&
        schema.description === LIST_TOTAL_COUNT_DESCRIPTION
      );
    })
  );
}

type TotalCountDeclaration = 'both' | 'neither' | 'partial';

function totalCountDeclaration(context: OperationContext): TotalCountDeclaration {
  const takes = takesIncludeTotalCount(context);
  const answers = answersTotalCount(context);
  if (takes && answers) return 'both';
  const named =
    queryParameter(context.operation, INCLUDE_TOTAL_COUNT) !== undefined ||
    okReply(context.operation).some(
      (reply) => propertiesOf(context.read(reply)).totalCount !== undefined,
    );
  return named ? 'partial' : 'neither';
}

function hasTotalCountContract(context: OperationContext): boolean {
  if (!context.paged) return true;
  const declared = totalCountDeclaration(context);
  if (declared === 'both') return true;
  return declared === 'neither' && context.countExceptions.has(context.location);
}

function listedCodes(node: unknown, schemas: Schemas, seen: Set<string>): Set<string> {
  const codes = new Set<string>();
  const visit = (entry: unknown) => {
    if (Array.isArray(entry)) {
      for (const item of entry) visit(item);
      return;
    }
    if (!isSchema(entry)) return;
    const name = componentName(entry);
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      visit(schemas[name]);
    }
    const code = isSchema(entry.properties) ? entry.properties.code : undefined;
    if (isSchema(code))
      for (const value of [code.const, ...(Array.isArray(code.enum) ? code.enum : [])])
        if (typeof value === 'string') codes.add(value);
    for (const [key, value] of Object.entries(entry)) if (key !== 'not') visit(value);
  };
  visit(node);
  return codes;
}

function enumValues(schema: Schema): readonly string[] | undefined {
  const values = schema.enum;
  return Array.isArray(values) &&
    values.length > 0 &&
    values.every((value) => typeof value === 'string')
    ? values
    : undefined;
}

function sortByHolds(
  context: OperationContext,
  parameter: Schema,
  firstField: string,
  declared: unknown,
): boolean {
  const schema = context.read(parameter.schema);
  const values = enumValues(schema);
  const fields = SortByFieldsSchema.safeParse(declared);
  if (values === undefined || !fields.success) return false;
  const named = Object.keys(fields.data);
  return (
    hasExactly(typesOf(schema), 'string') &&
    schema.default === firstField &&
    values.includes(firstField) &&
    values.length === named.length &&
    values.every((value) => {
      const backing = fields.data[value];
      if (backing === undefined) return false;
      return 'kinds' in backing
        ? listedRecordsHold(backing.fields, context, backing.kinds)
        : listedRecordsHold(backing, context);
    })
  );
}

function sortsAsDeclared(context: OperationContext): boolean {
  const { operation, read, schemas } = context;
  const query = parametersOf(operation).filter((parameter) => parameter.in === 'query');
  if (query.some(({ name }) => (OTHER_SORT_SPELLINGS as readonly unknown[]).includes(name)))
    return false;
  const named = query.filter(({ name }) => (SORT_PARAMETERS as readonly unknown[]).includes(name));
  const extension = isSchema(operation['x-openknowledge']) ? operation['x-openknowledge'] : {};
  if (named.length === 0)
    return (
      extension.sortBy === undefined &&
      !(isSchema(extension.defaultOrder) && extension.defaultOrder.sort !== undefined)
    );
  const sortBy = queryParameter(operation, SORT_BY);
  const sortOrder = queryParameter(operation, 'sortOrder');
  if (sortOrder === undefined || named.length !== (sortBy === undefined ? 1 : 2)) return false;
  const direction = read(sortOrder.schema);
  const directions = enumValues(direction);
  const order = DefaultOrderSchema.safeParse(extension.defaultOrder);
  if (directions === undefined || !order.success) return false;
  const first = order.data.kind === 'fields' ? order.data.keys[0] : order.data.sort;
  if (first === undefined || (order.data.kind === 'natural' && sortBy === undefined)) return false;
  const refusals = listedCodes(responsesOf(operation)['400'], schemas, new Set());
  return (
    hasExactly(typesOf(direction), 'string') &&
    hasExactly(new Set(directions), ...SORT_ORDERS) &&
    direction.default === first.direction &&
    (order.data.kind === 'natural' ||
      order.data.keys.every((key) => key.direction === first.direction)) &&
    (sortBy === undefined
      ? extension.sortBy === undefined
      : sortByHolds(context, sortBy, first.field, extension.sortBy)) &&
    SORT_REFUSAL_CODES.every((code) => refusals.has(code))
  );
}

function shapeKey(schema: Schema): string {
  return JSON.stringify(schema);
}

function couldBeRecord(node: unknown, schemas: Schemas, seen: Set<unknown> = new Set()): boolean {
  if (!isSchema(node)) return false;
  const item = followRefs(node, schemas);
  if (seen.has(item)) return false;
  seen.add(item);
  return (
    Object.keys(propertiesOf(item)).some((name) => RECORD_ID_FIELD.test(name)) ||
    COMPOSITION_KEYWORDS.some((keyword) => {
      const branches = item[keyword];
      return (Array.isArray(branches) ? branches : [branches]).some((branch) =>
        couldBeRecord(branch, schemas, seen),
      );
    })
  );
}

function mayHoldRecords(node: unknown, schemas: Schemas, seen: Set<unknown> = new Set()): boolean {
  if (!isSchema(node)) return false;
  const schema = followRefs(node, schemas);
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (isSchema(schema.items)) return couldBeRecord(schema.items, schemas);
  return COMPOSITION_KEYWORDS.some((keyword) => {
    const branches = schema[keyword];
    return (Array.isArray(branches) ? branches : [branches]).some((branch) =>
      mayHoldRecords(branch, schemas, seen),
    );
  });
}

function collectionHasSingleGet(
  node: unknown,
  { read, schemas, singleGets }: OperationContext,
): boolean {
  if (!mayHoldRecords(node, schemas)) return true;
  const collection = read(node);
  if (!isSchema(collection.items)) return true;
  const component = namedComponent(collection.items);
  if (component !== undefined && singleGets.components.has(component)) return true;
  return singleGets.shapes.has(shapeKey(read(collection.items)));
}

function hasSingleGet(context: OperationContext): boolean {
  return okReply(context.operation).every((reply) =>
    [reply, ...Object.values(propertiesOf(context.read(reply)))].every((collection) =>
      collectionHasSingleGet(collection, context),
    ),
  );
}

function parametersOf(operation: Schema): Schema[] {
  return (Array.isArray(operation.parameters) ? operation.parameters : []).filter(isSchema);
}

function takesNoChangeToken({ operation }: OperationContext): boolean {
  return !parametersOf(operation).some(({ name }) => name === CHANGE_TOKEN_PARAMETER);
}

function pathKey(path: string): string {
  return path.replace(PATH_PARAMETER, '{}');
}

function recordKey(node: unknown, schemas: Schemas): string {
  const seen = new Set<string>();
  let current = node;
  while (isSchema(current)) {
    const name = componentName(current);
    const beside = Object.keys(current).filter(
      (keyword) => keyword !== '$ref' && !INERT_BESIDE_REF.includes(keyword),
    );
    if (name === undefined || seen.has(name) || beside.length > 0) break;
    seen.add(name);
    current = schemas[name];
  }
  return shapeKey(isSchema(current) ? current : {});
}

function answersListedRecord({ operation, path, schemas, listings }: OperationContext): boolean {
  if (!ADDRESSED_PATH.test(path)) return true;
  const replies = okReply(operation);
  return replies.length > 0 && replies.every((reply) => listings.has(recordKey(reply, schemas)));
}

function includeParameters(operation: Schema): Set<string> {
  return new Set(
    parametersOf(operation).flatMap(({ name, in: location }) =>
      location === 'query' && typeof name === 'string' && INCLUDE_PARAMETER.test(name)
        ? [name]
        : [],
    ),
  );
}

function operationName(operation: Schema): string {
  return typeof operation.operationId === 'string' ? operation.operationId : '';
}

function unpairedIncludes(source: PatternSource): string[] {
  const listings = listingsOf(source);
  const found = new Set<string>();
  for (const { path, operation } of operationsOf(source)) {
    const get = operationName(operation);
    if (!SINGLE_GET_OPERATION.test(get) || !ADDRESSED_PATH.test(path)) continue;
    const own = includeParameters(operation);
    if (own.has(INCLUDE_TOTAL_COUNT)) found.add(ownedLocation('include', INCLUDE_TOTAL_COUNT, get));
    own.delete(INCLUDE_TOTAL_COUNT);
    for (const reply of okReply(operation))
      for (const list of listings.get(recordKey(reply, source.schemas)) ?? []) {
        const listed = includeParameters(list);
        listed.delete(INCLUDE_TOTAL_COUNT);
        for (const name of listed)
          if (!own.has(name)) found.add(ownedLocation('include', name, get));
        for (const name of own)
          if (!listed.has(name)) found.add(ownedLocation('include', name, operationName(list)));
      }
  }
  return [...found];
}

function pathIdsWithoutGet(source: PatternSource): string[] {
  const read = new Set(
    operationsOf(source)
      .filter(({ method }) => method === 'get')
      .map(({ path }) => pathKey(path)),
  );
  const unread = new Map<string, string>();
  for (const path of Object.keys(source.paths).sort()) {
    const segments = path.split('/');
    segments.forEach((segment, index) => {
      if (!PATH_PARAMETER_SEGMENT.test(segment)) return;
      const addressed = segments.slice(0, index + 1).join('/');
      const key = pathKey(addressed);
      if (!read.has(key) && !unread.has(key)) unread.set(key, `path:${addressed}`);
    });
  }
  return [...unread.values()];
}

function isRecordWithId(record: Schema): boolean {
  return (
    hasExactly(typesOf(record), 'object') &&
    Object.hasOwn(propertiesOf(record), 'id') &&
    requiredOf(record).includes('id')
  );
}

function answersWithOwnId({ operation, path, alternatives }: OperationContext): boolean {
  if (!ADDRESSED_PATH.test(path)) return true;
  const ok = responsesOf(operation)['200'];
  const media = isSchema(ok) && isSchema(ok.content) ? ok.content['application/json'] : undefined;
  if (!isSchema(media)) return false;
  const records = alternatives(media.schema);
  return records.length > 0 && records.every(isRecordWithId);
}

function nameWords(name: string): string[] {
  const words = (name.match(NAME_WORD) ?? []).map((word) => word.toLowerCase());
  const qualifier = words.indexOf(NAME_QUALIFIER);
  return qualifier > 0 ? words.slice(0, qualifier) : words;
}

function singularWord(word: string): string {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (/(?:ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  return word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
}

function singularWords(words: readonly string[]): string[] {
  const last = words.at(-1);
  return last === undefined ? [] : [...words.slice(0, -1), singularWord(last)];
}

function resourceWords(operationId: string): string[] {
  const segments = operationId.split('_');
  return singularWords(nameWords(segments.at(segments.length > 1 ? -2 : 0) ?? ''));
}

function ownIdNames(words: readonly string[]): string[] {
  return words.map((_, start) => {
    const [first = '', ...rest] = words.slice(start);
    return `${first}${rest.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join('')}Id`;
  });
}

function isReadOperation(method: string, operation: Schema): boolean {
  const extension = operation['x-openknowledge'];
  return method === 'get' || (isSchema(extension) && extension.effect === READ_EFFECT);
}

function jsonReply(operation: Schema): unknown[] {
  const ok = responsesOf(operation)['200'];
  const media = isSchema(ok) && isSchema(ok.content) ? ok.content[JSON_REPLY_MEDIA] : undefined;
  return isSchema(media) && media.schema !== undefined ? [media.schema] : [];
}

function recordFields(
  node: Schema,
  schemas: Schemas,
  seen: Set<Schema> = new Set(),
): { properties: Schema; required: readonly unknown[] } {
  if (seen.has(node)) return { properties: {}, required: [] };
  seen.add(node);
  let properties: Schema = propertiesOf(node);
  let required: readonly unknown[] = requiredOf(node);
  const absorb = (part: unknown): void => {
    if (!isSchema(part)) return;
    const inner = recordFields(part, schemas, seen);
    properties = { ...inner.properties, ...properties };
    required = [...new Set([...required, ...inner.required])];
  };
  const target = componentName(node);
  if (target !== undefined) absorb(schemas[target]);
  for (const branch of Array.isArray(node.allOf) ? node.allOf : []) absorb(branch);
  return { properties, required };
}

function holdsArray(node: Schema): boolean {
  const { type } = node;
  if (Array.isArray(type)) return type.includes('array');
  if (typeof type === 'string') return type === 'array';
  return isSchema(node.items);
}

function isPageSchema(node: Schema, schemas: Schemas): boolean {
  const items = propertiesOf(node).items;
  return isSchema(items) && typesOf(followRefs(items, schemas)).has('array');
}

function ownIdFields(component: string | undefined, words: readonly string[]): readonly string[] {
  if (component !== undefined && Object.hasOwn(OWN_ID_ALIASES, component))
    return OWN_ID_ALIASES[component as keyof typeof OWN_ID_ALIASES];
  return ownIdNames(words);
}

function recordLocation(field: string, owner: string, pointer: string | undefined): string {
  const segments = pointer === undefined ? [field, owner] : [field, owner, pointer];
  return `record${segments.map(literalSegment).join('')}`;
}

interface InheritedFields {
  readonly properties: Schema;
  readonly required: readonly unknown[];
}

interface RecordPlace {
  readonly owner: string;
  readonly pointer: string;
  readonly naming: readonly string[] | undefined;
  readonly checkable: boolean;
  readonly inherited: InheritedFields | undefined;
  readonly path: ReadonlySet<unknown>;
  readonly referenceRows?: boolean;
}

interface RecordWalk {
  readonly schemas: Schemas;
  readonly found: Set<string>;
}

function resolvedComponent(
  node: Schema,
  schemas: Schemas,
): { name: string; schema: Schema } | undefined {
  let name = componentName(node);
  if (name === undefined) return undefined;
  const seen = new Set<string>();
  let schema: unknown = schemas[name];
  while (isSchema(schema)) {
    const next = componentName(schema);
    if (next === undefined || seen.has(next)) break;
    seen.add(next);
    name = next;
    schema = schemas[next];
  }
  return { name, schema: isSchema(schema) ? schema : {} };
}

function mergeFields(...parts: readonly (InheritedFields | undefined)[]): InheritedFields {
  let properties: Schema = {};
  let required: readonly unknown[] = [];
  for (const part of parts) {
    if (part === undefined) continue;
    properties = { ...properties, ...part.properties };
    required = [...new Set([...required, ...part.required])];
  }
  return { properties, required };
}

function checkRecord(
  { schemas, found }: RecordWalk,
  node: Schema,
  owner: string,
  pointer: string | undefined,
  words: readonly string[],
  inherited: InheritedFields | undefined,
  component?: string,
  referenceRow = false,
): void {
  const { properties, required } = mergeFields(recordFields(node, schemas), inherited);
  if (referenceRow && Object.keys(properties).every(isReferenceField)) return;
  if (Object.hasOwn(properties, 'id') && required.includes('id')) return;
  const own = ownIdFields(component, words).find((field) => Object.hasOwn(properties, field));
  if (own !== undefined) found.add(recordLocation(own, owner, pointer));
}

function visitRecord({ schemas, found }: RecordWalk, node: unknown, place: RecordPlace): void {
  if (!isSchema(node) || place.path.has(node)) return;
  const path = new Set([...place.path, node]);
  const at = (from: string, segment: string): string =>
    from === '' ? segment : `${from}/${segment}`;
  const target = resolvedComponent(node, schemas);
  const words = target === undefined ? undefined : singularWords(nameWords(target.name));
  const page = target !== undefined && isPageSchema(target.schema, schemas);
  if (place.checkable) {
    if (target !== undefined && words !== undefined)
      checkRecord(
        { schemas, found },
        node,
        target.name,
        undefined,
        words,
        place.inherited,
        target.name,
      );
    else if (place.naming !== undefined)
      checkRecord(
        { schemas, found },
        node,
        place.owner,
        place.pointer,
        place.naming,
        place.inherited,
        undefined,
        place.referenceRows,
      );
  }
  const body: Schema = target === undefined ? node : target.schema;
  const inner: RecordPlace =
    page || target === undefined || words === undefined
      ? { ...place, inherited: undefined, path }
      : {
          owner: target.name,
          pointer: '',
          naming: words,
          checkable: place.checkable,
          inherited: undefined,
          path,
        };
  const itemsNaming = page ? (place.naming ?? words) : inner.naming;
  const enclosing = mergeFields(recordFields(node, schemas), place.inherited);
  for (const [name, value] of Object.entries(propertiesOf(body))) {
    const property = followRefs(value, schemas);
    const referenceRows = name !== LIST_PROPERTY && holdsArray(property);
    const naming =
      name === LIST_PROPERTY
        ? itemsNaming
        : referenceRows
          ? singularWords(nameWords(name))
          : undefined;
    visitRecord({ schemas, found }, value, {
      ...inner,
      checkable: true,
      naming,
      referenceRows,
      pointer: at(inner.pointer, `properties/${name}`),
    });
  }
  for (const keyword of [...RECORD_VALUE_KEYWORDS, ITEMS_KEYWORD])
    if (body[keyword] !== undefined)
      visitRecord({ schemas, found }, body[keyword], {
        ...inner,
        checkable: true,
        pointer: at(inner.pointer, keyword),
      });
  for (const keyword of RECORD_BRANCH_KEYWORDS) {
    const branches = body[keyword];
    if (!Array.isArray(branches)) continue;
    for (const [index, branch] of branches.entries())
      visitRecord({ schemas, found }, branch, {
        ...inner,
        checkable: keyword !== ALL_OF_KEYWORD,
        inherited: keyword === ALL_OF_KEYWORD ? undefined : enclosing,
        pointer: at(inner.pointer, `${keyword}/${index}`),
      });
  }
  if (target !== undefined)
    for (const [name, value] of Object.entries(propertiesOf(node)))
      visitRecord({ schemas, found }, value, {
        ...place,
        checkable: true,
        inherited: undefined,
        path,
        naming: name === LIST_PROPERTY ? place.naming : undefined,
        pointer: at(place.pointer, `properties/${name}`),
      });
}

function recordsWithoutOwnId(source: PatternSource): string[] {
  const walk: RecordWalk = { schemas: source.schemas, found: new Set() };
  for (const { method, operation } of operationsOf(source)) {
    if (!isReadOperation(method, operation)) continue;
    const owner = operationName(operation);
    const naming = resourceWords(owner);
    for (const reply of jsonReply(operation))
      visitRecord(walk, reply, {
        owner,
        pointer: '',
        naming,
        checkable: true,
        inherited: undefined,
        path: new Set(),
      });
  }
  return [...walk.found];
}

function everyRecordHas(
  field: string,
  collections: readonly unknown[],
  { read, alternatives, schemas }: OperationContext,
): boolean {
  const verdicts = collections.map((collection) => {
    if (!mayHoldRecords(collection, schemas)) return true;
    const { items } = read(collection);
    if (!isSchema(items)) return true;
    return alternatives(items)
      .filter((record) =>
        Object.keys(propertiesOf(record)).some((name) => RECORD_ID_FIELD.test(name)),
      )
      .every((record) => Object.hasOwn(propertiesOf(record), field));
  });
  return verdicts.every(Boolean);
}

function recordsCarryCreatedAt(context: OperationContext): boolean {
  return okReply(context.operation).every((reply) =>
    everyRecordHas(
      'createdAt',
      [reply, ...Object.values(propertiesOf(context.read(reply)))],
      context,
    ),
  );
}

function updatedRecordsCarryUpdatedAt(context: OperationContext): boolean {
  if (!context.patchedCollections.has(context.path)) return true;
  return okReply(context.operation).every((reply) =>
    everyRecordHas('updatedAt', [reply, propertiesOf(context.read(reply)).items], context),
  );
}

interface OperationRule {
  readonly name: string;
  readonly subject: 'list' | 'collection' | 'orderedCollection' | 'get' | 'operation';
  readonly expects: string;
  readonly holds: (context: OperationContext) => boolean;
}

interface DocumentRule {
  readonly name: string;
  readonly subject:
    | 'field'
    | 'record'
    | 'include'
    | 'path'
    | 'document'
    | 'value'
    | 'valueList'
    | 'union'
    | 'input'
    | 'schema'
    | 'header'
    | 'extension'
    | 'errorReply';
  readonly expects: string;
  readonly locations: (source: PatternSource) => readonly (string | ReachedFinding)[];
}

interface ReachedFinding {
  readonly location: string;
  readonly reachedBy: readonly string[];
}

const RULES = [
  {
    name: 'list-items',
    subject: 'collection',
    expects:
      'publishes a `200` `application/json` reply that is an object requiring an `items` array holding what it lists, with any other fields flat beside it',
    holds: answersWithItems,
  },
  {
    name: 'list-default-order',
    subject: 'orderedCollection',
    expects:
      'declares the order it answers in when the caller asks for none as `x-openknowledge.defaultOrder`, from the `defaultOrder` its `procedure` metadata gives, and carries the sentence `list-order.ts` renders from it once in its description. The declaration is either `fields`, fields that every record it lists holds, in each variant of its success reply under `items`, or under each of its arrays when it has no `items`, in comparison order, each with a direction, or `natural`, a named order with a reason, for an order no field holds, such as relevance or document order',
    holds: declaresDefaultOrder,
  },
  {
    name: 'list-sort',
    subject: 'orderedCollection',
    expects:
      'that takes sorting takes the optional string enum query `sortOrder`, exactly `asc` and `desc`, and may add the optional string enum query `sortBy`, both from `list-sort.ts`, the shared definition. Their defaults match the first key of `defaultOrder` (all keys in one direction) or the explicit `sort` of a natural order. Each `sortBy` value, including the default, declares its backing fields in `x-openknowledge.sortBy`. They must exist on every listed record or on every specified `kind`. It lists the `UNSUPPORTED_SORT` and `CURSOR_MISMATCH` codes in its `400` reply. No list takes a query parameter spelled `sort`, `order` or `direction` instead',
    holds: sortsAsDeclared,
  },
  {
    name: 'list-paginated',
    subject: 'list',
    expects:
      'takes an optional query `cursor` that is a string, and answers with an object that requires an `items` array and a `nextCursor` whose type allows exactly a string or `null`',
    holds: isPaginated,
  },
  {
    name: 'list-limit',
    subject: 'list',
    expects: 'takes an optional numeric query `limit`',
    holds: hasLimit,
  },
  {
    name: 'list-limit-values',
    subject: 'list',
    expects:
      'defaults its `limit` to 50 (`PAGE_LIMIT_DEFAULT`) and caps it at 100 (`PAGE_LIMIT_MAX`), unless `PAGINATION_EXCEPTIONS` records other values, with the default no higher than the cap',
    holds: hasLimitValues,
  },
  {
    name: 'list-include-total-count',
    subject: 'list',
    expects:
      'that pages with `cursor` takes the optional boolean query `includeTotalCount` and answers with an optional integer `totalCount` of at least 0 beside `items`, each published with its description from `list-count.ts`, the shared definition, unless it declares neither and `api-patterns.count-exceptions.json` lists it with a reason',
    holds: hasTotalCountContract,
  },
  {
    name: 'list-has-get',
    subject: 'list',
    expects:
      'whose records, under `items` or any other array of its reply, carry an `id` or `…Id` field has a single `_get` operation that answers exactly that record',
    holds: hasSingleGet,
  },
  {
    name: 'no-change-token',
    subject: 'operation',
    expects: 'takes no `changeToken` parameter',
    holds: takesNoChangeToken,
  },
  {
    name: 'get-has-id',
    subject: 'get',
    expects:
      'whose path ends in a path parameter, such as `/v1/workspaces/{workspaceId}`, publishes a `200` JSON reply that is an object requiring an `id` field, as is every branch of an `anyOf` or `oneOf` reply that is not `null`',
    holds: answersWithOwnId,
  },
  {
    name: 'record-has-id',
    subject: 'record',
    expects:
      "that a read answers in its `200` JSON reply, a `GET` or an operation whose `x-openknowledge` effect is `read`, at any depth, and whose own ID is a `…Id` field also requires `id`. Its own ID is the `<name>Id` field whose `<name>` is the record's name: a component's name in camel-case words up to a `With`, such as `threadId` or `commentThreadId` for `CommentThread` and `CommentThreadWithPassage`; the operation's resource made singular for a record held inline as the reply or under its `items`, such as `brainId` for the items of `local_brains_list`; the property made singular for a row of another array, such as `brainId` for the `brains` of a workspace invitation in `workspaces_invitations_get`; or a field `OWN_ID_ALIASES` names, such as `requestId` on `UploadRequestPending`. A `$ref` and its `allOf` at one place describe one record, a `$ref` to a page carries the list's name to its `items`, and any other `…Id` field points at another resource and keeps its name. A row written inline in an array other than `items`, whose fields are all `id`, `…Id` and `kind`, is a reference, as `reply-reference-objects` asks, not a record",
    locations: recordsWithoutOwnId,
  },
  {
    name: 'get-has-list',
    subject: 'get',
    expects:
      'whose path ends in a path parameter, such as `/v1/workspaces/{workspaceId}`, publishes a `200` reply schema and answers exactly the record a `_list` operation lists, under `items` or any other array of its reply',
    holds: answersListedRecord,
  },
  {
    name: 'include-on-list-and-get',
    subject: 'include',
    expects:
      "of a `_get` whose path ends in a path parameter is also taken by each `_list` operation that lists exactly the record the get answers, and each such list's `include…` parameter by the get, except `includeTotalCount`, which only a list takes",
    locations: unpairedIncludes,
  },
  {
    name: 'path-id-has-get',
    subject: 'path',
    expects:
      'that fills a whole segment of a published path, such as `{userId}` in `/v1/brains/{brainId}/members/{userId}`, is served by a `GET` at the path that ends with it',
    locations: pathIdsWithoutGet,
  },
  {
    name: 'timestamp-at-name',
    subject: 'field',
    expects:
      'that holds a time is named `…At` in camel case, such as `createdAt`, with no `Iso` or `ISO` in it. This check knows a time, with the word lists in `api-patterns.ts`, by a name whose last word, in camel or snake case, is a word `TIME_WORDS` lists, such as `created_at`, `createdDate` or `publishTime`; by `Iso` or `ISO` anywhere in a name; by a name whose last word is a unit `TIME_UNIT_WORDS` lists after such a word or after a word `CHANGE_WORDS` lists, such as `createdAtMs`; by a string whose name ends in a word `CHANGE_WORDS` lists, such as `modified`; or by `format: date-time` on every branch that is not `null`',
    locations: (source: PatternSource) => looseFields(source, timestampNameHolds, fieldOfOwner),
  },
  {
    name: 'timestamp-rfc3339',
    subject: 'field',
    expects:
      'that holds a time, which this check knows as `timestamp-at-name` does, is a string with `format: date-time`, on every branch of an `anyOf` or `oneOf` that is not `null`',
    locations: (source: PatternSource) => looseFields(source, timestampFormatHolds, fieldOfOwner),
  },
  {
    name: 'list-created-at',
    subject: 'list',
    expects:
      'whose records, under `items` or any other array of its reply, carry an `id` or `…Id` field gives each record a `createdAt` field',
    holds: recordsCarryCreatedAt,
  },
  {
    name: 'list-updated-at',
    subject: 'list',
    expects:
      'with a `PATCH` operation one path parameter below it, as `/v1/workspaces/{workspaceId}` sits below `/v1/workspaces`, gives an `updatedAt` field to each record that carries an `id` or `…Id` field under `items` or in a reply that is itself an array',
    holds: updatedRecordsCarryUpdatedAt,
  },
  {
    name: 'no-deprecation-notes',
    subject: 'document',
    expects:
      'has no `description` or `summary`, outside examples, that uses a phrase `DEPRECATION_PHRASES` lists for old IDs, routes, names, servers or clients, such as `created before prefixed IDs` or `the earlier form`',
    locations: deprecationNotes,
  },
  {
    name: 'no-internal-machinery',
    subject: 'document',
    expects:
      'has no `description` or `summary`, outside examples, that names internal machinery `INTERNAL_TERMS` lists, such as `OpenFGA`, `Durable Object`, `control plane`, `link table` or `created before prefixed IDs`, matched as whole words in any case, in the plural too, with a space, hyphen, underscore or nothing between its words, and reports each text by its JSON pointer with the operations that reach it',
    locations: internalMachinery,
  },
  {
    name: 'description-length',
    subject: 'document',
    expects: `has no operation \`description\` over ${OPERATION_DESCRIPTION_WORD_CAP} words before its generated \`${PERMISSIONS_HEADING}\` section, and no other \`description\` under \`paths\` or \`components\`, outside examples, schema data and security schemes, over ${FIELD_DESCRIPTION_WORD_CAP} words, counting words as whitespace-separated tokens, and reports each text by its JSON pointer, naming an operation's parameter by \`in\` and \`name\`, with the operations that reach it`,
    locations: descriptionLength,
  },
  {
    name: 'shared-components',
    subject: 'document',
    expects: `publishes each parameter, response header, response and object or union schema that it would repeat identically, at ${SHARED_COMPONENT_MIN_BYTES} bytes of JSON or more (\`SHARED_COMPONENT_MIN_BYTES\`), once under \`components\` and refers to it with \`$ref\`: a schema by registering its zod definition with \`.meta({ id })\`, and a parameter, header or response through the generator's \`shareRepeatedComponents\`, except an operation's list of errors, the union at the root of a \`4xx\` or \`5xx\` response body and each of its branches that narrows a shared model with \`allOf\`, inline arrays of references and a shared model composed with optional \`warnings\`, and publishes no single value, a string, number, boolean or enum, nullable or not, or a list of them, as a component of its own, and no component that is only another component's \`$ref\`, nullable or not, with its own description, so the API reference shows each field's type and description`,
    locations: unsharedRepeats,
  },
  {
    name: 'enum-value-snake-case',
    subject: 'value',
    expects:
      'that is a string in an `enum` or `x-extensible-enum`, or a string `const`, of a schema the document publishes, is lowercase `snake_case`, such as `already_exists`, or one lowercase word, such as `ready`, unless an outside standard spells it as `STANDARD_ENUM_VALUES` lists, an error code `ERROR_STATUSES` names, such as `BAD_REQUEST` or `PLAN_LIMIT`, a language tag in `SUPPORTED_LOCALES`, such as `pt-BR`, an HTTP method, such as `PUT`, a page file extension in `SUPPORTED_DOC_EXTENSIONS`, such as `.md`, or the empty `docExt` of a text document, whose `documentPath` holds its whole file name, or it names an identifier its own registry spells as `REGISTERED_ENUM_VALUES` lists, a problem type `ProblemTypeSchema` allows, a setting name in `SETTINGS` or a sort parameter in `SORT_PARAMETERS`, or it is a value of a query `sortBy`, which names a field the list sorts by in camelCase, such as `lastOpenedAt`, or it is an identifier another product defines as `OUTSIDE_PRODUCT_ENUM_VALUES` lists, the client name Claude Code sends to MCP servers, `claude-code`, the identifier LM Studio itself uses, `lm-studio`, or the `skills.sh` registry site, `SKILLS_SH_HOST`',
    locations: unsnakedEnumValues,
  },
  {
    name: 'reply-enum-declared',
    subject: 'valueList',
    expects:
      'in a `2xx` JSON reply, at any depth and through the `$ref`s it follows, uses `responseEnum` or `passthroughResponseEnum` to publish `x-extensible-enum` and matching `examples`, or `closedResponseEnum` to publish an `enum` marked `x-openknowledge-closed-enum: true`, never both. Use `passthroughResponseEnum` only when the server relays unfamiliar values. Mark it closed only when its values are fixed by definition or a client has no generic fallback for an unknown value, and open otherwise',
    locations: undeclaredReplyEnums,
  },
  {
    name: 'reply-union-declared',
    subject: 'union',
    expects:
      'in a `2xx` JSON reply, at any depth and through the `$ref`s it follows, is declared with `responseUnion`, which publishes it open as `x-openknowledge-open-union: true`, or with `closedResponseUnion`, which publishes it as `x-openknowledge-closed-union: true`, and never carries both; an open union has no branch whose `kind` is `unknown`, the kind clients read a row of a later kind as. Mark it closed only when its kinds are fixed by definition or a client has no generic fallback for an unknown kind, and open otherwise',
    locations: undeclaredReplyUnions,
  },
  {
    name: 'reply-field-required',
    subject: 'field',
    expects:
      'of an object in a `2xx` JSON reply is required, sent as `null` when it applies but has no value and as `[]` when it is a list with no items, unless it is left out because the caller did not ask for it, which each operation that answers it optional shows by taking the `include…` query parameter that switches it on, the one named after it, such as `includeUsage` for `usage`, or one `INCLUDE_PARAMETER_FIELDS` maps to it, such as `includeDownloadLink` for `expiresAt`, or because `x-openknowledge-omitted-when` declares a permission restriction (`not_permitted`), an unsupported host or operation (`not_supported`), an inapplicable state (`not_applicable`) or an option the request body did not select (`not_requested_in_body`), or because it is a `warnings` list with nothing to report, which it shows by declaring an inline array with `minItems: 1` and items referring to the shared `Warning` component that `warnings.ts` defines; a required field carries no such key',
    locations: replyFieldsLeftOutWithoutCause,
  },
  {
    name: 'union-kind-discriminator',
    subject: 'union',
    expects:
      'in a JSON request body or a `2xx` JSON reply, at any depth and through the `$ref`s it follows, requires `kind` on every non-`null` branch. Known branches use disjoint lowercase `snake_case` literals. An open reply may have one fallback whose `kind` excludes all known values with `not.enum`',
    locations: undiscriminatedObjectUnions,
  },
  {
    name: 'kind-is-discriminator',
    subject: 'field',
    expects:
      'named `kind`, in a JSON request body or a `2xx` JSON reply, at any depth and through the `$ref`s it follows, holds exactly one string literal (`const` or a single-value `enum`). Only the fallback branch of an open reply union may use `not.enum` to exclude known kinds',
    locations: kindFieldsOfSeveralKinds,
  },
  {
    name: 'union-branch-named',
    subject: 'union',
    expects:
      "in any schema a published document carries, error replies included, refers to each branch that declares fields of its own with a `$ref` to a component, registered with `.meta({ id })` where its zod schema is defined, so the API reference labels the branch with the component's name instead of `object`. A `null`, scalar or list branch, an object branch with no `properties` of its own, such as a map of further values, and the branches of an `anyOf` that only constrains its parent object's own fields, such as requiring at least one of `set` and `reset`, need no name",
    locations: unnamedUnionBranches,
  },
  {
    name: 'alias-input-documented',
    subject: 'input',
    expects:
      'in a path parameter, query parameter or JSON request body — named `workspaceId`, `workspaceIds`, `brainId`, `brainIds`, or ending in `WorkspaceId`, `BrainId`, `WorkspaceIds` or `BrainIds` — states unambiguously in its description whether it accepts an ID or an alias, or an ID only (not an alias): `/v1/workspaces/{workspaceId}` and `/v1/workspaces/{workspaceId}/brains/{brainId}` path parameters state they accept an ID or alias, and `/v1/brains/{brainId}` path parameters state they accept a brain ID only (not an alias) and point to `/v1/workspaces/{workspaceId}/brains/{brainId}` for the alias form',
    locations: undocumentedAliasInputs,
  },
  {
    name: 'format-no-redundant-pattern',
    subject: 'schema',
    expects:
      'whose string type carries a standard JSON Schema `format` (`STANDARD_STRING_FORMATS`, such as `date-time`, `email`, `hostname`, `uri` or `uuid`) omits a raw `pattern` regex',
    locations: redundantFormatPatterns,
  },
  {
    name: 'domain-format-hostname',
    subject: 'field',
    expects:
      'or parameter named `domain`, `companyDomain` or `canonicalHost` is a string with `format: hostname` (or `idn-hostname`) on every non-`null` branch, and every field or parameter named `domains` is an array whose `items` have `format: hostname` (or `idn-hostname`) on every non-`null` branch',
    locations: (source: PatternSource) => looseFields(source, domainFormatHolds, fieldOfOwner),
  },
  {
    name: 'reply-reference-objects',
    subject: 'field',
    expects:
      'of an object in a `2xx` JSON reply that refers to several resources is an array of objects, never an array of ID strings: an array named `…Ids`, such as `workspaceIds`, holds an ID string in no non-`null` branch, of the field or of its items. Each item is the whole resource or a reference holding only the IDs a client needs to fetch it, such as `workspaces: [{ workspaceId }]`, and `kind` when it can point at more than one kind of resource. `record-has-id` reads a row written inline in such an array, whose fields are all IDs and `kind`, as a reference, not a record',
    locations: idStringLists,
  },
  {
    name: 'no-internal-reply-fields',
    subject: 'field',
    expects: `of an object in a reply, success or error, at any depth and through the \`$ref\`s it follows, has no name \`INTERNAL_REPLY_FIELDS\` lists: ${INTERNAL_REPLY_FIELDS.map((name) => `\`${name}\``).join(', ')}. Each names how the server does its work, such as a delivery or job record, an internal counter or the time an internal step took, rather than what the caller can see or do; a caller reads \`status\` or a \`capabilities\` reason instead`,
    locations: internalReplyFields,
  },
  {
    name: 'header-name-prefix',
    subject: 'header',
    expects:
      'that a published document declares, as a header parameter, a response header or the header of an API key security scheme, is named lowercase `openknowledge-<name>` in kebab case, such as `openknowledge-auth-error`, with no `x-`, unless a standard defines it, as `STANDARD_HEADERS` lists, such as `Retry-After`, `Idempotency-Key` or `traceparent`, or it is a named exception `HEADER_NAME_EXCEPTIONS` lists: the generic `x-request-id`, and `x-captcha-response` and `X-Retry-After`, which better-auth defines',
    locations: unprefixedHeaders,
  },
  {
    name: 'extension-name-prefix',
    subject: 'extension',
    expects:
      'that a published document carries is named `x-openknowledge` or `x-openknowledge-<name>` in kebab case, such as `x-openknowledge-closed-enum`, unless another tool defines it, as `OUTSIDE_TOOL_EXTENSIONS` lists, such as `x-extensible-enum`, `x-stability-level` or `x-tagGroups`',
    locations: unprefixedExtensions,
  },
  {
    name: 'error-reply-body',
    subject: 'errorReply',
    expects:
      'that a published document declares with a body, at `4XX`, `5XX` or a single `4xx` or `5xx` status, is `application/json` and nothing else, and its schema is the `/v1` error body: an object whose fields are `code`, `message` and optionally `data`, requiring `code` and `message`, such as the `ErrorBody` component, a schema whose `allOf` includes one, or a union whose every branch is one, through `$ref`s to components. No error reply is `application/problem+json`. A reply with no body, such as a `416`, the replies of a `HEAD` operation, and a `405` sent only as `text/plain` are outside the rule',
    locations: errorRepliesOffTheErrorBody,
  },
] as const satisfies readonly (OperationRule | DocumentRule)[];

const SUBJECTS = {
  list: 'Every list',
  orderedCollection:
    'Every `_list` or `_search` operation, and any other whose success reply carries `items` and `nextCursor`,',
  collection: 'Every `_list` or `_search` operation',
  get: 'Every `_get` operation',
  operation: 'Every operation',
  field: 'Every field',
  record: 'Every record',
  include: 'Every `include…` query parameter',
  path: 'Every path parameter',
  document: 'Every published document',
  value: 'Every enum value',
  valueList: 'Every value list',
  union: 'Every object union',
  input: 'Every workspace or brain input',
  schema: 'Every schema',
  header: 'Every header',
  extension: 'Every specification extension',
  errorReply: 'Every error reply',
} as const;

interface OperationKind {
  readonly isList: boolean;
  readonly isOrderedCollection: boolean;
  readonly isSearch: boolean;
  readonly isSingleGet: boolean;
}

const APPLIES_TO: Readonly<Record<OperationRule['subject'], (kind: OperationKind) => boolean>> = {
  list: ({ isList }) => isList,
  orderedCollection: ({ isOrderedCollection }) => isOrderedCollection,
  collection: ({ isList, isSearch }) => isList || isSearch,
  get: ({ isSingleGet }) => isSingleGet,
  operation: () => true,
};

type PatternRule = (typeof RULES)[number];

export type ApiPatternRule = PatternRule['name'];

export const API_PATTERN_RULES: readonly ApiPatternRule[] = RULES.map(({ name }) => name);

export const API_PATTERN_RULE_EXPECTATIONS: readonly {
  readonly name: ApiPatternRule;
  readonly expects: string;
}[] = RULES.map(({ name, subject, expects }) => ({
  name,
  expects: `${SUBJECTS[subject]} ${expects}`,
}));

export interface ApiPatternViolation {
  readonly rule: ApiPatternRule;
  readonly location: string;
  readonly unevaluated?: string;
  readonly reachedBy?: readonly string[];
}

export interface ApiPatternReport {
  readonly violations: readonly ApiPatternViolation[];
  readonly lists: readonly string[];
  readonly uncountedLists: readonly string[];
}

export function isApiPatternRule(name: string): name is ApiPatternRule {
  return (API_PATTERN_RULES as readonly string[]).includes(name);
}

function followRefs(node: unknown, schemas: Schemas): Schema {
  const seen = new Set<string>();
  let current = node;
  while (isSchema(current)) {
    const name = componentName(current);
    if (name === undefined || seen.has(name)) return current;
    seen.add(name);
    current = schemas[name];
  }
  return {};
}

function everyBranchHolds(
  node: unknown,
  schemas: Schemas,
  holds: (schema: Schema) => boolean,
): boolean {
  const schema = followRefs(node, schemas);
  const branches = [schema.anyOf, schema.oneOf].find(Array.isArray);
  if (branches === undefined) return holds(schema);
  return branches
    .map((branch: unknown) => followRefs(branch, schemas))
    .filter((branch) => !isNullBranch(branch))
    .every((branch) => everyBranchHolds(branch, schemas, holds));
}

function someBranchHolds(
  node: unknown,
  schemas: Schemas,
  holds: (schema: Schema) => boolean,
): boolean {
  const schema = followRefs(node, schemas);
  const branches = [schema.anyOf, schema.oneOf].find(Array.isArray);
  if (branches === undefined) return holds(schema);
  return branches
    .map((branch: unknown) => followRefs(branch, schemas))
    .filter((branch) => !isNullBranch(branch))
    .some((branch) => someBranchHolds(branch, schemas, holds));
}

function isDateTime(schema: Schema): boolean {
  return schema.format === 'date-time';
}

function isString(schema: Schema): boolean {
  const types = typesOf(schema);
  return hasExactly(types, 'string') || hasExactly(types, 'string', 'null');
}

function timeNameKind(name: string): 'time' | 'change' | 'other' {
  const words = (name.match(NAME_WORD) ?? []).map((word) => word.toLowerCase());
  const last = words.at(-1) ?? '';
  if (TIME_UNIT_WORDS.has(last)) {
    const measured = words.at(-2) ?? '';
    return TIME_WORDS.has(measured) || CHANGE_WORDS.has(measured) ? 'time' : 'other';
  }
  if (TIME_WORDS.has(last)) return 'time';
  return CHANGE_WORDS.has(last) ? 'change' : 'other';
}

function holdsTime(name: string, node: unknown, schemas: Schemas): boolean {
  const kind = timeNameKind(name);
  return (
    kind === 'time' ||
    ISO_IN_NAME.test(name) ||
    (kind === 'change' && everyBranchHolds(node, schemas, isString)) ||
    everyBranchHolds(node, schemas, isDateTime)
  );
}

function timestampNameHolds(name: string, node: unknown, schemas: Schemas): boolean {
  return !holdsTime(name, node, schemas) || (AT_NAME.test(name) && !ISO_IN_NAME.test(name));
}

const DOMAIN_FIELD_NAMES: ReadonlySet<string> = new Set([
  'domain',
  'companyDomain',
  'domains',
  'canonicalHost',
]);

function isHostnameFormat(schema: Schema): boolean {
  return isString(schema) && (schema.format === 'hostname' || schema.format === 'idn-hostname');
}

function domainFormatHolds(name: string, node: unknown, schemas: Schemas): boolean {
  if (!DOMAIN_FIELD_NAMES.has(name)) return true;
  if (name === 'domains') {
    return everyBranchHolds(node, schemas, ({ items }) =>
      everyBranchHolds(items, schemas, isHostnameFormat),
    );
  }
  return everyBranchHolds(node, schemas, isHostnameFormat);
}

function isReferenceField(name: string): boolean {
  return RECORD_ID_FIELD.test(name) || name === REFERENCE_KIND_FIELD;
}

function holdsReferenceObjects(name: string, node: unknown, schemas: Schemas): boolean {
  const isIdString = (item: Schema) => isString(item) && ID_LIST_NAME.test(name);
  return !someBranchHolds(
    node,
    schemas,
    (schema) =>
      holdsArray(schema) &&
      isSchema(schema.items) &&
      someBranchHolds(schema.items, schemas, isIdString),
  );
}

function idStringLists(source: PatternSource): string[] {
  const found = new Set<string>();
  const { schemas } = source;
  const check = (name: string, value: unknown, owner: string) => {
    if (!holdsReferenceObjects(name, value, schemas)) found.add(fieldOfOwner(name, owner));
  };
  for (const { operation } of operationsOf(source)) {
    const owner = String(operation.operationId);
    for (const [status, response] of Object.entries(responsesOf(operation))) {
      if (!SUCCESS_STATUS.test(status) || !isSchema(response) || !isSchema(response.content))
        continue;
      const media = response.content[JSON_REPLY_MEDIA];
      if (isSchema(media)) visitFields(media.schema, schemas, owner, check);
    }
  }
  return [...found];
}

function namedKeys(node: Schema, schemas: Schemas): unknown[] {
  return [...Object.keys(propertiesOf(node)), ...keyNamesOf(node.propertyNames, schemas)];
}

function keyNamesOf(
  propertyNames: unknown,
  schemas: Schemas,
  seen: Set<unknown> = new Set(),
): unknown[] {
  if (!isSchema(propertyNames) || seen.has(propertyNames)) return [];
  seen.add(propertyNames);
  const target = componentName(propertyNames);
  return [
    ...ENUM_KEYS.flatMap((key) => {
      const values: unknown = propertyNames[key];
      return Array.isArray(values) ? values : [];
    }),
    propertyNames.const,
    ...(target === undefined ? [] : keyNamesOf(schemas[target], schemas, seen)),
    ...KEY_NAME_BRANCH_KEYWORDS.flatMap((keyword) => {
      const branches: unknown = propertyNames[keyword];
      return Array.isArray(branches)
        ? branches.flatMap((branch) => keyNamesOf(branch, schemas, seen))
        : [];
    }),
  ];
}

function walkInternalNames(
  node: unknown,
  schemas: Schemas,
  owner: string,
  found: Set<string>,
  seen: Set<unknown> = new Set(),
): void {
  if (Array.isArray(node)) {
    for (const item of node) walkInternalNames(item, schemas, owner, found, seen);
    return;
  }
  if (!isSchema(node) || seen.has(node)) return;
  seen.add(node);
  for (const name of namedKeys(node, schemas))
    if (typeof name === 'string' && INTERNAL_REPLY_FIELD_NAMES.has(name))
      found.add(fieldOfOwner(name, owner));
  const target = componentName(node);
  if (target !== undefined) walkInternalNames(schemas[target], schemas, target, found, seen);
  for (const [key, value] of Object.entries(node)) {
    if (SUBSCHEMA_MAPS.includes(key) && isSchema(value))
      for (const schema of Object.values(value))
        walkInternalNames(schema, schemas, owner, found, seen);
    else if (!INTERNAL_NAME_SAMPLE_KEYS.has(key))
      walkInternalNames(value, schemas, owner, found, seen);
  }
}

function internalReplyFields(source: PatternSource): string[] {
  const found = new Set<string>();
  for (const { operation } of operationsOf(source)) {
    const owner = String(operation.operationId);
    for (const response of Object.values(responsesOf(operation)))
      if (isSchema(response) && isSchema(response.content))
        for (const media of Object.values(response.content))
          if (isSchema(media))
            for (const schema of [media.schema, media.itemSchema])
              walkInternalNames(schema, source.schemas, owner, found);
  }
  return [...found];
}

export function internalToolOutputFields(contract: unknown): string[] {
  const found = new Set<string>();
  const tools = isSchema(contract) && isSchema(contract.tools) ? contract.tools : {};
  for (const [tool, definition] of Object.entries(tools)) {
    if (!isSchema(definition)) continue;
    walkInternalNames(definition.outputSchema, {}, tool, found);
    const outputs = isSchema(definition.operationOutputs) ? definition.operationOutputs : {};
    for (const [operation, schema] of Object.entries(outputs))
      walkInternalNames(schema, {}, `${tool}.${operation}`, found);
  }
  return [...found].sort();
}

function redundantFormatPatterns(source: PatternSource): string[] {
  const found = new Set<string>();
  walkDocumentSchemas(source, (node, owner, field) => {
    if (
      isString(node) &&
      typeof node.format === 'string' &&
      STANDARD_STRING_FORMATS.has(node.format) &&
      typeof node.pattern === 'string'
    ) {
      found.add(
        field === ''
          ? `format${literalSegment(node.format)}${literalSegment(owner)}`
          : `format${literalSegment(node.format)}${literalSegment(owner)}${literalSegment(field)}`,
      );
    }
  });
  return [...found];
}

function timestampFormatHolds(name: string, node: unknown, schemas: Schemas): boolean {
  const isTimeString = (schema: Schema) => isDateTime(schema) && isString(schema);
  return !holdsTime(name, node, schemas) || everyBranchHolds(node, schemas, isTimeString);
}

function ownedLocation(kind: string, name: string, owner: string): string {
  return `${kind}[${JSON.stringify(name)}][${JSON.stringify(owner)}]`;
}

function fieldOfOwner(name: string, owner: string): string {
  return ownedLocation('field', name, owner);
}

function deprecationNotes({ openapi }: PatternSource): string[] {
  const found = new Set<string>();
  visitProse(openapi, '#', (pointer, text) => {
    const prose = text.toLowerCase();
    for (const phrase of DEPRECATION_PHRASES)
      if (prose.includes(phrase.toLowerCase()))
        found.add(ownedLocation('text', phrase, proseOwner(openapi, pointer)));
  });
  return [...found];
}

function proseOwner(openapi: Schema, pointer: string): string {
  const [top = '', second = '', third = '', inside] = pointerTokens(pointer);
  if (top === 'components') return second === 'schemas' ? third : `${second}:${third}`;
  if (top === 'tags') {
    const tag = Array.isArray(openapi.tags) ? openapi.tags[Number(second)] : undefined;
    return isSchema(tag) && typeof tag.name === 'string' ? `tag:${tag.name}` : top;
  }
  const item = top === 'paths' && isSchema(openapi.paths) ? openapi.paths[second] : undefined;
  const operation = isSchema(item) ? item[third] : undefined;
  return inside !== undefined && isSchema(operation) && typeof operation.operationId === 'string'
    ? operation.operationId
    : top;
}

function visitProse(
  node: unknown,
  pointer: string,
  visit: (pointer: string, text: string) => void,
  declarations = false,
): void {
  if (Array.isArray(node)) {
    for (const [index, entry] of node.entries())
      visitProse(entry, pointerPath(pointer, String(index)), visit);
    return;
  }
  if (!isSchema(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const at = pointerPath(pointer, key);
    if (declarations) visitProse(value, at, visit);
    else if (PROSE_KEYS.includes(key) && typeof value === 'string') visit(at, value);
    else if (!DATA_KEYS.includes(key)) visitProse(value, at, visit, DECLARATION_MAPS.includes(key));
  }
}

function collectRefs(node: unknown, into: Set<string>, declarations = false): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectRefs(entry, into);
    return;
  }
  if (!isSchema(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (declarations) collectRefs(value, into);
    else if (key === '$ref' && typeof value === 'string') into.add(value);
    else if (!DATA_KEYS.includes(key)) collectRefs(value, into, DECLARATION_MAPS.includes(key));
  }
}

function sharedParametersUsed(item: Schema, operation: Schema, components: Schema): string[] {
  const own = parametersOf(operation).map((parameter) => resolveComponent(parameter, components));
  const shared: readonly unknown[] = Array.isArray(item.parameters) ? item.parameters : [];
  return shared.flatMap((parameter, index) => {
    if (!isSchema(parameter)) return [];
    const { name, in: location } = resolveComponent(parameter, components);
    return own.some((replacing) => replacing.name === name && replacing.in === location)
      ? []
      : [String(index)];
  });
}

function parameterKeyedPointer(source: PatternSource, pointer: string): string {
  const tokens = pointerTokens(pointer);
  const keyed: string[] = [];
  let node: unknown = source.openapi;
  for (const [index, token] of tokens.entries()) {
    const parameter = Array.isArray(node) ? node[Number(token)] : undefined;
    const resolved: Schema = isSchema(parameter)
      ? resolveComponent(parameter, source.components)
      : {};
    if (
      tokens[0] === 'paths' &&
      tokens[index - 1] === 'parameters' &&
      typeof resolved.in === 'string' &&
      typeof resolved.name === 'string'
    )
      keyed.push(resolved.in, resolved.name);
    else keyed.push(token);
    node = Array.isArray(node) ? node[Number(token)] : isSchema(node) ? node[token] : undefined;
  }
  return pointerPath('#', ...keyed);
}

function pointerTokens(pointer: string): string[] {
  return pointer
    .split('/')
    .slice(1)
    .map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function componentKey(pointer: string): string | undefined {
  const [top, kind, name] = pointerTokens(pointer);
  return top === 'components' && kind !== undefined && name !== undefined
    ? pointerPath('#', top, kind, name)
    : undefined;
}

function componentsReached(start: unknown, components: Schema): Set<string> {
  const refs = new Set<string>();
  collectRefs(start, refs);
  const reached = new Set<string>();
  for (const ref of refs) {
    const key = componentKey(ref);
    if (key === undefined || reached.has(key)) continue;
    reached.add(key);
    const [, kind = '', name = ''] = pointerTokens(key);
    const entries = components[kind];
    collectRefs(isSchema(entries) ? entries[name] : undefined, refs);
  }
  return reached;
}

function operationReach(source: PatternSource): (pointer: string) => string[] {
  const byComponent = new Map<string, Set<string>>();
  const byPath = new Map<string, Map<string, string>>();
  const bySharedParameter = new Map<string, Map<string, Set<string>>>();
  for (const [path, item] of Object.entries(source.paths)) {
    if (!isSchema(item)) continue;
    const methods = new Map<string, string>();
    const sharedUse = new Map<string, Set<string>>();
    const shared: readonly unknown[] = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isSchema(operation) || typeof operation.operationId !== 'string') continue;
      methods.set(method, operation.operationId);
      const kept = sharedParametersUsed(item, operation, source.components);
      for (const index of kept)
        sharedUse.set(index, (sharedUse.get(index) ?? new Set()).add(operation.operationId));
      const used = [operation, kept.map((index) => shared[Number(index)])];
      for (const key of componentsReached(used, source.components)) {
        const operations = byComponent.get(key) ?? new Set<string>();
        operations.add(operation.operationId);
        byComponent.set(key, operations);
      }
    }
    byPath.set(path, methods);
    bySharedParameter.set(path, sharedUse);
  }
  return (pointer) => {
    const [top, path = '', method = '', index = ''] = pointerTokens(pointer);
    const component = componentKey(pointer);
    if (component !== undefined) return [...(byComponent.get(component) ?? [])].sort();
    if (top !== 'paths') return [];
    if (method === 'parameters') return [...(bySharedParameter.get(path)?.get(index) ?? [])].sort();
    const methods = byPath.get(path) ?? new Map<string, string>();
    const own = methods.get(method);
    return own === undefined ? [...methods.values()].sort() : [own];
  };
}

function internalMachinery(source: PatternSource): ReachedFinding[] {
  const reach = operationReach(source);
  const found = new Map<string, ReachedFinding>();
  visitProse(source.openapi, '#', (pointer, text) => {
    for (const { term, pattern } of INTERNAL_TERMS) {
      const location = `internal${literalSegment(term)}${literalSegment(pointer)}`;
      if (pattern.test(text) && !found.has(location))
        found.set(location, { location, reachedBy: reach(pointer) });
    }
  });
  return [...found.values()];
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => word !== '').length;
}

function wordCap(
  pointer: string,
  text: string,
): { readonly cap: number; readonly counted: string } {
  const [top, kind, method, key, ...rest] = pointerTokens(pointer);
  if (
    top === 'paths' &&
    HTTP_METHODS.includes(method ?? '') &&
    key === 'description' &&
    rest.length === 0
  )
    return {
      cap: OPERATION_DESCRIPTION_WORD_CAP,
      counted: text.split(PERMISSIONS_HEADING)[0] ?? '',
    };
  const field = top === 'paths' || (top === 'components' && kind !== 'securitySchemes');
  return { cap: field ? FIELD_DESCRIPTION_WORD_CAP : Number.POSITIVE_INFINITY, counted: text };
}

function descriptionLength(source: PatternSource): ReachedFinding[] {
  const reach = operationReach(source);
  const found: ReachedFinding[] = [];
  visitProse(source.openapi, '#', (pointer, text) => {
    const { cap, counted } = wordCap(pointer, text);
    if (pointer.endsWith('/description') && wordCount(counted) > cap)
      found.push({
        location: `length${literalSegment(parameterKeyedPointer(source, pointer))}`,
        reachedBy: reach(pointer),
      });
  });
  return found;
}

interface RepeatSite {
  readonly owner: string;
  readonly field: string;
}

function siteKey({ owner, field }: RepeatSite): string {
  return `${owner}\u0000${field}`;
}

function enclosingFields(field: string): string[] {
  const fields: string[] = [];
  for (let at = field; at.includes('/'); ) {
    at = at.slice(0, at.lastIndexOf('/'));
    fields.push(at);
  }
  return fields;
}

function repeatLocations(
  kind: string,
  sites: ReadonlyMap<string, readonly RepeatSite[]>,
): string[] {
  const repeated = [...sites].filter(
    ([canonical, group]) => group.length > 1 && isWorthSharing(canonical),
  );
  const copies = new Set(repeated.flatMap(([, group]) => group.slice(1).map(siteKey)));
  const found: string[] = [];
  for (const [, group] of repeated) {
    const left = group.filter(
      ({ owner, field }) =>
        !enclosingFields(field).some((at) => copies.has(siteKey({ owner, field: at }))),
    );
    const first = left[0];
    if (first === undefined || left.length < 2) continue;
    found.push(`repeated${[kind, first.owner, first.field].map(literalSegment).join('')}`);
  }
  return found;
}

function addRepeatSite(sites: Map<string, RepeatSite[]>, value: unknown, site: RepeatSite): void {
  if (!isSchema(value) || (typeof value.$ref === 'string' && Object.keys(value).length === 1))
    return;
  const canonical = canonicalJson(value);
  sites.set(canonical, [...(sites.get(canonical) ?? []), site]);
}

const ERROR_STATUS = /^[45](?:\d\d|XX)$/;

const RESPONSE_COMPONENT_REF = '#/components/responses/';

function narrowsASharedModel(branch: unknown): boolean {
  const [base] = isSchema(branch) && Array.isArray(branch.allOf) ? branch.allOf : [];
  return isSchema(base) && typeof base.$ref === 'string';
}

function errorListSites(source: PatternSource): {
  readonly unions: ReadonlySet<string>;
  readonly narrowings: ReadonlySet<string>;
} {
  const unions = new Set<string>();
  const narrowings = new Set<string>();
  const sharedResponses = isSchema(source.components.responses) ? source.components.responses : {};
  const addBodies = (response: unknown, owner: string, field: string) => {
    if (!isSchema(response) || !isSchema(response.content)) return;
    for (const [mediaType, media] of Object.entries(response.content)) {
      const body = isSchema(media) ? media.schema : undefined;
      const root = pointerPath(field, 'content', mediaType, 'schema');
      for (const keyword of ['oneOf', 'anyOf']) {
        const branches = isSchema(body) ? body[keyword] : undefined;
        if (!Array.isArray(branches)) continue;
        unions.add(siteKey({ owner, field: root }));
        branches.forEach((branch: unknown, index) => {
          if (narrowsASharedModel(branch))
            narrowings.add(siteKey({ owner, field: pointerPath(root, keyword, String(index)) }));
        });
      }
    }
  };
  const errorResponses = new Set<string>();
  for (const item of Object.values(source.paths))
    for (const method of HTTP_METHODS) {
      const operation = isSchema(item) ? item[method] : undefined;
      if (!isSchema(operation)) continue;
      for (const [status, response] of Object.entries(responsesOf(operation))) {
        if (!ERROR_STATUS.test(status)) continue;
        const ref = isSchema(response) ? response.$ref : undefined;
        if (typeof ref === 'string' && ref.startsWith(RESPONSE_COMPONENT_REF))
          errorResponses.add(ref.slice(RESPONSE_COMPONENT_REF.length));
        else addBodies(response, String(operation.operationId), pointerPath('responses', status));
      }
    }
  for (const name of errorResponses) addBodies(sharedResponses[name], `responses:${name}`, '');
  return { unions, narrowings };
}

function isInlineWarningComposition(node: Schema, field: string): boolean {
  const part = (schema: unknown) =>
    isSchema(schema) &&
    schema.type === 'object' &&
    Object.keys(schema).length === 2 &&
    isSchema(schema.properties) &&
    Object.keys(schema.properties).length === 1 &&
    isSharedWarningList(WARNINGS_FIELD, schema.properties.warnings);
  if (field.endsWith('allOf/1') && part(node)) return true;
  return (
    Object.keys(node).length === 1 &&
    Array.isArray(node.allOf) &&
    node.allOf.length === 2 &&
    isReferenceAlias(node.allOf[0]) &&
    part(node.allOf[1])
  );
}

function unsharedRepeats(source: PatternSource): string[] {
  const objects = new Map<string, Map<string, RepeatSite[]>>(
    ['parameter', 'header', 'response'].map((kind) => [kind, new Map()]),
  );
  const add = (kind: string, value: unknown, owner: string, field: string) => {
    const sites = objects.get(kind);
    if (sites !== undefined) addRepeatSite(sites, value, { owner, field });
  };
  for (const [path, item] of Object.entries(source.paths)) {
    if (!isSchema(item)) continue;
    for (const parameter of parametersOf(item))
      add('parameter', parameter, path, pointerPath('parameters', String(parameter.name)));
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isSchema(operation)) continue;
      const owner = String(operation.operationId);
      for (const parameter of parametersOf(operation))
        add(
          'parameter',
          parameter,
          owner,
          pointerPath('parameters', String(parameter.in), String(parameter.name)),
        );
      for (const [status, response] of Object.entries(responsesOf(operation)))
        add('response', response, owner, pointerPath('responses', status));
    }
  }
  const copies = new Set<string>();
  const markCopies = (sites: ReadonlyMap<string, readonly RepeatSite[]>) => {
    for (const [canonical, group] of sites)
      if (group.length > 1 && isWorthSharing(canonical))
        for (const { owner, field } of group.slice(1)) copies.add(`${owner}\u0000${field}`);
  };
  markCopies(objects.get('response') ?? new Map());
  for (const item of Object.values(source.paths))
    for (const method of HTTP_METHODS) {
      const operation = isSchema(item) ? item[method] : undefined;
      if (!isSchema(operation)) continue;
      const owner = String(operation.operationId);
      for (const [status, response] of Object.entries(responsesOf(operation))) {
        const field = pointerPath('responses', status);
        if (copies.has(`${owner}\u0000${field}`) || !isSchema(response)) continue;
        const headers = isSchema(response.headers) ? response.headers : {};
        for (const [name, header] of Object.entries(headers))
          add('header', header, owner, pointerPath(field, 'headers', name));
      }
    }
  markCopies(objects.get('parameter') ?? new Map());
  markCopies(objects.get('header') ?? new Map());
  const insideCopy = (owner: string, field: string) => {
    for (let at = field; at !== ''; at = at.includes('/') ? at.slice(0, at.lastIndexOf('/')) : '')
      if (copies.has(`${owner}\u0000${at}`)) return true;
    return false;
  };
  const errorLists = errorListSites(source);
  const inErrorList = (owner: string, field: string) =>
    errorLists.unions.has(siteKey({ owner, field })) ||
    [field, ...enclosingFields(field)].some((at) =>
      errorLists.narrowings.has(siteKey({ owner, field: at })),
    );
  const schemas = new Map<string, RepeatSite[]>();
  walkDocumentSchemas(source, (node, owner, field) => {
    if (
      field === '' ||
      insideCopy(owner, field) ||
      inErrorList(owner, field) ||
      isSingleValueSchema(node) ||
      isReferenceAlias(node) ||
      (node.type === 'array' && isReferenceAlias(node.items)) ||
      isInlineWarningComposition(node, field)
    )
      return;
    addRepeatSite(schemas, node, { owner, field });
  });
  return [
    ...[...objects].flatMap(([kind, sites]) => repeatLocations(kind, sites)),
    ...repeatLocations('schema', schemas),
    ...Object.entries(source.schemas)
      .filter(([, schema]) => isSingleValueSchema(schema))
      .map(([name]) => `single-value${literalSegment(name)}`),
    ...Object.entries(source.schemas)
      .filter(([, schema]) => isReferenceAlias(schema))
      .map(([name]) => `alias${literalSegment(name)}`),
  ];
}

function declaredHeaderNames(source: PatternSource): Set<string> {
  const names = new Set<string>();
  const addParameters = (parameters: readonly Schema[]) => {
    for (const parameter of parameters)
      if (parameter.in === 'header' && typeof parameter.name === 'string')
        names.add(parameter.name);
  };
  const addResponseHeaders = (response: unknown) => {
    if (isSchema(response) && isSchema(response.headers))
      for (const name of Object.keys(response.headers)) names.add(name);
  };
  for (const { operation } of operationsOf(source)) {
    addParameters(parametersOf(operation));
    for (const response of Object.values(responsesOf(operation))) addResponseHeaders(response);
  }
  const componentsOf = (kind: string) => {
    const entries = source.components[kind];
    return isSchema(entries) ? Object.values(entries) : [];
  };
  addParameters(componentsOf('parameters').filter(isSchema));
  addParameters(
    componentsOf('securitySchemes')
      .filter(isSchema)
      .filter(({ type }) => type === 'apiKey'),
  );
  for (const response of componentsOf('responses')) addResponseHeaders(response);
  return names;
}

function unprefixedHeaders(source: PatternSource): string[] {
  return [...declaredHeaderNames(source)]
    .filter(
      (name) =>
        !VENDOR_HEADER.test(name) &&
        !STANDARD_HEADERS.has(name.toLowerCase()) &&
        !HEADER_NAME_EXCEPTIONS.has(name.toLowerCase()),
    )
    .map((name) => `header:${name}`);
}

function extensionKeys({ openapi }: PatternSource): Set<string> {
  const found = new Set<string>();
  const visit = (node: unknown, keys: 'fields' | 'names' | 'names-or-extensions'): void => {
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, 'fields');
      return;
    }
    if (!isSchema(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (keys !== 'names' && key.startsWith(EXTENSION_PREFIX)) found.add(key);
      else if (keys !== 'fields') visit(value, 'fields');
      else if (DATA_KEYS.includes(key)) continue;
      else if (key === SECURITY_KEY && Array.isArray(value))
        for (const requirement of value) visit(requirement, 'names');
      else if (!isSchema(value)) visit(value, 'fields');
      else if (EXTENDABLE_MAP_KEYS.has(key)) visit(value, 'names-or-extensions');
      else visit(value, NAME_MAP_KEYS.has(key) ? 'names' : 'fields');
    }
  };
  visit(openapi, 'fields');
  return found;
}

function unprefixedExtensions(source: PatternSource): string[] {
  return [...extensionKeys(source)]
    .filter((key) => !VENDOR_EXTENSION.test(key) && !OUTSIDE_TOOL_EXTENSIONS.has(key))
    .map((key) => `extension:${key}`);
}

function isStringSchema(
  node: unknown,
  schemas: Schemas,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (!isSchema(node)) return false;
  const name = componentName(node);
  if (name !== undefined)
    return !seen.has(name) && isStringSchema(schemas[name], schemas, new Set([...seen, name]));
  if (node.type !== undefined && !hasExactly(typesOf(node), 'string')) return false;
  if ('const' in node) return typeof node.const === 'string';
  if (Array.isArray(node.enum))
    return node.enum.length > 0 && node.enum.every((value) => typeof value === 'string');
  return node.type !== undefined && hasExactly(typesOf(node), 'string');
}

function hasErrorBodyFields(schema: Schema, schemas: Schemas, seen: ReadonlySet<string>): boolean {
  if (!hasExactly(typesOf(schema), 'object')) return false;
  const properties = propertiesOf(schema);
  const fields = Object.keys(properties);
  const required = requiredOf(schema);
  return (
    ERROR_BODY_REQUIRED.every(
      (field) =>
        fields.includes(field) &&
        required.includes(field) &&
        isStringSchema(properties[field], schemas, seen),
    ) && fields.every((field) => ERROR_BODY_FIELDS.includes(field))
  );
}

function isCompatibleErrorBodyMember(
  node: unknown,
  schemas: Schemas,
  seen: ReadonlySet<string>,
): boolean {
  if (!isSchema(node)) return false;
  const name = componentName(node);
  if (name !== undefined)
    return (
      !seen.has(name) &&
      isCompatibleErrorBodyMember(schemas[name], schemas, new Set([...seen, name]))
    );
  if (node.type !== undefined && !hasExactly(typesOf(node), 'object')) return false;
  const properties = propertiesOf(node);
  if (!Object.keys(properties).every((field) => ERROR_BODY_FIELDS.includes(field))) return false;
  if (
    !requiredOf(node).every(
      (field) => typeof field === 'string' && ERROR_BODY_FIELDS.includes(field),
    )
  )
    return false;
  if (
    ERROR_BODY_REQUIRED.some(
      (field) =>
        Object.hasOwn(properties, field) && !isStringSchema(properties[field], schemas, seen),
    )
  )
    return false;
  if (
    Array.isArray(node.allOf) &&
    !node.allOf.every((member) => isCompatibleErrorBodyMember(member, schemas, seen))
  )
    return false;
  return true;
}

function isErrorBody(
  node: unknown,
  schemas: Schemas,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (!isSchema(node)) return false;
  const name = componentName(node);
  if (name !== undefined)
    return !seen.has(name) && isErrorBody(schemas[name], schemas, new Set([...seen, name]));
  if (hasErrorBodyFields(node, schemas, seen)) return true;
  if (
    Array.isArray(node.allOf) &&
    node.allOf.some((member) => isErrorBody(member, schemas, seen)) &&
    node.allOf.every((member) => isCompatibleErrorBodyMember(member, schemas, seen))
  )
    return true;
  const branches = [node.anyOf, node.oneOf].find(Array.isArray);
  return (
    branches !== undefined &&
    branches.length > 0 &&
    branches.every((branch: unknown) => isErrorBody(branch, schemas, seen))
  );
}

function errorRepliesOffTheErrorBody(source: PatternSource): string[] {
  const found: string[] = [];
  for (const { method, operation } of operationsOf(source)) {
    if (method === HEAD_METHOD) continue;
    for (const [status, response] of Object.entries(responsesOf(operation))) {
      if (!ERROR_STATUS.test(status) || !isSchema(response) || !isSchema(response.content))
        continue;
      const media = Object.keys(response.content);
      if (media.length === 0) continue;
      if (status === METHOD_NOT_ALLOWED_STATUS && media.every((type) => type === PLAIN_TEXT_MEDIA))
        continue;
      const json = response.content[JSON_REPLY_MEDIA];
      if (media.length === 1 && isSchema(json) && isErrorBody(json.schema, source.schemas))
        continue;
      found.push(`${String(operation.operationId)} ${status}`);
    }
  }
  return found.sort();
}

function pointerPath(parent: string, ...names: readonly string[]): string {
  return [parent, ...names.map((name) => name.replaceAll('~', '~0').replaceAll('/', '~1'))]
    .filter((segment) => segment !== '')
    .join('/');
}

function literalSegment(text: string): string {
  return `[${JSON.stringify(text).replaceAll('*', '\\u002a')}]`;
}

function enumValuesOf(node: Schema): unknown[] {
  const listed = ENUM_KEYS.flatMap((key) => {
    const values = node[key];
    return Array.isArray(values) ? values : [];
  });
  return Object.hasOwn(node, 'const') ? [...listed, node.const] : listed;
}

type EnumValueReport = (value: unknown, owner: string, field: string) => void;

type DocumentSchemaVisitor = (node: Schema, owner: string, field: string) => void;

function walkSchemaNode(
  node: unknown,
  owner: string,
  field: string,
  visit: DocumentSchemaVisitor,
): void {
  if (!isSchema(node)) return;
  visit(node, owner, field);
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    const subschema = node[keyword];
    if (Array.isArray(subschema))
      subschema.forEach((branch: unknown, index) => {
        walkSchemaNode(branch, owner, pointerPath(field, keyword, String(index)), visit);
      });
    else walkSchemaNode(subschema, owner, pointerPath(field, keyword), visit);
  }
  for (const keyword of SUBSCHEMA_MAPS) {
    const byName = node[keyword];
    if (isSchema(byName))
      for (const [name, schema] of Object.entries(byName))
        walkSchemaNode(schema, owner, pointerPath(field, keyword, name), visit);
  }
}

function walkSchemaContent(
  holder: unknown,
  owner: string,
  field: string,
  visit: DocumentSchemaVisitor,
): void {
  if (!isSchema(holder) || !isSchema(holder.content)) return;
  for (const [mediaType, media] of Object.entries(holder.content))
    if (isSchema(media))
      walkSchemaNode(
        media.schema,
        owner,
        pointerPath(field, 'content', mediaType, 'schema'),
        visit,
      );
}

function walkSchemaParameter(
  parameter: unknown,
  owner: string,
  field: string,
  visit: DocumentSchemaVisitor,
): void {
  if (!isSchema(parameter)) return;
  walkSchemaNode(parameter.schema, owner, pointerPath(field, 'schema'), visit);
  walkSchemaContent(parameter, owner, field, visit);
}

function walkSchemaResponse(
  response: unknown,
  owner: string,
  field: string,
  visit: DocumentSchemaVisitor,
): void {
  walkSchemaContent(response, owner, field, visit);
  const headers = isSchema(response) && isSchema(response.headers) ? response.headers : {};
  for (const [name, header] of Object.entries(headers))
    walkSchemaParameter(header, owner, pointerPath(field, 'headers', name), visit);
}

function walkSchemaParameters(holder: Schema, owner: string, visit: DocumentSchemaVisitor): void {
  for (const parameter of parametersOf(holder))
    walkSchemaParameter(
      parameter,
      owner,
      pointerPath('parameters', String(parameter.in), String(parameter.name)),
      visit,
    );
}

function walkDocumentSchemas(
  { paths, components, schemas }: PatternSource,
  visit: DocumentSchemaVisitor,
): void {
  const entries = (kind: string) =>
    Object.entries(isSchema(components[kind]) ? (components[kind] as Schema) : {});
  for (const [name, schema] of Object.entries(schemas)) walkSchemaNode(schema, name, '', visit);
  for (const [name, parameter] of entries('parameters'))
    walkSchemaParameter(parameter, `parameters:${name}`, '', visit);
  for (const [name, header] of entries('headers'))
    walkSchemaParameter(header, `headers:${name}`, '', visit);
  for (const [name, body] of entries('requestBodies'))
    walkSchemaContent(body, `requestBodies:${name}`, '', visit);
  for (const [name, response] of entries('responses'))
    walkSchemaResponse(response, `responses:${name}`, '', visit);
  for (const [path, item] of Object.entries(paths)) {
    if (!isSchema(item)) continue;
    walkSchemaParameters(item, path, visit);
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isSchema(operation)) continue;
      const owner = String(operation.operationId);
      walkSchemaParameters(operation, owner, visit);
      walkSchemaContent(operation.requestBody, owner, 'requestBody', visit);
      for (const [status, response] of Object.entries(responsesOf(operation)))
        walkSchemaResponse(response, owner, pointerPath('responses', status), visit);
    }
  }
}

function enumDeclarations(source: PatternSource, report: EnumValueReport): void {
  walkDocumentSchemas(source, (node, owner, field) => {
    for (const value of enumValuesOf(node)) report(value, owner, field);
  });
}

function unsnakedEnumValues(source: PatternSource): string[] {
  const found = new Set<string>();
  enumDeclarations(source, (value, owner, field) => {
    if (typeof value !== 'string' || SNAKE_CASE_VALUE.test(value) || EXEMPT_ENUM_VALUES.has(value))
      return;
    if (field === SORT_BY_SCHEMA && SORT_FIELD_VALUE.test(value)) return;
    const segments = [value, owner, ...(field === '' ? [] : [field])];
    found.add(`value${segments.map(literalSegment).join('')}`);
  });
  return [...found];
}

function replyEnumHolds(node: Schema): boolean {
  const closed = node[CLOSED_RESPONSE_ENUM] === true;
  if (Array.isArray(node[OPEN_ENUM_KEY])) return !closed && !Array.isArray(node.enum);
  return !Array.isArray(node.enum) || closed;
}

function excludedKinds(kind: unknown): string[] | undefined {
  if (!isSchema(kind) || kind.type !== 'string' || !isSchema(kind.not)) return undefined;
  const values = kind.not.enum;
  return Array.isArray(values) &&
    values.length > 0 &&
    values.every((value) => typeof value === 'string')
    ? values
    : undefined;
}

function walkReplyEnums(
  node: unknown,
  owner: string,
  field: string,
  schemas: Schemas,
  report: (owner: string, field: string) => void,
  seen: Set<string>,
): void {
  if (!isSchema(node)) return;
  if (!replyEnumHolds(node)) report(owner, field);
  const target = componentName(node);
  if (target !== undefined && !seen.has(target)) {
    seen.add(target);
    walkReplyEnums(schemas[target], target, '', schemas, report, seen);
  }
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (keyword === 'not' && field === 'properties/kind' && excludedKinds(node)) continue;
    const subschema = node[keyword];
    if (Array.isArray(subschema))
      subschema.forEach((branch: unknown, index) => {
        walkReplyEnums(
          branch,
          owner,
          pointerPath(field, keyword, String(index)),
          schemas,
          report,
          seen,
        );
      });
    else walkReplyEnums(subschema, owner, pointerPath(field, keyword), schemas, report, seen);
  }
  for (const keyword of SUBSCHEMA_MAPS) {
    const byName = node[keyword];
    if (isSchema(byName))
      for (const [name, schema] of Object.entries(byName))
        walkReplyEnums(schema, owner, pointerPath(field, keyword, name), schemas, report, seen);
  }
}

function undeclaredReplyEnums(source: PatternSource): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const report = (owner: string, field: string) => {
    const segments = [owner, ...(field === '' ? [] : [field])];
    found.add(`enum${segments.map(literalSegment).join('')}`);
  };
  for (const { operation } of operationsOf(source)) {
    const owner = String(operation.operationId);
    for (const [status, response] of Object.entries(responsesOf(operation))) {
      if (!SUCCESS_STATUS.test(status) || !isSchema(response) || !isSchema(response.content))
        continue;
      const media = response.content[JSON_REPLY_MEDIA];
      if (isSchema(media))
        walkReplyEnums(
          media.schema,
          owner,
          pointerPath('responses', status, 'content', JSON_REPLY_MEDIA, 'schema'),
          source.schemas,
          report,
          seen,
        );
    }
  }
  return [...found];
}

function visitFields(
  node: unknown,
  schemas: Schemas,
  owner: string,
  visit: (name: string, value: unknown, owner: string) => void,
  seen: Set<unknown> = new Set(),
): void {
  if (!isSchema(node) || seen.has(node)) return;
  seen.add(node);
  for (const [name, value] of Object.entries(propertiesOf(node))) {
    visit(name, value, owner);
    visitFields(value, schemas, owner, visit, seen);
  }
  for (const keyword of [
    'items',
    'contains',
    'unevaluatedItems',
    'additionalProperties',
    'unevaluatedProperties',
    'not',
    'then',
    'else',
  ])
    visitFields(node[keyword], schemas, owner, visit, seen);
  for (const keyword of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
    const branches = node[keyword];
    if (Array.isArray(branches))
      for (const branch of branches) visitFields(branch, schemas, owner, visit, seen);
  }
  for (const keyword of ['patternProperties', 'dependentSchemas']) {
    const byKey = node[keyword];
    if (isSchema(byKey))
      for (const schema of Object.values(byKey)) visitFields(schema, schemas, owner, visit, seen);
  }
  const target = componentName(node);
  if (target !== undefined) visitFields(schemas[target], schemas, target, visit, seen);
}

function looseFields(
  source: PatternSource,
  holds: (name: string, value: unknown, schemas: Schemas) => boolean,
  locate: (name: string, owner: string) => string,
): string[] {
  const loose = new Set<string>();
  const { schemas } = source;
  const check = (name: string, value: unknown, owner: string) => {
    if (!holds(name, value, schemas)) loose.add(locate(name, owner));
  };
  for (const [name, schema] of Object.entries(schemas)) visitFields(schema, schemas, name, check);
  for (const { operation } of operationsOf(source)) {
    const owner = String(operation.operationId);
    for (const parameter of parametersOf(operation))
      if (typeof parameter.name === 'string') check(parameter.name, parameter.schema, owner);
    for (const holder of [operation.requestBody, ...Object.values(responsesOf(operation))])
      for (const schema of jsonSchemas(holder)) visitFields(schema, schemas, owner, check);
  }
  return [...loose];
}

function declaresOmission(field: unknown): boolean {
  return isSchema(field) && OMISSION_CAUSES.includes(field[OMITTED_WHEN_KEY]);
}

function isSharedWarningList(name: string, field: unknown): boolean {
  return (
    name === WARNINGS_FIELD &&
    isSchema(field) &&
    field.type === 'array' &&
    field.minItems === 1 &&
    isSchema(field.items) &&
    namedComponent(field.items) === WARNING_COMPONENT
  );
}

function carriesOmissionKey(field: unknown): boolean {
  return isSchema(field) && Object.hasOwn(field, OMITTED_WHEN_KEY);
}

function fieldsAskedFor(parameters: Iterable<string>): Set<string> {
  return new Set(
    [...parameters].flatMap(
      (parameter) =>
        INCLUDE_PARAMETER_FIELDS[parameter] ?? [
          `${parameter.charAt(INCLUDE_PREFIX.length).toLowerCase()}${parameter.slice(INCLUDE_PREFIX.length + 1)}`,
        ],
    ),
  );
}

interface ReplyFieldWalk {
  readonly schemas: Schemas;
  readonly askedFor: ReadonlySet<string>;
  readonly report: (name: string, owner: string, pointer: string) => void;
  readonly seen: Set<string>;
}

function subschemasUnder(node: Schema, keyword: string, pointer: string): [string, unknown][] {
  const value = node[keyword];
  if (Array.isArray(value))
    return value.map((schema: unknown, index) => [
      pointerPath(pointer, keyword, String(index)),
      schema,
    ]);
  if (!SUBSCHEMA_MAPS.includes(keyword)) return [[pointerPath(pointer, keyword), value]];
  return isSchema(value)
    ? Object.entries(value).map(([name, schema]) => [pointerPath(pointer, keyword, name), schema])
    : [];
}

function replyFieldHolds(
  name: string,
  field: unknown,
  required: ReadonlySet<unknown>,
  askedFor: ReadonlySet<string>,
): boolean {
  if (required.has(name)) return !carriesOmissionKey(field);
  if (carriesOmissionKey(field)) return declaresOmission(field);
  return askedFor.has(name) || isSharedWarningList(name, field);
}

function walkReplyFields(
  walk: ReplyFieldWalk,
  node: unknown,
  owner: string,
  pointer: string,
  inheritedRequired: ReadonlySet<unknown>,
): void {
  const { schemas, askedFor, report, seen } = walk;
  if (!isSchema(node)) return;
  const visit = JSON.stringify([owner, pointer, [...inheritedRequired].map(String).sort()]);
  if (seen.has(visit)) return;
  seen.add(visit);
  const required = new Set([...inheritedRequired, ...recordFields(node, schemas).required]);
  const target = componentName(node);
  if (target !== undefined) walkReplyFields(walk, schemas[target], target, '', required);
  for (const [name, field] of Object.entries(propertiesOf(node))) {
    const at = pointerPath(pointer, 'properties', name);
    if (!replyFieldHolds(name, field, required, askedFor)) report(name, owner, at);
    walkReplyFields(walk, field, owner, at, new Set());
  }
  const conditional = Object.hasOwn(node, CONDITION_KEYWORD) ? REPLY_CONDITIONAL_KEYWORDS : [];
  for (const keyword of [...REPLY_IN_PLACE_KEYWORDS, ...conditional])
    for (const [at, schema] of subschemasUnder(node, keyword, pointer))
      walkReplyFields(walk, schema, owner, at, required);
  for (const keyword of REPLY_VALUE_KEYWORDS)
    for (const [at, schema] of subschemasUnder(node, keyword, pointer))
      walkReplyFields(walk, schema, owner, at, new Set());
}

function declaringComponent(
  written: unknown,
  expectedKind: 'requestBodies' | 'responses',
  components: Schema,
): string | undefined {
  const entries = isSchema(components[expectedKind]) ? components[expectedKind] : {};
  const seen = new Set<string>();
  let name: string | undefined;
  let next = isSchema(written) ? written.$ref : undefined;
  while (typeof next === 'string') {
    const [, kind, target] = COMPONENT_OF_KIND.exec(next) ?? [];
    if (kind !== expectedKind || target === undefined || seen.has(target)) return name;
    seen.add(target);
    name = target;
    const entry = entries[target];
    next = isSchema(entry) ? entry.$ref : undefined;
  }
  return name;
}

interface OperationJsonSchema {
  readonly owner: string;
  readonly pointer: string;
  readonly schema: unknown;
}

function successJsonResponsesOf(
  source: PatternSource,
  path: string,
  method: string,
  operation: Schema,
): OperationJsonSchema[] {
  const operationId = String(operation.operationId);
  const item = source.paths[path];
  const written = isSchema(item) ? item[method] : undefined;
  const declared = isSchema(written) ? responsesOf(written) : {};
  const results: OperationJsonSchema[] = [];
  for (const [status, response] of Object.entries(responsesOf(operation))) {
    if (!SUCCESS_STATUS.test(status) || !isSchema(response) || !isSchema(response.content))
      continue;
    const media = response.content[JSON_REPLY_MEDIA];
    if (!isSchema(media)) continue;
    const shared = declaringComponent(declared[status], 'responses', source.components);
    results.push({
      owner: shared === undefined ? operationId : `responses:${shared}`,
      pointer: pointerPath(
        shared === undefined ? pointerPath('responses', status) : '',
        'content',
        JSON_REPLY_MEDIA,
        'schema',
      ),
      schema: media.schema,
    });
  }
  return results;
}

function replyFieldsLeftOutWithoutCause(source: PatternSource): string[] {
  const found = new Set<string>();
  const documentAskable = fieldsAskedFor(
    operationsOf(source).flatMap(({ operation }) => [...includeParameters(operation)]),
  );
  for (const { path, method, operation } of operationsOf(source)) {
    const operationId = String(operation.operationId);
    const report = (name: string, owner: string, pointer: string) => {
      const perOperation = owner !== operationId && documentAskable.has(name);
      const segments = [name, owner, pointer, ...(perOperation ? [operationId] : [])];
      found.add(`field${segments.map(literalSegment).join('')}`);
    };
    const walk = {
      schemas: source.schemas,
      askedFor: fieldsAskedFor(includeParameters(operation)),
      report,
      seen: new Set<string>(),
    };
    for (const { owner, pointer, schema } of successJsonResponsesOf(
      source,
      path,
      method,
      operation,
    ))
      walkReplyFields(walk, schema, owner, pointer, new Set());
  }
  return [...found];
}

function isNullSchemaNode(node: unknown, schemas: Schemas): boolean {
  return isNullBranch(followRefs(node, schemas));
}

function hasObjectType(node: unknown, schemas: Schemas, seen: Set<unknown> = new Set()): boolean {
  if (!isSchema(node) || seen.has(node)) return false;
  seen.add(node);
  const target = componentName(node);
  if (target !== undefined && hasObjectType(schemas[target], schemas, seen)) return true;
  if (node.type === 'object' || (Array.isArray(node.type) && node.type.includes('object')))
    return true;
  return (
    Array.isArray(node.allOf) && node.allOf.some((branch) => hasObjectType(branch, schemas, seen))
  );
}

function hasExplicitType(node: unknown, schemas: Schemas, seen: Set<unknown> = new Set()): boolean {
  if (!isSchema(node) || seen.has(node)) return false;
  seen.add(node);
  if (node.type !== undefined) return true;
  const target = componentName(node);
  if (target !== undefined && hasExplicitType(schemas[target], schemas, seen)) return true;
  return (
    Array.isArray(node.allOf) && node.allOf.some((branch) => hasExplicitType(branch, schemas, seen))
  );
}

function hasNonObjectType(
  node: unknown,
  schemas: Schemas,
  seen: Set<unknown> = new Set(),
): boolean {
  if (!isSchema(node) || seen.has(node)) return false;
  seen.add(node);
  if (typeof node.type === 'string' && node.type !== 'object' && node.type !== 'null') return true;
  if (Array.isArray(node.type) && node.type.some((entry) => entry !== 'object' && entry !== 'null'))
    return true;
  const target = componentName(node);
  if (target !== undefined && hasNonObjectType(schemas[target], schemas, seen)) return true;
  return (
    Array.isArray(node.allOf) &&
    node.allOf.some((branch) => hasNonObjectType(branch, schemas, seen))
  );
}

function hasNestedUnion(node: unknown, schemas: Schemas, seen: Set<unknown> = new Set()): boolean {
  if (!isSchema(node) || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node.oneOf) || Array.isArray(node.anyOf)) return true;
  const target = componentName(node);
  if (target !== undefined && hasNestedUnion(schemas[target], schemas, seen)) return true;
  return (
    Array.isArray(node.allOf) && node.allOf.some((branch) => hasNestedUnion(branch, schemas, seen))
  );
}

function isObjectConstraintOverlay(
  parent: Schema,
  branches: readonly unknown[],
  schemas: Schemas,
): boolean {
  if (!hasObjectType(parent, schemas)) return false;
  const parentProps = recordFields(parent, schemas).properties;
  if (Object.keys(parentProps).length === 0) return false;
  return branches.every((branch) => {
    if (!isSchema(branch) || hasExplicitType(branch, schemas) || hasNestedUnion(branch, schemas))
      return false;
    const fields = recordFields(branch, schemas);
    const names = [
      ...Object.keys(fields.properties),
      ...fields.required.filter((name): name is string => typeof name === 'string'),
    ];
    return names.every((name) => Object.hasOwn(parentProps, name));
  });
}

interface UnionLeaf {
  readonly schema: Schema;
  readonly inheritedObject: boolean;
  readonly inherited: InheritedFields | undefined;
}

function flattenUnionBranches(
  branches: readonly unknown[],
  inheritedObject: boolean,
  inherited: InheritedFields | undefined,
  schemas: Schemas,
  seen: Set<unknown> = new Set(),
): UnionLeaf[] {
  const flattened: UnionLeaf[] = [];
  for (const branch of branches) {
    if (isNullSchemaNode(branch, schemas) || !isSchema(branch)) continue;
    const resolved = followRefs(branch, schemas);
    const nestedKey = !seen.has(resolved)
      ? (['oneOf', 'anyOf'] as const).find((key) => Array.isArray(resolved[key]))
      : undefined;
    const nested = nestedKey === undefined ? undefined : (resolved[nestedKey] as unknown[]);
    const overlay =
      nested !== undefined &&
      nestedKey === 'anyOf' &&
      isObjectConstraintOverlay(
        resolved,
        nested.filter((item) => !isNullSchemaNode(item, schemas)),
        schemas,
      );
    if (nested !== undefined && !overlay) {
      seen.add(resolved);
      const nextInheritedObject = inheritedObject || hasObjectType(branch, schemas);
      const nextInherited = mergeFields(inherited, recordFields(branch, schemas));
      flattened.push(
        ...flattenUnionBranches(nested, nextInheritedObject, nextInherited, schemas, seen),
      );
    } else flattened.push({ schema: branch, inheritedObject, inherited });
  }
  return flattened;
}

function closedSnakeKindValues(leaf: UnionLeaf, schemas: Schemas): readonly string[] | undefined {
  const { properties, required } = mergeFields(leaf.inherited, recordFields(leaf.schema, schemas));
  if (!Object.hasOwn(properties, 'kind') || !required.includes('kind')) return undefined;
  const kindSchema = followRefs(properties.kind, schemas);
  if (Array.isArray(kindSchema[OPEN_ENUM_KEY])) return undefined;
  let values: readonly string[];
  if (typeof kindSchema.const === 'string') values = [kindSchema.const];
  else if (
    Array.isArray(kindSchema.enum) &&
    kindSchema.enum.length > 0 &&
    kindSchema.enum.every((entry): entry is string => typeof entry === 'string')
  )
    values = kindSchema.enum;
  else return undefined;
  return values.every((value) => SNAKE_CASE_VALUE.test(value)) ? values : undefined;
}

function leafCountsAsObject(leaf: UnionLeaf, schemas: Schemas): boolean {
  if (hasObjectType(leaf.schema, schemas)) return true;
  if (!leaf.inheritedObject || hasNonObjectType(leaf.schema, schemas)) return false;
  const fields = recordFields(leaf.schema, schemas);
  return Object.keys(fields.properties).length > 0 || fields.required.length > 0;
}

function leafIsPureObject(leaf: UnionLeaf, schemas: Schemas): boolean {
  return (
    (hasObjectType(leaf.schema, schemas) || leaf.inheritedObject) &&
    !hasNonObjectType(leaf.schema, schemas)
  );
}

function unionHasKindDiscriminator(
  node: Schema,
  leaves: readonly UnionLeaf[],
  schemas: Schemas,
): boolean {
  const seenValues = new Set<string>();
  let excluded: string[] | undefined;
  for (const leaf of leaves) {
    if (!leafIsPureObject(leaf, schemas)) return false;
    const values = closedSnakeKindValues(leaf, schemas);
    if (values === undefined) {
      if (node[OPEN_UNION_KEY] !== true || excluded !== undefined) return false;
      const { properties, required } = recordFields(leaf.schema, schemas);
      excluded = excludedKinds(properties.kind);
      if (!required.includes('kind') || !excluded) return false;
      continue;
    }
    for (const value of values) {
      if (seenValues.has(value)) return false;
      seenValues.add(value);
    }
  }
  return excluded === undefined || [...seenValues].every((kind) => excluded.includes(kind));
}

type SchemaPosition = 'request' | 'reply' | 'openReplyBranch';
type SchemaVisitor = (
  node: Schema,
  owner: string,
  pointer: string,
  position: SchemaPosition,
) => void;

function walkSchemaNodes(
  node: unknown,
  owner: string,
  pointer: string,
  schemas: Schemas,
  visit: SchemaVisitor,
  seenComponents: Set<string>,
  activeNodes: ReadonlySet<unknown>,
  position: SchemaPosition = 'reply',
): void {
  if (!isSchema(node) || activeNodes.has(node)) return;
  const nextActive = new Set([...activeNodes, node]);
  const target = componentName(node);
  if (target !== undefined && !seenComponents.has(`${position}:${target}`)) {
    seenComponents.add(`${position}:${target}`);
    walkSchemaNodes(
      schemas[target],
      target,
      '',
      schemas,
      visit,
      seenComponents,
      new Set(),
      position,
    );
  }
  visit(node, owner, pointer, position);
  const child = position === 'request' ? 'request' : 'reply';
  for (const [name, field] of Object.entries(propertiesOf(node)))
    walkSchemaNodes(
      field,
      owner,
      pointerPath(pointer, 'properties', name),
      schemas,
      visit,
      seenComponents,
      nextActive,
      child,
    );
  const conditional = Object.hasOwn(node, CONDITION_KEYWORD) ? REPLY_CONDITIONAL_KEYWORDS : [];
  for (const keyword of [...REPLY_IN_PLACE_KEYWORDS, ...conditional, ...REPLY_VALUE_KEYWORDS]) {
    const openBranch =
      child === 'reply' &&
      node[OPEN_UNION_KEY] === true &&
      (keyword === 'oneOf' || keyword === 'anyOf') &&
      objectUnionLeaves(node, schemas, [keyword]).length > 0;
    for (const [at, schema] of subschemasUnder(node, keyword, pointer))
      walkSchemaNodes(
        schema,
        owner,
        at,
        schemas,
        visit,
        seenComponents,
        nextActive,
        openBranch ? 'openReplyBranch' : child,
      );
  }
}

function walkBodyAndReplySchemas(source: PatternSource, visit: SchemaVisitor): void {
  const seenComponents = new Set<string>();
  for (const { path, method, operation } of operationsOf(source)) {
    const operationId = String(operation.operationId);
    const item = source.paths[path];
    const written = isSchema(item) ? item[method] : undefined;
    const { requestBody } = operation;
    if (isSchema(requestBody) && isSchema(requestBody.content)) {
      const media = requestBody.content[JSON_REPLY_MEDIA];
      if (isSchema(media)) {
        const shared = declaringComponent(
          isSchema(written) ? written.requestBody : undefined,
          'requestBodies',
          source.components,
        );
        const owner = shared === undefined ? operationId : `requestBodies:${shared}`;
        const at = pointerPath(
          shared === undefined ? 'requestBody' : '',
          'content',
          JSON_REPLY_MEDIA,
          'schema',
        );
        walkSchemaNodes(
          media.schema,
          owner,
          at,
          source.schemas,
          visit,
          seenComponents,
          new Set(),
          'request',
        );
      }
    }
    for (const { owner, pointer, schema } of successJsonResponsesOf(
      source,
      path,
      method,
      operation,
    ))
      walkSchemaNodes(schema, owner, pointer, source.schemas, visit, seenComponents, new Set());
  }
}

function locationOf(prefix: string, owner: string, pointer: string): string {
  const segments = [owner, ...(pointer === '' ? [] : [pointer])];
  return `${prefix}${segments.map(literalSegment).join('')}`;
}

function objectUnionLeaves(
  node: Schema,
  schemas: Schemas,
  keywords: readonly ('oneOf' | 'anyOf')[] = ['oneOf', 'anyOf'],
): UnionLeaf[][] {
  const parentIsObject = hasObjectType(node, schemas);
  const unions: UnionLeaf[][] = [];
  for (const keyword of keywords) {
    const branches = node[keyword];
    if (!Array.isArray(branches)) continue;
    const nonNull = branches.filter((branch) => !isNullSchemaNode(branch, schemas));
    if (nonNull.length < 2) continue;
    if (keyword === 'anyOf' && isObjectConstraintOverlay(node, nonNull, schemas)) continue;
    const inherited = parentIsObject ? recordFields(node, schemas) : undefined;
    const flat = flattenUnionBranches(nonNull, parentIsObject, inherited, schemas);
    if (flat.filter((leaf) => leafCountsAsObject(leaf, schemas)).length >= 2) unions.push(flat);
  }
  return unions;
}

function undiscriminatedObjectUnions(source: PatternSource): string[] {
  const found = new Set<string>();
  const { schemas } = source;
  walkBodyAndReplySchemas(source, (node, owner, pointer) => {
    for (const leaves of objectUnionLeaves(node, schemas))
      if (!unionHasKindDiscriminator(node, leaves, schemas))
        found.add(locationOf('union', owner, pointer));
  });
  return [...found];
}

function replyUnionHolds(node: Schema, leaves: readonly UnionLeaf[], schemas: Schemas): boolean {
  const open = node[OPEN_UNION_KEY] === true;
  if (open === (node[CLOSED_RESPONSE_UNION] === true)) return false;
  return (
    !open || !leaves.some((leaf) => closedSnakeKindValues(leaf, schemas)?.includes(UNKNOWN_KIND))
  );
}

function undeclaredReplyUnions(source: PatternSource): string[] {
  const found = new Set<string>();
  const { schemas } = source;
  const seenComponents = new Set<string>();
  for (const { path, method, operation } of operationsOf(source))
    for (const { owner, pointer, schema } of successJsonResponsesOf(
      source,
      path,
      method,
      operation,
    ))
      walkSchemaNodes(
        schema,
        owner,
        pointer,
        schemas,
        (node, at, nodePointer) => {
          for (const leaves of objectUnionLeaves(node, schemas))
            if (!replyUnionHolds(node, leaves, schemas))
              found.add(locationOf('union', at, nodePointer));
        },
        seenComponents,
        new Set(),
      );
  return [...found];
}

function kindLiteral(node: unknown, schemas: Schemas): string | undefined {
  const kind = followRefs(node, schemas);
  if (Array.isArray(kind[OPEN_ENUM_KEY])) return undefined;
  if (typeof kind.const === 'string') return kind.const;
  if (Array.isArray(kind.enum) && kind.enum.length === 1 && typeof kind.enum[0] === 'string')
    return kind.enum[0];
  return undefined;
}

function kindFieldsOfSeveralKinds(source: PatternSource): string[] {
  const found = new Set<string>();
  walkBodyAndReplySchemas(source, (node, owner, pointer, position) => {
    const properties = propertiesOf(node);
    if (!Object.hasOwn(properties, REFERENCE_KIND_FIELD)) return;
    if (position === 'openReplyBranch' && excludedKinds(properties[REFERENCE_KIND_FIELD])) return;
    if (kindLiteral(properties[REFERENCE_KIND_FIELD], source.schemas) === undefined)
      found.add(locationOf('kind', owner, pointer));
  });
  return [...found];
}

function declaresOwnFields(branch: unknown): boolean {
  return (
    isSchema(branch) &&
    typeof branch.$ref !== 'string' &&
    isSchema(branch.properties) &&
    Object.keys(branch.properties).length > 0
  );
}

function unnamedUnionBranches(source: PatternSource): string[] {
  const found = new Set<string>();
  walkDocumentSchemas(source, (node, owner, pointer) => {
    for (const keyword of ['oneOf', 'anyOf'] as const) {
      const branches = node[keyword];
      if (!Array.isArray(branches) || !branches.some(declaresOwnFields)) continue;
      if (keyword === 'anyOf' && isObjectConstraintOverlay(node, branches, source.schemas))
        continue;
      found.add(locationOf('union', owner, pointer));
    }
  });
  return [...found];
}

function describedText(node: Schema, schemas: Schemas): string {
  if (typeof node.description === 'string' && node.description.trim().length > 0)
    return node.description;
  const resolved = followRefs(node, schemas);
  return typeof resolved.description === 'string' ? resolved.description : '';
}

function parameterDescription(parameter: Schema, schemas: Schemas): string {
  if (typeof parameter.description === 'string' && parameter.description.trim().length > 0)
    return parameter.description;
  return isSchema(parameter.schema) ? describedText(parameter.schema, schemas) : '';
}

function aliasDocumentationHolds(
  description: string,
  kind: 'workspace-path' | 'workspace-brain-path' | 'canonical-brain-path' | 'other',
): boolean {
  if (description.trim().length === 0) return false;
  const acceptsAlias = ACCEPTS_ALIAS_PHRASE.test(description);
  const idOnly = ID_ONLY_PHRASE.test(description);
  switch (kind) {
    case 'workspace-path':
    case 'workspace-brain-path':
      return acceptsAlias && !idOnly;
    case 'canonical-brain-path':
      return idOnly && description.includes(ALIAS_BRAIN_PATH_FORM);
    case 'other':
      return acceptsAlias !== idOnly;
  }
}

function pathAliasInputKind(
  path: string,
  name: string,
): 'workspace-path' | 'workspace-brain-path' | 'canonical-brain-path' | 'other' {
  if (name === 'workspaceId' && WORKSPACE_PATH.test(path)) return 'workspace-path';
  if (name === 'brainId' && WORKSPACE_BRAIN_PATH.test(path)) return 'workspace-brain-path';
  if (name === 'brainId' && CANONICAL_BRAIN_PATH.test(path)) return 'canonical-brain-path';
  return 'other';
}

function walkRequestBodyAliasInputs(
  node: unknown,
  schemas: Schemas,
  operationId: string,
  pointer: string,
  found: Set<string>,
  seen: Set<string>,
): void {
  if (!isSchema(node)) return;
  const target = componentName(node);
  if (target !== undefined && !seen.has(target)) {
    const nextSeen = new Set(seen);
    nextSeen.add(target);
    walkRequestBodyAliasInputs(schemas[target], schemas, operationId, pointer, found, nextSeen);
  }
  for (const [name, property] of Object.entries(propertiesOf(node))) {
    if (!isSchema(property)) continue;
    const propertyPointer = pointerPath(pointer, 'properties', name);
    if (ALIASABLE_RESOURCE_INPUT.test(name)) {
      const description = describedText(property, schemas);
      if (!aliasDocumentationHolds(description, 'other'))
        found.add(`input${[name, operationId, propertyPointer].map(literalSegment).join('')}`);
    }
    walkRequestBodyAliasInputs(property, schemas, operationId, propertyPointer, found, seen);
  }
  const conditional = Object.hasOwn(node, CONDITION_KEYWORD) ? REPLY_CONDITIONAL_KEYWORDS : [];
  for (const keyword of [...REPLY_VALUE_KEYWORDS, ...REPLY_IN_PLACE_KEYWORDS, ...conditional])
    for (const [at, schema] of subschemasUnder(node, keyword, pointer))
      walkRequestBodyAliasInputs(schema, schemas, operationId, at, found, seen);
}

function undocumentedAliasInputs(source: PatternSource): string[] {
  const found = new Set<string>();
  for (const { path, operation } of operationsOf(source)) {
    const operationId = String(operation.operationId);
    for (const parameter of parametersOf(operation)) {
      const { name, in: location } = parameter;
      if (
        (location !== 'path' && location !== 'query') ||
        typeof name !== 'string' ||
        !ALIASABLE_RESOURCE_INPUT.test(name)
      )
        continue;
      const kind = location === 'path' ? pathAliasInputKind(path, name) : 'other';
      const description = parameterDescription(parameter, source.schemas);
      if (!aliasDocumentationHolds(description, kind)) {
        const at = pointerPath('parameters', location, name);
        found.add(`input${[name, operationId, at].map(literalSegment).join('')}`);
      }
    }
    const requestBody = isSchema(operation.requestBody) ? operation.requestBody : undefined;
    const content = isSchema(requestBody?.content) ? requestBody.content : undefined;
    const media = isSchema(content?.[JSON_REPLY_MEDIA]) ? content[JSON_REPLY_MEDIA] : undefined;
    if (media?.schema !== undefined)
      walkRequestBodyAliasInputs(
        media.schema,
        source.schemas,
        operationId,
        pointerPath('requestBody', 'content', JSON_REPLY_MEDIA, 'schema'),
        found,
        new Set(),
      );
  }
  return [...found];
}

function pointerOf(path: readonly string[]): string {
  return `#/${path.map((segment) => segment.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
}

function componentTarget(ref: string, components: Schema): Schema | undefined {
  const [, kind = '', name = ''] = COMPONENT_OF_KIND.exec(ref) ?? [];
  const entries = Object.hasOwn(components, kind) ? components[kind] : undefined;
  const target = isSchema(entries) && Object.hasOwn(entries, name) ? entries[name] : undefined;
  return isSchema(target) ? target : undefined;
}

function leadsBackToItself(ref: string, components: Schema): boolean {
  const seen = new Set<string>();
  let next = componentTarget(ref, components)?.$ref;
  while (typeof next === 'string' && !seen.has(next)) {
    if (next === ref) return true;
    seen.add(next);
    next = componentTarget(next, components)?.$ref;
  }
  return false;
}

type ReadComponent = (typeof READ_COMPONENTS)[number];
type Reading = ReadComponent | 'document' | 'components' | 'path' | 'operation' | 'media' | 'other';
type NextReading = Reading | { readonly each: Reading };

function isReadComponent(reading: string): reading is ReadComponent {
  return (READ_COMPONENTS as readonly string[]).includes(reading);
}

function readingUnder(reading: Reading, key: string): NextReading {
  switch (reading) {
    case 'document':
      if (key === 'paths') return { each: 'path' };
      return key === 'components' ? 'components' : 'other';
    case 'components':
      return { each: isReadComponent(key) ? key : 'other' };
    case 'path':
      if (key === 'parameters') return 'parameters';
      return HTTP_METHODS.includes(key) ? 'operation' : 'other';
    case 'operation':
      if (key === 'parameters') return 'parameters';
      if (key === 'requestBody') return 'requestBodies';
      return key === 'responses' ? { each: 'responses' } : 'other';
    case 'parameters':
      if (key === 'schema') return 'schemas';
      return key === 'content' ? { each: 'media' } : 'other';
    case 'requestBodies':
    case 'responses':
      return key === 'content' ? { each: 'media' } : 'other';
    case 'media':
      return key === 'schema' ? 'schemas' : 'other';
    case 'schemas':
      return SCHEMA_MAPS.includes(key) ? { each: 'schemas' } : 'schemas';
    case 'other':
      return 'other';
  }
}

function checkReference(ref: unknown, reading: Reading, at: string, components: Schema): void {
  if (typeof ref !== 'string')
    throw new Error(`${at} has a $ref that is not a string: ${JSON.stringify(ref)}`);
  if (reading === 'path')
    throw new Error(`${at} is a path written as a $ref to ${ref}, which this check does not read`);
  const kind = COMPONENT_OF_KIND.exec(ref)?.[1];
  if (kind === undefined)
    throw new Error(
      `${at} refers to ${ref}, which is not a #/components/<kind>/<name> reference, the only form this check reads`,
    );
  if (isReadComponent(reading) && kind !== reading)
    throw new Error(
      `${at} refers to ${ref}, where this check reads only #/components/${reading}/<name>`,
    );
  if (componentTarget(ref, components) === undefined)
    throw new Error(`${at} refers to ${ref}, which names no component object in the document`);
  if (leadsBackToItself(ref, components))
    throw new Error(`${at} refers to ${ref}, whose chain of references leads back to itself`);
}

function checkReferences({ name, openapi, components }: PatternSource): void {
  const visit = (
    node: unknown,
    path: readonly string[],
    within: string | undefined,
    reading: Reading,
  ): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => {
        visit(entry, [...path, String(index)], within, reading);
      });
      return;
    }
    if (!isSchema(node)) return;
    const owner = typeof node.operationId === 'string' ? node.operationId : within;
    const at = `${name} ${owner === undefined ? '' : `${owner} at `}${pointerOf(path)}`;
    if (node.$ref !== undefined) checkReference(node.$ref, reading, at, components);
    for (const [key, value] of Object.entries(node)) {
      if (EXAMPLE_KEYS.includes(key)) continue;
      const next = readingUnder(reading, key);
      if (typeof next === 'string') visit(value, [...path, key], owner, next);
      else if (isSchema(value))
        for (const [entry, child] of Object.entries(value))
          visit(child, [...path, key, entry], owner, next.each);
    }
  };
  visit(openapi, [], undefined, 'document');
}

function resolveComponent(node: Schema, components: Schema): Schema {
  const target = typeof node.$ref === 'string' ? componentTarget(node.$ref, components) : undefined;
  return target === undefined ? node : resolveComponent(target, components);
}

function effectiveOperation(item: Schema, operation: Schema, components: Schema): Schema {
  const resolved = (node: Schema) => resolveComponent(node, components);
  const own = parametersOf(operation).map(resolved);
  const shared = parametersOf(item)
    .map(resolved)
    .filter((parameter) =>
      own.every(({ name, in: location }) => name !== parameter.name || location !== parameter.in),
    );
  const { requestBody } = operation;
  return {
    ...operation,
    parameters: [...shared, ...own],
    requestBody: isSchema(requestBody) ? resolved(requestBody) : requestBody,
    responses: Object.fromEntries(
      Object.entries(responsesOf(operation)).map(([status, response]) => [
        status,
        isSchema(response) ? resolved(response) : response,
      ]),
    ),
  };
}

function operationsOf({ paths, components }: PatternSource): DocumentOperation[] {
  return Object.entries(paths).flatMap(([path, item]) => {
    if (!isSchema(item)) return [];
    return HTTP_METHODS.flatMap((method) => {
      const operation = item[method];
      return isSchema(operation)
        ? [{ path, method, operation: effectiveOperation(item, operation, components) }]
        : [];
    });
  });
}

function patchedCollectionsOf(source: PatternSource): Set<string> {
  return new Set(
    operationsOf(source)
      .filter(({ path, method }) => method === 'patch' && ADDRESSED_PATH.test(path))
      .map(({ path }) => path.replace(ADDRESSED_PATH, '')),
  );
}

function sourceOf({ name, openapi }: ApiPatternDocument): PatternSource {
  const components = isSchema(openapi.components) ? openapi.components : {};
  return {
    name,
    openapi,
    paths: isSchema(openapi.paths) ? openapi.paths : {},
    components,
    schemas: isSchema(components.schemas) ? components.schemas : {},
  };
}

function listingsOf(source: PatternSource): Map<string, Schema[]> {
  const listings = new Map<string, Schema[]>();
  for (const { operation } of operationsOf(source)) {
    if (!LIST_OPERATION.test(operationName(operation))) continue;
    for (const reply of okReply(operation)) {
      const page = followRefs(reply, source.schemas);
      for (const collection of [page, ...Object.values(propertiesOf(page))]) {
        const { items } = followRefs(collection, source.schemas);
        if (!isSchema(items)) continue;
        const key = recordKey(items, source.schemas);
        const lists = listings.get(key) ?? [];
        if (!lists.includes(operation)) listings.set(key, [...lists, operation]);
      }
    }
  }
  return listings;
}

function singleGetsOf(source: PatternSource): SingleGets {
  const shapes = new Set<string>();
  const components = new Set<string>();
  for (const { operation } of operationsOf(source)) {
    const { operationId } = operation;
    if (typeof operationId !== 'string' || !SINGLE_GET_OPERATION.test(operationId)) continue;
    for (const reply of okReply(operation)) {
      const component = namedComponent(reply);
      if (component !== undefined) components.add(component);
      shapes.add(shapeKey(plainSchema(reply, source.schemas, [])));
    }
  }
  return { shapes, components };
}

function assertNeverRule(rule: never): never {
  throw new TypeError(`unhandled API pattern rule shape: ${JSON.stringify(rule)}`);
}

export function apiPatternReport(
  document: ApiPatternDocument,
  limits: ListLimitPolicy,
  countExceptions: ReadonlySet<string> = new Set(),
): ApiPatternReport {
  const violations: ApiPatternViolation[] = [];
  const lists: string[] = [];
  const uncountedLists: string[] = [];
  const source = sourceOf(document);
  checkReferences(source);
  const operationRules: Extract<PatternRule, OperationRule>[] = [];
  const documentRules: Extract<PatternRule, DocumentRule>[] = [];
  for (const rule of RULES) {
    if ('holds' in rule) operationRules.push(rule);
    else if ('locations' in rule) documentRules.push(rule);
    else assertNeverRule(rule);
  }
  const { schemas } = source;
  const singleGets = singleGetsOf(source);
  const patchedCollections = patchedCollectionsOf(source);
  const listings = listingsOf(source);
  for (const { path, operation } of operationsOf(source)) {
    const { operationId } = operation;
    if (typeof operationId !== 'string')
      throw new Error(`An operation in the ${document.name} document has no operationId`);
    const isList = LIST_OPERATION.test(operationId);
    const isSearch = SEARCH_OPERATION.test(operationId);
    const isSingleGet = SINGLE_GET_OPERATION.test(operationId);
    const location = `${document.name} ${operationId}`;
    if (isList) lists.push(location);
    const shared = {
      operation,
      operationId,
      path,
      limits,
      countExceptions,
      location,
      singleGets,
      patchedCollections,
      listings,
      schemas,
    };
    const silent = {
      ...shared,
      paged: false,
      read: (node: unknown) => plainSchema(node, schemas, []),
      alternatives: (node: unknown) => alternativesOf(node, schemas, []),
    };
    const paged = isList && isPaginated(silent);
    if (paged && totalCountDeclaration({ ...silent, paged }) === 'neither')
      uncountedLists.push(location);
    const isOrderedCollection = isList || isSearch || returnsListPage(operation, schemas);
    for (const rule of operationRules) {
      if (!APPLIES_TO[rule.subject]({ isList, isOrderedCollection, isSearch, isSingleGet }))
        continue;
      const unevaluated: string[] = [];
      const read = (node: unknown) => plainSchema(node, schemas, unevaluated);
      const alternatives = (node: unknown) => alternativesOf(node, schemas, unevaluated);
      const holds = rule.holds({ ...shared, paged, read, alternatives });
      if (unevaluated.length > 0)
        violations.push({
          rule: rule.name,
          location,
          unevaluated: [...new Set(unevaluated)].join(' and '),
        });
      else if (!holds) violations.push({ rule: rule.name, location });
    }
  }
  for (const rule of documentRules)
    for (const found of rule.locations(source))
      violations.push(
        typeof found === 'string'
          ? { rule: rule.name, location: `${document.name} ${found}` }
          : {
              rule: rule.name,
              location: `${document.name} ${found.location}`,
              reachedBy: found.reachedBy,
            },
      );
  violations.sort((left, right) =>
    left.rule !== right.rule
      ? API_PATTERN_RULES.indexOf(left.rule) - API_PATTERN_RULES.indexOf(right.rule)
      : left.location < right.location
        ? -1
        : 1,
  );
  return { violations, lists: lists.sort(), uncountedLists: uncountedLists.sort() };
}

export function describeApiPatternViolation({
  rule,
  location,
  unevaluated,
  reachedBy,
}: ApiPatternViolation): string {
  const expects = API_PATTERN_RULE_EXPECTATIONS.find(({ name }) => name === rule)?.expects;
  const found =
    unevaluated === undefined
      ? ''
      : `. This check reads a schema written plainly or through $refs to components, and found ${unevaluated}, which it reports rather than evaluates`;
  const reach =
    reachedBy === undefined
      ? ''
      : reachedBy.length === 0
        ? '. No operation reaches it: it is text of the document itself, such as a guide'
        : `. Operations that reach it: ${reachedBy.join(', ')}`;
  return `${location}: ${rule}. ${expects}${found}${reach}`;
}

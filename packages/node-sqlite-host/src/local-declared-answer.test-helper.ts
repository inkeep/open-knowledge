import {
  inlineSharedComponents,
  localApiOpenApiDocument,
} from '@inkeep/openknowledge-core/local-api-openapi';
import type { GuardRefusal } from '@inkeep/openknowledge-core/public-api/guard-refusals';
import { z } from 'zod';
import { literalsIn } from '../../core/src/public-api/openapi-response-evolution.ts';

interface PublishedResponse {
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly content?: Readonly<
    Record<
      string,
      | {
          readonly schema?: {
            readonly oneOf?: readonly unknown[];
            readonly anyOf?: readonly unknown[];
          };
        }
      | undefined
    >
  >;
}

interface PublishedOperation {
  readonly operationId?: string;
  readonly responses?: Readonly<Record<string, PublishedResponse>>;
}

interface PublishedDocument {
  readonly paths: Readonly<Record<string, Readonly<Record<string, PublishedOperation>>>>;
  readonly components: {
    readonly schemas: Readonly<
      Record<string, { readonly properties?: { readonly code?: { readonly const?: unknown } } }>
    >;
  };
}

export interface ServedAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

const document = inlineSharedComponents(localApiOpenApiDocument) as PublishedDocument;

const COMPONENT_REF = '#/components/schemas/';

const definitions: Record<string, z.core.JSONSchema.JSONSchema> = JSON.parse(
  JSON.stringify(document.components.schemas).replaceAll(`"${COMPONENT_REF}`, '"#/$defs/'),
);

const OPERATIONS: ReadonlyMap<string, PublishedOperation> = new Map(
  Object.values(document.paths).flatMap((item) =>
    Object.values(item).flatMap((operation) =>
      operation.operationId === undefined ? [] : [[operation.operationId, operation] as const],
    ),
  ),
);

export async function servedAnswerOf(response: Response): Promise<ServedAnswer> {
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
}

function admits(branch: unknown, body: unknown): boolean {
  const schema: z.core.JSONSchema.JSONSchema = JSON.parse(
    JSON.stringify(branch).replaceAll(`"${COMPONENT_REF}`, '"#/$defs/'),
  );
  if (typeof schema !== 'object') throw new Error('A listed error branch is not a schema object');
  return z.fromJSONSchema({ ...schema, $defs: definitions }).safeParse(body).success;
}

function header(answer: ServedAnswer, name: string): string | undefined {
  const value = answer.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(', ') : value;
}

export function undeclaredParts(
  operationId: string,
  answer: ServedAnswer,
  refusal?: GuardRefusal,
): string[] {
  const where = `${operationId} ${answer.status}`;
  const operation = OPERATIONS.get(operationId);
  if (operation === undefined) return [`${operationId} is not in the local API reference`];
  const listed = operation.responses?.[String(answer.status)];
  if (listed === undefined) return [`${operationId} does not list ${answer.status}`];
  if (answer.status < 400) return [];
  const contentType = header(answer, 'content-type')?.split(';', 1)[0];
  if (contentType !== 'application/json')
    return [`${where} is ${contentType}, not the /v1 error body`];
  const problems: string[] = [];
  const body: unknown = JSON.parse(answer.body);
  const { code } = (typeof body === 'object' && body !== null ? body : {}) as {
    readonly code?: unknown;
  };
  const schema = listed.content?.['application/json']?.schema;
  const branches = (schema?.oneOf ?? schema?.anyOf ?? []).filter(
    (branch) =>
      typeof code === 'string' &&
      (literalsIn(branch, 'code', document.components.schemas) ?? []).includes(code),
  );
  if (branches.length === 0) problems.push(`${where} does not list ${String(code)}`);
  if (branches.length > 0 && !branches.some((branch) => admits(branch, body)))
    problems.push(`${where} lists ${String(code)}, but no branch admits ${answer.body}`);
  if (refusal?.retryAfterSeconds !== undefined) {
    if (header(answer, 'retry-after') !== String(refusal.retryAfterSeconds))
      problems.push(
        `${where} sent Retry-After ${header(answer, 'retry-after')}, not ${refusal.retryAfterSeconds}`,
      );
    if (listed.headers?.['Retry-After'] === undefined)
      problems.push(`${where} does not declare Retry-After`);
  }
  for (const name of new Set(['Retry-After', ...Object.keys(refusal?.headers ?? {})]))
    if (header(answer, name) !== undefined && listed.headers?.[name] === undefined)
      problems.push(`${where} sends ${name} but does not declare it`);
  return problems;
}

import { ProblemDetailsSchema } from '@inkeep/openknowledge-core/config-api';
import type { OpenAPIV3_1 } from '@orpc/openapi';
import { z } from 'zod';
import {
  createDocument,
  type ZodOpenApiOperationObject,
  type ZodOpenApiPathsObject,
  type ZodOpenApiResponseObject,
} from 'zod-openapi';
import type { ReferenceConfig, ResponseConfig, RouteConfig } from '../api-contract.ts';
import { API_PROBLEMS, apiProblemRef } from './fetch-response.ts';

interface ApiKeySecurityScheme {
  readonly [extension: `x-${string}`]: unknown;
  readonly type: 'apiKey';
  readonly in: 'header' | 'query' | 'cookie';
  readonly name: string;
  readonly description?: string;
}

interface HttpSecurityScheme {
  readonly [extension: `x-${string}`]: unknown;
  readonly type: 'http';
  readonly scheme: string;
  readonly bearerFormat?: string;
  readonly description?: string;
}

type ApiSecurityScheme = ApiKeySecurityScheme | HttpSecurityScheme;

const COMPONENT_NAME = /^[a-zA-Z0-9._-]+$/;
const OUTPUT_ID_SUFFIX = 'Output';

function isReference(value: object): value is ReferenceConfig {
  return '$ref' in value && typeof value.$ref === 'string';
}

function authoredRefs(response: ResponseConfig | ReferenceConfig): string[] {
  if (isReference(response)) return [response.$ref];
  return [
    ...Object.values(response.content ?? {}).map(({ schema }) => schema),
    ...Object.values(response.headers ?? {}).map(({ schema }) => schema),
  ].flatMap((schema) => (typeof schema === 'object' && isReference(schema) ? [schema.$ref] : []));
}

function zodResponse(response: ResponseConfig): ZodOpenApiResponseObject {
  return {
    description: response.description,
    ...(response.headers === undefined ? {} : { headers: { ...response.headers } }),
    ...(response.content === undefined
      ? {}
      : {
          content: Object.fromEntries(
            Object.entries(response.content).map(([type, { schema }]) => [type, { schema }]),
          ),
        }),
  };
}

function zodOperation(operation: RouteConfig): ZodOpenApiOperationObject {
  const { request } = operation;
  return {
    ...(operation.operationId === undefined ? {} : { operationId: operation.operationId }),
    ...(operation.description === undefined ? {} : { description: operation.description }),
    ...(operation.tags === undefined ? {} : { tags: [...operation.tags] }),
    ...(operation.security === undefined
      ? {}
      : {
          security: operation.security.map((requirement) =>
            Object.fromEntries(
              Object.entries(requirement).map(([name, scopes]) => [name, [...scopes]]),
            ),
          ),
        }),
    ...(operation.deprecated === undefined ? {} : { deprecated: operation.deprecated }),
    ...(request?.params === undefined &&
    request?.query === undefined &&
    request?.headers === undefined
      ? {}
      : {
          requestParams: {
            ...(request.params === undefined ? {} : { path: request.params }),
            ...(request.query === undefined ? {} : { query: request.query }),
            ...(request.headers === undefined ? {} : { header: request.headers }),
          },
        }),
    ...(request?.body === undefined
      ? {}
      : { requestBody: { ...request.body, content: { ...request.body.content } } }),
    responses: Object.fromEntries(
      Object.entries(operation.responses).map(([status, response]) => [
        status,
        isReference(response) ? { $ref: response.$ref } : zodResponse(response),
      ]),
    ),
  };
}

function problemResponses(
  operations: readonly RouteConfig[],
): Record<string, ZodOpenApiResponseObject> {
  const references = new Set(
    operations.flatMap(({ responses }) => Object.values(responses).flatMap(authoredRefs)),
  );
  const responses: Record<string, ZodOpenApiResponseObject> = {};
  for (const name of Object.keys(API_PROBLEMS) as Array<keyof typeof API_PROBLEMS>) {
    for (const head of [false, true]) {
      if (!references.has(apiProblemRef(name, head).$ref)) continue;
      const problem = API_PROBLEMS[name];
      responses[`${name}${head ? 'Headers' : ''}`] = {
        description: 'description' in problem ? problem.description : problem.title,
        ...(head
          ? {}
          : {
              content: {
                'application/problem+json': {
                  schema: { $ref: '#/components/schemas/ProblemDetails' },
                },
              },
            }),
      };
    }
  }
  return responses;
}

function resolves(document: unknown, ref: string): boolean {
  if (!ref.startsWith('#/')) return false;
  let node = document;
  for (const segment of ref.slice(2).split('/')) {
    const key = decodeURIComponent(segment).replaceAll('~1', '/').replaceAll('~0', '~');
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, key)) return false;
    node = Reflect.get(node, key);
  }
  return true;
}

function expectPathParameters(
  operation: RouteConfig,
  where: string,
  parameters: OpenAPIV3_1.OperationObject['parameters'] = [],
): void {
  const declared = parameters.flatMap((parameter) =>
    'in' in parameter && parameter.in === 'path' ? [parameter] : [],
  );
  const templated = [...operation.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name);
  for (const name of templated)
    if (!declared.some((parameter) => parameter.name === name))
      throw new Error(`${where}: path parameter "${name}" has no field in request.params.`);
  for (const { name, required } of declared) {
    if (!templated.includes(name))
      throw new Error(`${where}: request.params field "${name}" is not in the path.`);
    if (required !== true) throw new Error(`${where}: path parameter "${name}" must be required.`);
  }
}

export function createApiOpenApiDocument(
  operations: readonly RouteConfig[],
  title: string,
  securitySchemes: Readonly<Record<string, ApiSecurityScheme>> = {},
): OpenAPIV3_1.OpenAPIObject {
  const paths: ZodOpenApiPathsObject = {};
  const operationIds = new Set<string>();
  for (const operation of operations) {
    const where = `${operation.method.toUpperCase()} ${operation.path}`;
    if (!operation.path.startsWith('/')) throw new Error(`${where}: a path must start with "/".`);
    const item = paths[operation.path] ?? {};
    paths[operation.path] = item;
    if (item[operation.method] !== undefined)
      throw new Error(`${where} is declared more than once.`);
    if (operation.operationId !== undefined) {
      if (operationIds.has(operation.operationId))
        throw new Error(`${where}: operationId "${operation.operationId}" is already used.`);
      operationIds.add(operation.operationId);
    }
    item[operation.method] = zodOperation(operation);
  }
  const sources = new Map<string, { readonly schema: z.core.$ZodType; readonly where: string }>();
  const document = createDocument(
    {
      openapi: '3.1.0',
      info: { title, version: '1.0.0' },
      paths,
      components: {
        schemas: { ProblemDetails: ProblemDetailsSchema },
        responses: problemResponses(operations),
        securitySchemes: { ...securitySchemes },
      },
    },
    {
      outputIdSuffix: OUTPUT_ID_SUFFIX,
      override: ({ zodSchema, path }) => {
        const id = z.globalRegistry.get(zodSchema)?.id;
        if (id === undefined) return;
        const where = String(path[1] ?? path.join(' > '));
        const source = sources.get(id);
        if (source === undefined) sources.set(id, { schema: zodSchema, where });
        else if (source.schema !== zodSchema)
          throw new Error(
            `${where}: two different schemas use the id "${id}"; the other is in ${source.where}.`,
          );
      },
    },
  ) as OpenAPIV3_1.OpenAPIObject;
  for (const id of sources.keys())
    if (sources.has(`${id}${OUTPUT_ID_SUFFIX}`))
      throw new Error(
        `Schema id "${id}${OUTPUT_ID_SUFFIX}" is taken by the response form of the id "${id}".`,
      );
  for (const name of Object.keys(document.components?.schemas ?? {}))
    if (!COMPONENT_NAME.test(name))
      throw new Error(`Schema id "${name}" is not a valid OpenAPI component name.`);
  for (const operation of operations) {
    const where = `${operation.method.toUpperCase()} ${operation.path}`;
    expectPathParameters(
      operation,
      where,
      document.paths?.[operation.path as `/${string}`]?.[operation.method]?.parameters,
    );
    for (const ref of Object.values(operation.responses).flatMap(authoredRefs))
      if (!resolves(document, ref)) throw new Error(`Unresolved reference ${ref}.`);
  }
  return document;
}

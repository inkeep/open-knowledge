import { describe, expect, it } from 'vitest';
import { localApiOpenApiDocument } from '../local-api-openapi.ts';
import { publicApiOpenApiDocument } from '../public-api-openapi.ts';

const FROZEN_REASONS: Readonly<Record<string, string>> = {
  CONFLICT: 'client-outdated',
  UPGRADE_REQUIRED: 'upgrade_required',
};

type Node = Readonly<Record<string, unknown>>;

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorAnswersWithReason(document: unknown): string[] {
  if (!isNode(document)) throw new Error('The published document is not an object');
  const components = isNode(document.components) ? document.components : {};
  const resolve = (node: unknown): unknown => {
    let current = node;
    for (let hop = 0; hop < 20 && isNode(current) && typeof current.$ref === 'string'; hop += 1) {
      const [, kind = '', name = ''] = /^#\/components\/([^/]+)\/(.+)$/.exec(current.$ref) ?? [];
      const section = components[kind];
      current = isNode(section) ? section[name] : undefined;
    }
    return current;
  };
  const found = new Set<string>();
  const visit = (
    schema: unknown,
    where: string,
    code: string | undefined,
    inData: boolean,
    seen: Map<unknown, Set<string>>,
  ): void => {
    const node = resolve(schema);
    if (!isNode(node)) return;
    const properties = isNode(node.properties) ? node.properties : {};
    const own = isNode(properties.code) ? properties.code.const : undefined;
    const answered = typeof own === 'string' ? own : code;
    const context = `${answered ?? ''} ${inData}`;
    const visited = seen.get(node) ?? new Set<string>();
    if (visited.has(context)) return;
    seen.set(node, visited.add(context));
    const reason = resolve(properties.reason);
    const frozen = answered === undefined ? undefined : FROZEN_REASONS[answered];
    const exempt = isNode(reason) && reason.const !== undefined && reason.const === frozen;
    if (inData && reason !== undefined && !exempt) found.add(where);
    for (const key of ['oneOf', 'anyOf', 'allOf'])
      for (const branch of Array.isArray(node[key]) ? node[key] : []) {
        const resolved = resolve(branch);
        const named =
          isNode(resolved) && isNode(resolved.properties) && isNode(resolved.properties.code)
            ? resolved.properties.code.const
            : undefined;
        if (typeof named === 'string') visit(branch, `${where} ${named}`, named, inData, seen);
        else visit(branch, where, answered, inData, seen);
      }
    if (properties.data !== undefined) visit(properties.data, where, answered, true, seen);
  };
  for (const item of Object.values(isNode(document.paths) ? document.paths : {}))
    for (const operation of Object.values(isNode(item) ? item : {})) {
      if (!isNode(operation) || !isNode(operation.responses)) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!/^[45]\d\d$/.test(status)) continue;
        const content = (resolve(response) as Node | undefined)?.content;
        const media = isNode(content) ? content['application/json'] : undefined;
        if (isNode(media))
          visit(
            media.schema,
            `${String(operation.operationId)} ${status}`,
            undefined,
            false,
            new Map(),
          );
      }
    }
  return [...found].sort();
}

const GUIDANCE =
  'An error answer names its cause with its code. Instead of a `reason` field in `data`, define a cause with defineCause in errors/causes and declare it on the operation. Only client-outdated (CONFLICT) and UPGRADE_REQUIRED keep a reason, for released clients.';

function documentAnswering(status: string, answer: unknown): unknown {
  return {
    paths: {
      '/v1/things': {
        get: {
          operationId: 'things_list',
          responses: { [status]: { content: { 'application/json': { schema: answer } } } },
        },
      },
    },
    components: {
      schemas: {
        Refusal: {
          type: 'object',
          properties: {
            code: { const: 'NOT_FOUND' },
            data: { type: 'object', properties: { reason: { type: 'string' } } },
          },
        },
        ClientOutdated: {
          type: 'object',
          properties: {
            code: { const: 'CONFLICT' },
            data: { $ref: '#/components/schemas/ClientOutdatedRefusal' },
          },
        },
        PrincipalMismatch: {
          type: 'object',
          properties: {
            code: { const: 'PRINCIPAL_MISMATCH' },
            data: { $ref: '#/components/schemas/ClientOutdatedRefusal' },
          },
        },
        ClientOutdatedRefusal: {
          type: 'object',
          properties: { reason: { const: 'client-outdated' } },
        },
      },
    },
  };
}

describe('published error answers', () => {
  it('flag an error answer whose data declares a reason, through refs and unions', () => {
    expect(
      errorAnswersWithReason(
        documentAnswering('404', { oneOf: [{ $ref: '#/components/schemas/Refusal' }] }),
      ),
    ).toEqual(['things_list 404 NOT_FOUND']);
  });

  it('flag a frozen reason literal published under another code', () => {
    expect(
      errorAnswersWithReason(
        documentAnswering('409', {
          type: 'object',
          properties: {
            code: { const: 'PLAN_LIMIT' },
            data: { type: 'object', properties: { reason: { const: 'upgrade_required' } } },
          },
        }),
      ),
    ).toEqual(['things_list 409']);
  });

  it('flag a non-exempt code whose data shares a component an exempt code reached first', () => {
    expect(
      errorAnswersWithReason(
        documentAnswering('409', {
          oneOf: [
            { $ref: '#/components/schemas/ClientOutdated' },
            { $ref: '#/components/schemas/PrincipalMismatch' },
          ],
        }),
      ),
    ).toEqual(['things_list 409 PRINCIPAL_MISMATCH']);
  });

  it('pass the frozen client-outdated reason, a reason outside data and success answers', () => {
    expect(
      errorAnswersWithReason(
        documentAnswering('409', { $ref: '#/components/schemas/ClientOutdated' }),
      ),
    ).toEqual([]);
    expect(
      errorAnswersWithReason(
        documentAnswering('400', { type: 'object', properties: { reason: { type: 'string' } } }),
      ),
    ).toEqual([]);
    expect(
      errorAnswersWithReason(documentAnswering('200', { $ref: '#/components/schemas/Refusal' })),
    ).toEqual([]);
  });

  it.each([
    ['public', publicApiOpenApiDocument],
    ['local', localApiOpenApiDocument],
  ])('in the %s document declare no data.reason beyond the frozen ones', (_name, document) => {
    expect(errorAnswersWithReason(document), GUIDANCE).toEqual([]);
  });
});

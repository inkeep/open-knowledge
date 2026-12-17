import { describe, expect, test } from 'vitest';
import { localApiOpenApiDocument } from '../local-api-openapi.generated.ts';
import { inlineSharedComponents } from '../openapi-components.ts';
import { apiDocsSpecification, publicApiOpenApiDocument } from '../public-api-openapi.ts';
import { documentOperations } from './openapi-document-builders.ts';
import { apiReferenceView, MACHINE_DOCUMENT_NOTE } from './openapi-reference.ts';
import { reachedComponents } from './openapi-response-evolution.ts';
import { isUnlistedCatchAll } from './openapi-unlisted.ts';

type Json = Record<string, unknown>;

const CODE_CATCH_ALL = {
  allOf: [
    { $ref: '#/components/schemas/ErrorBody' },
    {
      not: {
        required: ['defined', 'code'],
        properties: { defined: { const: true }, code: { enum: ['NOT_FOUND', 'GONE'] } },
      },
    },
  ],
  description: 'An error this operation does not list.',
};

const TYPE_CATCH_ALL = {
  allOf: [
    { $ref: '#/components/schemas/Problem' },
    { not: { required: ['type'], properties: { type: { enum: ['urn:x:too-large'] } } } },
  ],
};

const UNLISTED_STATUS_TEXT =
  'An error at a status this operation does not list, such as one a later release added. Handle it by its HTTP status and retry only after `Retry-After`.';

const unlistedStatus = (schema: string) => ({
  description: UNLISTED_STATUS_TEXT,
  content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } },
});

const json = (schema: unknown, description = 'Answer') => ({
  description,
  content: { 'application/json': { schema } },
});

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function publishedFixture(): Json {
  return {
    openapi: '3.2.0',
    info: { title: 'Fixture', description: 'Overview.' },
    tags: [
      { name: 'Errors and limits', description: 'Errors guide.' },
      { name: 'account' },
      { name: 'brains' },
      { name: 'workspaces' },
    ],
    'x-tagGroups': [
      { name: 'Guides', tags: ['Errors and limits'] },
      { name: 'Me', tags: ['account'] },
      { name: 'Workspaces', tags: ['workspaces'] },
      { name: 'Brains', tags: ['brains'] },
    ],
    paths: {
      '/v1/me': {
        get: {
          operationId: 'me_get',
          tags: ['account'],
          responses: {
            '200': json(ref('Account')),
            '404': json({ oneOf: [ref('NotFound'), ref('Gone'), CODE_CATCH_ALL] }),
            '410': json({ oneOf: [ref('Gone'), CODE_CATCH_ALL] }),
            '413': {
              description: 'Too large',
              content: {
                'application/problem+json': {
                  schema: {
                    anyOf: [ref('TooLarge'), TYPE_CATCH_ALL],
                    description: 'Check `type` for the cause.',
                  },
                },
              },
            },
            '4XX': unlistedStatus('ErrorBody'),
            '5XX': { $ref: '#/components/responses/Unlisted' },
          },
        },
      },
      '/v1/brains/{brainId}': {
        get: {
          operationId: 'brains_get',
          tags: ['brains'],
          parameters: [{ name: 'brainId', in: 'path', schema: ref('BrainId') }],
          responses: {
            '200': json(ref('Brain')),
            '400': json({
              oneOf: [
                { allOf: [ref('Brain'), { properties: { code: { enum: ['X'] } } }] },
                {
                  allOf: [
                    { ...ref('Gone'), description: 'Not a bare ref' },
                    CODE_CATCH_ALL.allOf[1],
                  ],
                },
                CODE_CATCH_ALL,
              ],
            }),
            '4XX': json(ref('NotFound'), 'A listed range'),
          },
        },
        query: {
          operationId: 'brains_search',
          tags: ['brains'],
          requestBody: { content: { 'application/json': { schema: ref('Shared') } } },
          responses: { '200': json(ref('Account')) },
        },
      },
    },
    components: {
      schemas: {
        Shared: { type: 'object', properties: { brain: ref('Brain') } },
        Brain: { type: 'object', properties: { id: ref('BrainId') } },
        BrainId: { type: 'string' },
        Account: { type: 'object', properties: { name: { type: 'string' } } },
        ErrorBody: {
          title: 'ErrorBody',
          type: 'object',
          properties: { defined: { type: 'boolean' }, code: { type: 'string' } },
          required: ['defined', 'code'],
          description: 'An unlisted error.',
          additionalProperties: false,
        },
        Problem: { type: 'object', properties: { type: { type: 'string' } } },
        NotFound: { type: 'object', properties: { code: { const: 'NOT_FOUND' } } },
        Gone: { type: 'object', properties: { code: { const: 'GONE' } } },
        TooLarge: { type: 'object', properties: { type: { const: 'urn:x:too-large' } } },
        Unused: { type: 'string' },
      },
      responses: { Unlisted: unlistedStatus('Problem') },
    },
  };
}

const OPERATION_LINK = /\[(`[^`\n]+`)\]\(#tag\/[^/)]+\/[A-Z]+\/v1\/[^)]*\)/g;

function withoutOperationLinks(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutOperationLinks);
  if (typeof node !== 'object' || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === 'description' && typeof value === 'string'
        ? value.replaceAll(OPERATION_LINK, '$1')
        : withoutOperationLinks(value),
    ]),
  );
}

function viewOf(document: Json): Json {
  return apiReferenceView(document) as Json;
}

function at(document: Json, ...path: string[]): unknown {
  return path.reduce<unknown>(
    (node, key) => (node as Record<string, unknown> | undefined)?.[key],
    document,
  );
}

function errorSchema(document: Json, path: string, status: string, media = 'application/json') {
  return at(document, 'paths', path, 'get', 'responses', status, 'content', media, 'schema');
}

describe('the API reference view of a published document', () => {
  test('drops each catch-all branch and leaves the listed branches in order', () => {
    expect(errorSchema(viewOf(publishedFixture()), '/v1/me', '404')).toEqual({
      oneOf: [ref('NotFound'), ref('Gone')],
    });
  });

  test('a union left with one branch becomes that branch and keeps its own description', () => {
    const view = viewOf(publishedFixture());
    expect(errorSchema(view, '/v1/me', '410')).toEqual(ref('Gone'));
    expect(errorSchema(view, '/v1/me', '413', 'application/problem+json')).toEqual({
      ...ref('TooLarge'),
      description: 'Check `type` for the cause.',
    });
  });

  test('keeps an allOf that is not exactly a component followed by listed exclusions', () => {
    const branches = at(
      errorSchema(viewOf(publishedFixture()), '/v1/brains/{brainId}', '400') as Json,
      'oneOf',
    );
    expect(branches).toEqual([
      { allOf: [ref('Brain'), { properties: { code: { enum: ['X'] } } }], title: 'Brain' },
      { allOf: [{ ...ref('Gone'), description: 'Not a bare ref' }, CODE_CATCH_ALL.allOf[1]] },
    ]);
  });

  test('titles each error branch that narrows a model with that model, and leaves other branches as they are', () => {
    const published = publishedFixture();
    const narrowed = (model: string) => ({
      allOf: [ref(model), { properties: { code: { enum: ['CONFLICT'] } } }],
    });
    const meResponses = at(published, 'paths', '/v1/me', 'get', 'responses') as Json;
    meResponses['409'] = json({
      oneOf: [
        narrowed('ErrorBody'),
        { ...narrowed('NotFound'), title: 'Kept' },
        ref('Gone'),
        CODE_CATCH_ALL,
      ],
    });
    meResponses['422'] = json({ oneOf: [narrowed('NotFound'), CODE_CATCH_ALL] });
    const query = at(published, 'paths', '/v1/brains/{brainId}', 'query') as Json;
    query.responses = { '200': json({ oneOf: [narrowed('Brain'), ref('Account')] }) };
    const view = viewOf(published);
    expect(errorSchema(view, '/v1/me', '409')).toEqual({
      oneOf: [
        { ...narrowed('ErrorBody'), title: 'ErrorBody' },
        { ...narrowed('NotFound'), title: 'Kept' },
        ref('Gone'),
      ],
    });
    expect(errorSchema(view, '/v1/me', '422')).toEqual({
      ...narrowed('NotFound'),
      title: 'NotFound',
    });
    expect(
      at(
        view,
        'paths',
        '/v1/brains/{brainId}',
        'query',
        'responses',
        '200',
        'content',
        'application/json',
        'schema',
      ),
    ).toEqual({ oneOf: [narrowed('Brain'), ref('Account')] });
  });

  test('drops the unlisted 4XX and 5XX answers, inline or shared, and keeps a listed range', () => {
    const view = viewOf(publishedFixture());
    expect(Object.keys(at(view, 'paths', '/v1/me', 'get', 'responses') as Json)).toEqual([
      '200',
      '404',
      '410',
      '413',
    ]);
    expect(at(view, 'paths', '/v1/brains/{brainId}', 'get', 'responses', '4XX')).toEqual(
      json(ref('NotFound'), 'A listed range'),
    );
    expect(at(view, 'components', 'responses')).toEqual({});
  });

  test('keeps ErrorBody and Problem as the models the guide links, and adds no UnlistedError', () => {
    const view = viewOf(publishedFixture());
    const schemas = at(view, 'components', 'schemas') as Json;
    expect(schemas.ErrorBody).toEqual({
      ...(at(publishedFixture(), 'components', 'schemas', 'ErrorBody') as Json),
      'x-tags': ['Error models'],
    });
    expect(schemas).toHaveProperty('Problem');
    expect(schemas).not.toHaveProperty('UnlistedError');
  });

  test('keeps ErrorBody while a listed answer still names it', () => {
    const published = publishedFixture();
    const responses = at(published, 'paths', '/v1/me', 'get', 'responses') as Json;
    responses['422'] = json(ref('ErrorBody'));
    expect(at(viewOf(published), 'components', 'schemas')).toHaveProperty('ErrorBody');
  });

  test('groups each model by the area of the operations that ask for it or answer with it', () => {
    const view = viewOf(publishedFixture());
    const schemas = at(view, 'components', 'schemas') as Record<string, Json>;
    const tagOf = (model: string) => schemas[model]?.['x-tags'];
    expect(tagOf('Account')).toEqual(['Shared models']);
    expect(tagOf('Brain')).toEqual(['Brain models']);
    expect(tagOf('BrainId')).toEqual(['Brain models']);
    expect(tagOf('Shared')).toEqual(['Brain models']);
    expect(tagOf('NotFound')).toEqual(['Error models']);
    expect(tagOf('Problem')).toEqual(['Error models']);
    expect(tagOf('Unused')).toEqual(['Shared models']);
    expect(at(view, 'x-tagGroups')).toEqual([
      ...(at(publishedFixture(), 'x-tagGroups') as unknown[]),
      { name: 'Models', tags: ['Brain models', 'Shared models', 'Error models'] },
    ]);
    expect(Object.keys(schemas)).toEqual(Object.keys(schemas).toSorted());
  });

  test('a model one area alone uses goes to that area', () => {
    const published = publishedFixture();
    const query = at(published, 'paths', '/v1/brains/{brainId}', 'query') as Json;
    query.responses = { '200': json(ref('Brain')) };
    expect(at(viewOf(published), 'components', 'schemas', 'Account', 'x-tags')).toEqual([
      'Account models',
    ]);
  });

  test('explains unlisted errors in the errors guide, linking each model where the reference shows it', () => {
    const view = viewOf(publishedFixture());
    const guide = (at(view, 'tags') as Json[]).find(({ name }) => name === 'Errors and limits');
    const description = String(guide?.description);
    expect(description.startsWith('Errors guide.\n\n### Unlisted errors\n\n')).toBe(true);
    expect([...description.matchAll(/\]\((#[^)]+)\)/g)].map(([, anchor]) => anchor)).toEqual([
      '#tag/error-models/models/ErrorBody',
      '#tag/error-models/models/Problem',
    ]);
    expect(at(view, 'info', 'description')).toBe(`Overview.\n\n${MACHINE_DOCUMENT_NOTE}`);
  });

  test('links each mention of a published operation in a description to that operation', () => {
    const published = publishedFixture();
    const brains = at(published, 'paths', '/v1/brains/{brainId}') as Json;
    Object.assign(brains.get as Json, {
      description:
        'Change it with `me_get`, see [`brains_search`](#elsewhere), not `me_unknown` or `brainId`.',
      parameters: [
        {
          name: 'brainId',
          in: 'path',
          description: 'Named by `brains_search`.',
          schema: { type: 'string', example: '`me_get`', enum: ['`me_get`'] },
        },
      ],
    });
    (at(published, 'tags') as Json[]).push({ name: 'Skill registry', description: '`me_get`' });
    (at(published, 'paths', '/v1/me', 'get') as Json).tags = ['Skill registry'];
    const view = viewOf(published);

    expect(at(view, 'paths', '/v1/brains/{brainId}', 'get', 'description')).toBe(
      'Change it with [`me_get`](#tag/skill-registry/GET/v1/me), see [`brains_search`](#elsewhere), not `me_unknown` or `brainId`.',
    );
    const [parameter] = at(view, 'paths', '/v1/brains/{brainId}', 'get', 'parameters') as Json[];
    expect(parameter?.description).toBe(
      'Named by [`brains_search`](#tag/brains/QUERY/v1/brains/{brainId}).',
    );
    expect(parameter?.schema).toEqual({ type: 'string', example: '`me_get`', enum: ['`me_get`'] });
    expect(at(view, 'paths', '/v1/brains/{brainId}', 'get', 'operationId')).toBe('brains_get');
  });

  test.each([
    [
      'a mention after a linked one',
      'See [`brains_search`](#elsewhere), then `me_get`.',
      'See [`brains_search`](#elsewhere), then [`me_get`](#tag/account/GET/v1/me).',
    ],
    [
      'a mention inside a link',
      '[See `me_get` details](#elsewhere) and ``me_get``.',
      '[See `me_get` details](#elsewhere) and [``me_get``](#tag/account/GET/v1/me).',
    ],
    ['a fenced block', 'Call it:\n\n```\n`me_get`\n```', 'Call it:\n\n```\n`me_get`\n```'],
    [
      'a reference link',
      '[`me_get`][ref]\n\n[ref]: #elsewhere',
      '[`me_get`][ref]\n\n[ref]: #elsewhere',
    ],
  ])('links by Markdown structure: %s', (_case, written, shown) => {
    const published = publishedFixture();
    (at(published, 'paths', '/v1/brains/{brainId}', 'get') as Json).description = written;
    expect(at(viewOf(published), 'paths', '/v1/brains/{brainId}', 'get', 'description')).toBe(
      shown,
    );
  });

  test('links every published operation mentioned in one description', () => {
    const published = publishedFixture();
    Object.assign(at(published, 'paths', '/v1/brains/{brainId}', 'get') as Json, {
      description: 'Use `me_get` or `brains_search`.',
    });
    const view = viewOf(published);

    expect(at(view, 'paths', '/v1/brains/{brainId}', 'get', 'description')).toBe(
      'Use [`me_get`](#tag/account/GET/v1/me) or [`brains_search`](#tag/brains/QUERY/v1/brains/{brainId}).',
    );
  });

  test('links under a tag written with underscores by its Scalar slug', () => {
    const published = publishedFixture();
    (at(published, 'paths', '/v1/me', 'get') as Json).tags = ['shared_with_me'];
    (at(published, 'paths', '/v1/brains/{brainId}', 'get') as Json).description = '`me_get`';
    expect(at(viewOf(published), 'paths', '/v1/brains/{brainId}', 'get', 'description')).toBe(
      '[`me_get`](#tag/shared-with-me/GET/v1/me)',
    );
  });

  test('leaves the published document as it was', () => {
    const published = publishedFixture();
    apiReferenceView(published);
    expect(published).toEqual(publishedFixture());
  });
});

const CATCH_ALL_DESCRIPTIONS: ReadonlySet<unknown> = new Set([
  'An error this operation does not list, such as a code a later release added. A code the operation lists always matches its own schema.',
  'A problem type this operation does not list, such as one a later release added. A type the operation lists always matches its own schema.',
]);

function isDescribedCatchAll(node: unknown): boolean {
  return (
    typeof node === 'object' &&
    node !== null &&
    CATCH_ALL_DESCRIPTIONS.has((node as Json).description) &&
    Array.isArray((node as Json).allOf)
  );
}

function withoutDescribedCatchAlls(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutDescribedCatchAlls);
  if (typeof node !== 'object' || node === null) return node;
  const out = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === 'example' || key === 'examples' ? value : withoutDescribedCatchAlls(value),
    ]),
  ) as Json;
  for (const keyword of ['oneOf', 'anyOf']) {
    const branches = out[keyword];
    if (!Array.isArray(branches) || !branches.some(isDescribedCatchAll)) continue;
    const listed = branches.filter((branch) => !isDescribedCatchAll(branch));
    if (listed.length > 1) out[keyword] = listed;
    else {
      const { [keyword]: _branches, ...union } = out;
      return { ...(listed[0] as Json), ...union };
    }
  }
  return out;
}

function narrowedModelOf(branch: Json): string | undefined {
  const [model] = Array.isArray(branch.allOf) ? (branch.allOf as unknown[]) : [];
  if (typeof model !== 'object' || model === null || Object.keys(model).length !== 1)
    return undefined;
  const { $ref } = model as Json;
  return typeof $ref === 'string' && $ref.startsWith('#/components/schemas/')
    ? $ref.slice('#/components/schemas/'.length)
    : undefined;
}

function withoutModelTitles(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutModelTitles);
  if (typeof node !== 'object' || node === null) return node;
  const { title, ...rest } = node as Json;
  const out = Object.fromEntries(
    Object.entries(rest).map(([key, value]) => [
      key,
      key === 'example' || key === 'examples' ? value : withoutModelTitles(value),
    ]),
  );
  return title === undefined || title === narrowedModelOf(node as Json) ? out : { ...out, title };
}

function operationsById(document: Json): Map<string, Json> {
  const operations = new Map<string, Json>();
  everyNode(document.paths, (node) => {
    if (typeof node.operationId === 'string') operations.set(node.operationId, node);
  });
  return operations;
}

function everyNode(node: unknown, visit: (node: Json) => void): void {
  if (Array.isArray(node)) for (const item of node) everyNode(item, visit);
  else if (typeof node === 'object' && node !== null) {
    visit(node as Json);
    for (const value of Object.values(node)) everyNode(value, visit);
  }
}

const contracts = [
  ['public', publicApiOpenApiDocument],
  ['local', localApiOpenApiDocument],
] as const;

test.each(contracts)('the %s OpenAPI document uses every schema', (_, document) => {
  const schemas = at(document as Json, 'components', 'schemas') as Record<string, Json>;
  const { paths } = inlineSharedComponents(document as { paths: object });
  const used = reachedComponents(paths, schemas);
  expect(Object.keys(schemas).filter((name) => !used.has(name))).toEqual([]);
});

test('the APIs give their distinct invalid request details separate names', () => {
  const cloud = at(publicApiOpenApiDocument as Json, 'components', 'schemas') as Json;
  const local = at(localApiOpenApiDocument as Json, 'components', 'schemas') as Json;
  expect(cloud.BadRequest).toMatchObject({ properties: { data: ref('InvalidRequestDetails') } });
  expect(cloud.InvalidRequestDetails).toMatchObject({ properties: { field: { type: 'string' } } });
  expect(local).not.toHaveProperty('InvalidRequestDetails');
  expect(local.BadRequest).toMatchObject({
    properties: { data: ref('LocalInvalidRequestDetails') },
  });
  expect(local.LocalInvalidRequestDetails).toMatchObject({
    properties: {
      issues: { type: 'array', items: ref('InputValidationIssue') },
      detail: { type: 'string' },
      contentControlAdmission: { const: true },
      type: { type: 'string' },
    },
  });
});

test('local schema properties describe their values or refer to a schema', () => {
  const schemas = at(localApiOpenApiDocument as Json, 'components', 'schemas') as Record<
    string,
    Json
  >;
  const missing: string[] = [];
  for (const [name, schema] of Object.entries(schemas))
    everyNode(schema, ({ properties }) => {
      for (const [key, field] of Object.entries((properties ?? {}) as Record<string, Json>))
        if (!field.$ref && !(typeof field.description === 'string' && field.description.trim()))
          missing.push(`${name}.${key}`);
    });
  expect(missing).toEqual([]);
});

test.each(contracts)(
  'the %s OpenAPI responses never repeat a status as the description',
  (_, document) => {
    const spec = inlineSharedComponents(document as { paths: object });
    for (const operation of documentOperations(spec)) {
      for (const response of Object.values(operation.responses ?? {})) {
        const { description } = response as Json;
        if (typeof description === 'string') expect(description).not.toMatch(/^\d{3}$/);
      }
    }
  },
);

describe('the API reference view of the published /v1 document', () => {
  const published = structuredClone(apiDocsSpecification) as Json;
  const view = apiReferenceView(apiDocsSpecification) as Json;
  const schemas = at(view, 'components', 'schemas') as Record<string, Json>;

  test('keeps desktop sync in the Cloud contract and out of both public documents', () => {
    const contract = publicApiOpenApiDocument as Json;
    const prefix = '/v1/brains/{brainId}/folder-sync/';
    const paths = Object.keys(contract.paths as Json);
    expect(paths).toContain(`${prefix}bindings/{bindingId}/replace`);
    expect(at(contract, 'components', 'schemas', 'FolderSyncReplacement')).toBeDefined();
    for (const document of [published, view]) {
      expect(Object.keys(document.paths as Json)).toEqual(
        paths.filter((path) => !path.startsWith(prefix) && !path.includes('/imports/')),
      );
      expect(at(document, 'components', 'schemas', 'FolderSyncReplacement')).toBeUndefined();
      expect(document.tags).not.toContainEqual(expect.objectContaining({ name: 'folder_sync' }));
      expect(JSON.stringify(document['x-tagGroups'])).not.toContain('folder_sync');
      expect(JSON.stringify(document).match(/\/folder-sync\/|brains_folderSync_/g)).toBeNull();
    }
  });

  test('keeps whole-brain imports and contentSource in the Cloud contract and out of both public documents', () => {
    const contract = publicApiOpenApiDocument as Json;
    const contractOperations = operationsById(contract);
    const imports = [...contractOperations.keys()].filter((id) => id.startsWith('brains_imports_'));
    expect(imports).toHaveLength(5);
    for (const model of [
      'FileTransferImportRegister',
      'FileTransferImportReceipt',
      'ImportProblem',
    ])
      expect(at(contract, 'components', 'schemas', model)).toBeDefined();
    const create = contractOperations.get('brains_create') as Json;
    const body = ['requestBody', 'content', 'application/json', 'schema', 'properties'];
    expect(at(create, ...body, 'contentSource')).toMatchObject({ const: 'local_import' });
    expect(at(create, 'x-openknowledge', 'mcp', 'omit')).toEqual(['contentSource']);
    for (const document of [published, view]) {
      const operations = operationsById(document);
      for (const id of imports) expect(operations.has(id), id).toBe(false);
      for (const id of [
        'brains_files_import',
        'brains_uploads_usage_get',
        'brains_uploads_parts_update',
      ])
        expect(operations.has(id), id).toBe(true);
      expect(
        Object.keys(document.paths as Json).filter((path) => path.includes('/imports/')),
      ).toEqual([]);
      const models = Object.keys(at(document, 'components', 'schemas') as Json);
      expect(
        models.filter((name) =>
          /^(FileTransferImport|Import(Problem|Receipt|Manifest))/.test(name),
        ),
      ).toEqual([]);
      const created = operations.get('brains_create') as Json;
      expect(at(created, ...body, 'name')).toBeDefined();
      expect(at(created, ...body)).not.toHaveProperty('contentSource');
      expect(at(created, 'x-openknowledge', 'mcp')).toEqual({ summary: expect.any(String) });
      expect(
        JSON.stringify(document).match(
          /contentSource|local_import|openknowledge-skill-file|Importing a brain|Import receipt|#tag\/import/g,
        ),
      ).toBeNull();
    }
  });

  test('both documents resolve every reference, including shared upload targets', () => {
    for (const document of [published, view]) {
      const schemes = new Set<string>();
      everyNode(document, ({ security }) => {
        if (Array.isArray(security))
          for (const requirement of security)
            for (const name of Object.keys(requirement)) schemes.add(name);
      });
      expect(schemes).toContain('OkOAuth');
      for (const name of schemes)
        expect(at(document, 'components', 'securitySchemes', name)).toBeDefined();
      const models = at(document, 'components', 'schemas') as Json;
      expect(at(models, 'UploadTarget', 'oneOf')).toContainEqual(ref('UploadNewTarget'));
      expect(at(models, 'UploadFolderSyncTarget', 'properties', 'operation')).toEqual(
        ref('FolderSyncUploadAssociation'),
      );
      const missing = new Set<string>();
      everyNode(document, ({ $ref }) => {
        if (typeof $ref === 'string' && at(document, ...$ref.slice(2).split('/')) === undefined)
          missing.add($ref);
      });
      expect(missing).toEqual(new Set());
    }
  });

  test('shows no catch-all branch and no unlisted status range', () => {
    let catchAlls = 0;
    let ranges = 0;
    everyNode(published, (node) => {
      if (isUnlistedCatchAll(node)) catchAlls += 1;
    });
    expect(catchAlls).toBeGreaterThan(0);
    catchAlls = 0;
    everyNode(view, (node) => {
      if (isUnlistedCatchAll(node) || isDescribedCatchAll(node)) catchAlls += 1;
      if (Object.hasOwn(node, '4XX') || Object.hasOwn(node, '5XX')) ranges += 1;
    });
    expect({ catchAlls, ranges }).toEqual({ catchAlls: 0, ranges: 0 });
  });

  test('changes nothing else the published document says', () => {
    const expected = withoutDescribedCatchAlls(published) as Json;
    expect(published.servers).toMatchObject([
      { url: 'https://app.openknowledge.com' },
      { url: '/' },
    ]);
    expected.servers = [{ url: '/' }];
    for (const item of Object.values(expected.paths as Record<string, Json>))
      for (const operation of Object.values(item))
        if (typeof operation === 'object' && operation !== null && 'responses' in operation) {
          const responses = operation.responses as Json;
          delete responses['4XX'];
          delete responses['5XX'];
        }
    const expectedResponses = at(expected, 'components', 'responses') as Json;
    for (const name of Object.keys(expectedResponses)) {
      if (Object.hasOwn(at(view, 'components', 'responses') as Json, name)) continue;
      expect(at(expectedResponses, name, 'description'), name).toBe(UNLISTED_STATUS_TEXT);
      delete expectedResponses[name];
    }
    const shown = withoutOperationLinks(withoutModelTitles(structuredClone(view))) as Json;
    const shownSchemas = at(shown, 'components', 'schemas') as Record<string, Json>;
    for (const schema of Object.values(shownSchemas)) delete schema['x-tags'];
    const modelGroup = (shown['x-tagGroups'] as { tags: string[] }[]).pop();
    shown.tags = (shown.tags as Json[]).filter(
      ({ name }) => !modelGroup?.tags.includes(String(name)),
    );
    const guide = (shown.tags as Json[]).find(({ name }) => name === 'Errors and limits');
    if (guide === undefined) throw new Error('The view has no errors guide');
    const written = String(guide.description);
    const section = written.lastIndexOf('\n\n### Unlisted errors\n\n');
    expect(section).toBeGreaterThan(0);
    guide.description = written.slice(0, section);
    (shown.info as Json).description = String(at(shown, 'info', 'description')).replace(
      `\n\n${MACHINE_DOCUMENT_NOTE}`,
      '',
    );

    expect(shown).toEqual(expected);
  });

  test('names the response shared by every 4XX and 5XX for neither status class', () => {
    const shared = new Set<unknown>();
    for (const item of Object.values(published.paths as Record<string, Json>))
      for (const operation of Object.values(item)) {
        const responses = (operation as Json).responses as Record<string, Json> | undefined;
        for (const range of ['4XX', '5XX']) {
          const ref = responses?.[range]?.$ref;
          if (typeof ref === 'string' && ref.endsWith('/UnlistedStatus')) shared.add(range);
        }
      }
    expect([...shared].toSorted()).toEqual(['4XX', '5XX']);
    expect(at(published, 'components', 'responses', 'UnlistedStatus')).toMatchObject({
      description: UNLISTED_STATUS_TEXT,
    });
    expect(at(published, 'components', 'responses')).not.toHaveProperty('Status4XX');
  });

  test('keeps ErrorBody and Problem and adds no UnlistedError', () => {
    expect(schemas).toHaveProperty('ErrorBody');
    expect(schemas).toHaveProperty('Problem');
    expect(schemas).not.toHaveProperty('UnlistedError');
  });

  test('names each error branch that narrows a model after that model, in shared responses too', () => {
    const untitled: string[] = [];
    let titled = 0;
    let titledInShared = 0;
    const sharedPrefix = '#/components/responses/';
    for (const item of Object.values(view.paths as Record<string, Json>))
      for (const operation of Object.values(item)) {
        const responses = (operation as Json).responses;
        if (typeof responses !== 'object' || responses === null) continue;
        for (const [status, written] of Object.entries(responses as Json)) {
          if (!/^[45]/.test(status)) continue;
          const ref = (written as Json).$ref;
          const shared = typeof ref === 'string' && ref.startsWith(sharedPrefix);
          const response = shared
            ? (at(view, 'components', 'responses', ref.slice(sharedPrefix.length)) as Json)
            : (written as Json);
          everyNode(at(response, 'content'), (node) => {
            for (const keyword of ['oneOf', 'anyOf'])
              for (const branch of Array.isArray(node[keyword]) ? (node[keyword] as Json[]) : []) {
                const model = narrowedModelOf(branch);
                if (model === undefined) continue;
                if (branch.title !== model) {
                  untitled.push(`${String((operation as Json).operationId)} ${status} ${model}`);
                  continue;
                }
                titled += 1;
                if (shared) titledInShared += 1;
              }
          });
        }
      }
    expect(titled).toBeGreaterThan(0);
    expect(titledInShared).toBeGreaterThan(0);
    expect(untitled).toEqual([]);
  });

  test('links a published operation mention to where Scalar shows that operation', () => {
    expect(JSON.stringify(view)).toContain(
      '[`skillRegistry_get`](#tag/skill-registry/GET/v1/skill-registry/skill)',
    );
  });

  test('links the errors guide to the unlisted models, under the tag that shows each one', () => {
    const guide = (view.tags as Json[]).find(({ name }) => name === 'Errors and limits');
    const links = [...String(guide?.description).matchAll(/\(#tag\/([a-z-]+)\/models\/(\w+)\)/g)];
    expect(links.map(([, , model]) => model)).toEqual(['ErrorBody', 'Problem']);
    for (const [, slug, model = ''] of links)
      expect(String(schemas[model]?.['x-tags']).toLowerCase().replaceAll(' ', '-'), model).toBe(
        slug,
      );
  });

  test('files every model under one model tag of the Models group', () => {
    const group = (view['x-tagGroups'] as { name: string; tags: string[] }[]).at(-1);
    expect(group?.name).toBe('Models');
    for (const [model, schema] of Object.entries(schemas))
      expect(group?.tags, model).toContain((schema['x-tags'] as string[])[0]);
    expect(schemas.ErrorBody?.['x-tags']).toEqual(['Error models']);
    expect(schemas.Problem?.['x-tags']).toEqual(['Error models']);
  });
});

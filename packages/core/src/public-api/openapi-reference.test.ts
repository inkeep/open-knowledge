import { describe, expect, test } from 'vitest';
import { publicApiOpenApiDocument } from '../public-api-openapi.generated.ts';
import { apiReferenceView, MACHINE_DOCUMENT_NOTE } from './openapi-reference.ts';
import { isUnlistedCatchAll } from './openapi-unlisted.ts';

type Json = Record<string, unknown>;

const CODE_CATCH_ALL = {
  allOf: [
    { $ref: '#/components/schemas/UndefinedError' },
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
    { $ref: '#/components/schemas/UnlistedProblem' },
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
            '4XX': unlistedStatus('UndefinedError'),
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
        UndefinedError: {
          title: 'UndefinedError',
          type: 'object',
          properties: { defined: { type: 'boolean' }, code: { type: 'string' } },
          required: ['defined', 'code'],
          description: 'An unlisted error.',
          additionalProperties: false,
        },
        UnlistedProblem: { type: 'object', properties: { type: { type: 'string' } } },
        NotFound: { type: 'object', properties: { code: { const: 'NOT_FOUND' } } },
        Gone: { type: 'object', properties: { code: { const: 'GONE' } } },
        TooLarge: { type: 'object', properties: { type: { const: 'urn:x:too-large' } } },
        Unused: { type: 'string' },
      },
      responses: { Unlisted: unlistedStatus('UnlistedProblem') },
    },
  };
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
      { allOf: [ref('Brain'), { properties: { code: { enum: ['X'] } } }] },
      { allOf: [{ ...ref('Gone'), description: 'Not a bare ref' }, CODE_CATCH_ALL.allOf[1]] },
    ]);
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

  test('publishes UnlistedError with the fields of UndefinedError, and drops UndefinedError once nothing uses it', () => {
    const view = viewOf(publishedFixture());
    const schemas = at(view, 'components', 'schemas') as Json;
    const {
      title: _title,
      description: _description,
      ...fields
    } = at(publishedFixture(), 'components', 'schemas', 'UndefinedError') as Json;
    expect(schemas.UnlistedError).toEqual({
      ...fields,
      title: 'UnlistedError',
      description:
        'An error this operation does not list, such as a code a later release added. A code the operation lists always matches its own schema.',
      'x-tags': ['Error models'],
    });
    expect(schemas).not.toHaveProperty('UndefinedError');
    expect(schemas).toHaveProperty('UnlistedProblem');
  });

  test('keeps UndefinedError while a listed answer still names it', () => {
    const published = publishedFixture();
    const responses = at(published, 'paths', '/v1/me', 'get', 'responses') as Json;
    responses['422'] = json(ref('UndefinedError'));
    expect(at(viewOf(published), 'components', 'schemas')).toHaveProperty('UndefinedError');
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
    expect(tagOf('UnlistedProblem')).toEqual(['Error models']);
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
      '#tag/error-models/models/UnlistedError',
      '#tag/error-models/models/UnlistedProblem',
    ]);
    expect(at(view, 'info', 'description')).toBe(`Overview.\n\n${MACHINE_DOCUMENT_NOTE}`);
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

function everyNode(node: unknown, visit: (node: Json) => void): void {
  if (Array.isArray(node)) for (const item of node) everyNode(item, visit);
  else if (typeof node === 'object' && node !== null) {
    visit(node as Json);
    for (const value of Object.values(node)) everyNode(value, visit);
  }
}

describe('the API reference view of the published /v1 document', () => {
  const published = structuredClone(publicApiOpenApiDocument) as Json;
  const view = apiReferenceView(publicApiOpenApiDocument) as Json;
  const schemas = at(view, 'components', 'schemas') as Record<string, Json>;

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
    const expectedSchemas = at(expected, 'components', 'schemas') as Json;
    if (!Object.hasOwn(schemas, 'UndefinedError')) delete expectedSchemas.UndefinedError;

    const shown = structuredClone(view);
    const shownSchemas = at(shown, 'components', 'schemas') as Record<string, Json>;
    delete shownSchemas.UnlistedError;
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

  test('drops UndefinedError only when nothing in the view names it', () => {
    let named = false;
    everyNode(view, (node) => {
      if (node.$ref === '#/components/schemas/UndefinedError') named = true;
    });
    expect(Object.hasOwn(schemas, 'UndefinedError')).toBe(named);
    expect(schemas.UnlistedError?.title).toBe('UnlistedError');
  });

  test('links the errors guide to the unlisted models, under the tag that shows each one', () => {
    const guide = (view.tags as Json[]).find(({ name }) => name === 'Errors and limits');
    const links = [...String(guide?.description).matchAll(/\(#tag\/([a-z-]+)\/models\/(\w+)\)/g)];
    expect(links.map(([, , model]) => model)).toEqual(['UnlistedError', 'UnlistedProblem']);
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
    expect(schemas.UnlistedError?.['x-tags']).toEqual(['Error models']);
    expect(schemas.UnlistedProblem?.['x-tags']).toEqual(['Error models']);
  });
});

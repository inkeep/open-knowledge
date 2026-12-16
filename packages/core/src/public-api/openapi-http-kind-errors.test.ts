import { describe, expect, it } from 'vitest';
import { composeHttpKindErrors } from './openapi-http-kind-errors.ts';

function notFound(data: string, description: string) {
  return {
    type: 'object',
    description,
    properties: {
      defined: { const: true },
      code: { const: 'NOT_FOUND' },
      message: { type: 'string' },
      data: { $ref: `#/components/schemas/${data}` },
    },
    required: ['defined', 'code', 'message', 'data'],
    additionalProperties: false,
  };
}

function missing(resource: string) {
  return {
    type: 'object',
    properties: { resource: { type: 'string', enum: [resource] } },
    required: ['resource'],
  };
}

function reply(name: string) {
  return { content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } } };
}

describe('composeHttpKindErrors', () => {
  it('keeps the meaning an error variant was given when it merges into its status model', () => {
    const paths = {
      '/documents': { get: { responses: { '404': reply('NotFoundDocument') } } },
      '/brains': { get: { responses: { '404': reply('NotFoundBrain') } } },
    };
    const schemas: Record<string, unknown> = {
      NotFoundDocument: notFound('MissingDocument', 'Not found.'),
      NotFoundBrain: notFound('MissingBrain', 'Not found.'),
      MissingDocument: missing('document'),
      MissingBrain: missing('brain'),
    };

    composeHttpKindErrors(
      paths,
      schemas,
      new Map([['NotFoundBrain', 'The brain exists, but this caller may not know that.']]),
    );

    const brain = paths['/brains'].get.responses['404'].content['application/json'].schema;
    const document = paths['/documents'].get.responses['404'].content['application/json'].schema;
    expect(brain).toMatchObject({
      allOf: [{ $ref: '#/components/schemas/NotFound' }, expect.any(Object)],
      description: 'The brain exists, but this caller may not know that.',
    });
    expect(document).toMatchObject({
      allOf: [{ $ref: '#/components/schemas/NotFound' }, expect.any(Object)],
    });
    expect(document).not.toHaveProperty('description');
    expect(Object.keys(schemas)).not.toContain('NotFoundBrain');
  });
});

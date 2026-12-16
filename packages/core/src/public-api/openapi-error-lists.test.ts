import { expect, test } from 'vitest';
import { eachSchemaNode } from './openapi-error-lists.ts';

test('walks a property named like a value keyword as a schema, and a value keyword as data', () => {
  const visited: string[] = [];
  eachSchemaNode(
    {
      properties: {
        default: { $ref: '#/components/schemas/Fallback' },
        enum: { $ref: '#/components/schemas/Choice' },
      },
      enum: [{ $ref: '#/components/schemas/NotASchema' }],
      'x-openknowledge': { $ref: '#/components/schemas/NotASchemaEither' },
    },
    (node) => {
      if (typeof node.$ref === 'string') visited.push(node.$ref);
    },
  );
  expect(visited).toEqual(['#/components/schemas/Fallback', '#/components/schemas/Choice']);
});

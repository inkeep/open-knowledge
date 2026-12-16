import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { expect, test } from 'vitest';
import { publicApiContract } from './contract.ts';
import { earlierAnswerOf } from './earlier-answers.ts';
import { buildPublicApiDocument } from './openapi-document.ts';

test('account registry reads publish the API client credential and need no brain', async () => {
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate(publicApiContract, { version: '3.2.0' });
  const registry = Object.entries(document.paths ?? {}).filter(([path]) =>
    path.includes('skill-registry'),
  );
  expect(registry.map(([path]) => path).sort()).toEqual([
    '/v1/skill-registry',
    ...['discover', 'search', 'skill'].map((path) => `/v1/skill-registry/${path}`),
  ]);
  for (const [path, item] of registry) {
    expect(item?.get, path).toMatchObject({
      security: [{ OkOAuth: [] }],
      'x-openknowledge': { permission: { requires: { kind: 'authenticated-account' } } },
    });
    expect(item?.get?.deprecated, path).not.toBe(true);
    expect(item?.get?.parameters, path).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'brainId' })]),
    );
  }
});

test('registry search, list and discover answer RegistrySkill items, and get answers a RegistrySkillListing', async () => {
  const document = await buildPublicApiDocument();
  const reply = (path: string) =>
    document.paths?.[path]?.get?.responses?.['200']?.content?.['application/json']?.schema;
  for (const path of [
    '/v1/skill-registry',
    '/v1/skill-registry/search',
    '/v1/skill-registry/discover',
  ])
    expect(reply(path), path).toMatchObject({
      properties: { items: { items: { $ref: '#/components/schemas/RegistrySkill' } } },
    });
  expect(reply('/v1/skill-registry/skill')).toEqual({
    $ref: '#/components/schemas/RegistrySkillListing',
  });
  expect(document.components?.schemas?.RegistrySkill).toMatchObject({
    required: ['name', 'source', 'description', 'installs'],
  });
});

test('a list page from a server that left out description reads as a null description', () => {
  const earlier = {
    items: [
      { name: 'design', source: 'o/r', installs: 9 },
      { name: 'notes', source: 'o/r', description: null, installs: 2 },
    ],
    nextCursor: null,
  };
  expect(earlierAnswerOf('skillRegistry_list')?.(earlier)).toEqual({
    items: [
      { name: 'design', source: 'o/r', description: null, installs: 9 },
      { name: 'notes', source: 'o/r', description: null, installs: 2 },
    ],
    nextCursor: null,
  });
});

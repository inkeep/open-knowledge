import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { expect, test } from 'vitest';
import { publicApiContract } from './contract.ts';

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

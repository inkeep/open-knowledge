import { expect, test, vi } from 'vitest';
import { createLocalApiDocs, createPublicApiDocs } from './public-api-docs.ts';

const loaded = vi.hoisted(() => new Set<string>());

vi.mock(import('@inkeep/openknowledge-core/public-api-openapi'), async (load) => {
  loaded.add('public');
  return load();
});

vi.mock(import('@inkeep/openknowledge-core/local-api-openapi'), async (load) => {
  loaded.add('local');
  return load();
});

test('opening the API reference page leaves both specifications unloaded until requested', async () => {
  const api = createPublicApiDocs();
  const local = createLocalApiDocs();
  const page = await api.request('/v1/docs');
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('/v1/openapi.json');
  expect(loaded.size).toBe(0);

  const reference = await api.request('/v1/openapi.json');
  expect(reference.status).toBe(200);
  expect(reference.headers.get('cache-control')).toBe('public, max-age=300');
  expect(reference.headers.get('access-control-allow-origin')).toBe('*');
  expect(await reference.json()).toHaveProperty('paths');
  expect([...loaded]).toEqual(['public']);

  const localReference = await local.request('/v1/local/openapi.json');
  expect(localReference.status).toBe(200);
  expect(await localReference.json()).toHaveProperty('paths');
  expect([...loaded]).toEqual(['public', 'local']);
});

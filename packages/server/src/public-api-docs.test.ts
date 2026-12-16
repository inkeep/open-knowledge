import { expect, test, vi } from 'vitest';
import { SCALAR } from './api-docs-layout.ts';
import {
  createLocalApiDocs,
  createPublicApiDocs,
  PUBLIC_API_DOC_PATHS,
} from './public-api-docs.ts';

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
  expect(await page.text()).toContain('data-url="/v1/docs/openapi.json"');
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

test('every public docs path answers', async () => {
  const api = createPublicApiDocs();
  for (const path of PUBLIC_API_DOC_PATHS) expect((await api.request(path)).status, path).toBe(200);
});

test('the reference page allows the pinned Scalar script and requires its integrity', async () => {
  const response = await createPublicApiDocs().request('/v1/docs');
  expect(response.headers.get('content-security-policy')).toContain(`script-src ${SCALAR.script};`);
  expect(await response.text()).toContain(
    `<script src="${SCALAR.script}" integrity="${SCALAR.integrity}" crossorigin="anonymous"></script>`,
  );
});

test('the reference page reads the docs view of the API and offers no download, while /v1/openapi.json stays the published document', async () => {
  const { apiReferenceView, publicApiOpenApiDocument } = await import(
    '@inkeep/openknowledge-core/public-api-openapi'
  );
  const api = createPublicApiDocs();
  const page = await (await api.request('/v1/docs')).text();
  const configuration = /data-configuration='([^']*)'/.exec(page)?.[1];
  expect(JSON.parse(configuration ?? '{}')).toMatchObject({ documentDownloadType: 'none' });
  const view = await api.request('/v1/docs/openapi.json');
  expect(view.headers.get('cache-control')).toBe('public, max-age=300');
  expect(await view.json()).toEqual(apiReferenceView(publicApiOpenApiDocument));
  expect(await (await api.request('/v1/openapi.json')).json()).toEqual(publicApiOpenApiDocument);
});

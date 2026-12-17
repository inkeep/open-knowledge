import { describe, expect, it } from 'vitest';
import { BRAIN_WRITE_CLIENT_PATHS } from './brain-routes.generated.ts';
import {
  assetDownloadPath,
  assetDownloadRequestPath,
  assetDownloadRoute,
  BRAIN_PUBLIC_API_FAMILIES,
  BRAIN_PUBLIC_API_ROUTES,
  brainApiMountOf,
  brainPublicApiFamilyOfSuffix,
  brainPublicApiRoute,
} from './brain-routes.ts';
import {
  brainRoutesFromContract,
  brainWriteClientPathsFromContract,
} from './contract-derived-tables.ts';

describe('brain public API routes', () => {
  it('keeps invitation management outside brain-hosted content routes', () => {
    expect(brainPublicApiFamilyOfSuffix('invitations')).toBeUndefined();
    expect(
      brainRoutesFromContract().filter((route) => route.operationId === 'brains_invitations_list'),
    ).toEqual([]);
  });

  it('matches the routes the contract declares', () => {
    const derived = brainRoutesFromContract();
    expect(derived.length).toBeGreaterThan(0);
    expect(
      BRAIN_PUBLIC_API_ROUTES,
      'The brain route table is stale; run `pnpm --dir packages/core run api:snapshot` and commit the result.',
    ).toEqual(derived);
    expect(BRAIN_WRITE_CLIENT_PATHS).toEqual(brainWriteClientPathsFromContract());
  });

  it('has a route in every brain family and no route outside them', () => {
    expect(new Set(BRAIN_PUBLIC_API_ROUTES.map((route) => route.family))).toEqual(
      new Set(BRAIN_PUBLIC_API_FAMILIES),
    );
    for (const route of BRAIN_PUBLIC_API_ROUTES)
      expect(brainPublicApiFamilyOfSuffix(route.suffix), route.operationId).toBe(route.family);
  });

  it.each([
    [
      'GET',
      '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/versions',
      'brains_documents_versions_list',
      'read',
    ],
    [
      'HEAD',
      '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/versions',
      'brains_documents_versions_list',
      'read',
    ],
    [
      'GET',
      '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/versions/v-1',
      'brains_documents_versions_get',
      'read',
    ],
    [
      'GET',
      '/v1/workspaces/acme/brains/handbook/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/headings',
      'brains_documents_headings_list',
      'read',
    ],
    ['GET', '/v1/brains/p/documents/lookup', 'brains_documents_lookup', 'read'],
    ['GET', '/v1/brains/p/documents/content', 'brains_documents_content_lookup', 'read'],
    [
      'GET',
      '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd',
      'brains_documents_get',
      'read',
    ],
    [
      'GET',
      '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/content',
      'brains_documents_content_get',
      'read',
    ],
    ['QUERY', '/v1/brains/p/folders/revisions', 'brains_folders_revisions_get', 'read'],
    ['QUERY', '/v1/brains/p/search', 'brains_search', 'read'],
    [
      'POST',
      '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/versions/v-1/restore',
      'brains_documents_versions_restore',
      'action',
    ],
    ['PATCH', '/v1/brains/p/settings', 'brains_settings_update', 'update'],
    ['DELETE', '/v1/brains/p/comments/t-1', 'brains_comments_delete', 'delete'],
    ['GET', '/v1/brains/p/assets/lookup', 'brains_assets_lookup', 'read'],
    ['GET', '/v1/brains/p/assets/a-1/versions', 'brains_assets_versions_list', 'read'],
    ['GET', '/v1/brains/p/assets/ast_01m924vys4evnsgh9h8b57ed1y', 'brains_assets_get', 'read'],
    ['HEAD', '/v1/workspaces/acme/brains/handbook/assets/a-1', 'brains_assets_get', 'read'],
    ['GET', '/v1/brains/p/uploads', 'brains_uploads_list', 'read'],
    ['GET', '/v1/brains/p/uploads/upl-1', 'brains_uploads_get', 'read'],
    ['DELETE', '/v1/brains/p/uploads/upl-1', 'brains_uploads_delete', 'delete'],
  ])('%s %s is %s, a %s', (method, path, operationId, effect) => {
    expect(brainPublicApiRoute(method, path)).toMatchObject({ operationId, effect });
  });

  it.each([
    ['PUT', '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/versions'],
    ['GET', '/v1/brains/p/documents/doc_01jcx3r7m8e9fq2v5w6yz0abcd/versions/v-1/restore'],
    ['GET', '/v1/brains/p/members'],
    ['GET', '/v1/brains/p/invitations'],
    ['GET', '/v1/workspaces/acme/brains/handbook/invitations'],
    ['GET', '/v1/brains/p/file-invitations'],
    ['GET', '/v1/me'],
  ])('%s %s matches no brain route', (method, path) => {
    expect(brainPublicApiRoute(method, path)).toBeUndefined();
  });
});

const ASSET = 'ast_01jcx3r7m8e9fq2v5w6yz0abcd';
const LEGACY_ASSET = '8f14e45f-ceea-467f-a0e6-4b5c8d9e0a1b';
const VERSION = 'aver_01jcx3r7m8e9fq2v5w6yz0abce';

describe('the asset download routes', () => {
  it.each([
    ['HEAD', '/v1/brains/brn_1/assets/download', { form: 'path' }],
    ['HEAD', `/v1/brains/brn_1/assets/${ASSET}/download`, { form: 'id', assetId: ASSET }],
    [
      'HEAD',
      `/v1/workspaces/acme/brains/handbook/assets/${ASSET}/versions/${VERSION}/download`,
      { form: 'version', assetId: ASSET, version: VERSION },
    ],
    ['POST', '/v1/brains/brn_1/assets/download', undefined],
    ['DELETE', `/v1/brains/brn_1/assets/${ASSET}/download`, undefined],
    ['GET', '/v1/brains/brn_1/assets/download/extra', undefined],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/download/extra`, undefined],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/history/${VERSION}/download`, undefined],
    ['GET', '/v1/brains/brn_1/assets/./download', undefined],
    ['GET', `/v1/brains/brn_1/assets/../versions/${VERSION}/download`, undefined],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/versions/./download`, undefined],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/versions/../download`, undefined],
    [
      'GET',
      '/v1/brains/brn_1/assets/file-X/versions/.v2/download',
      { form: 'version', assetId: 'file-X', version: '.v2' },
    ],
    ['GET', '/v1/brains/brn_1/assets/content', undefined],
    ['GET', `/v1/brains/brn_1/assets/versions/${VERSION}/download`, undefined],
    ['GET', '/brains/brn_1/assets/download', undefined],
  ])('%s %s is the download route %o', (method, pathname, route) => {
    expect(assetDownloadRoute(method, pathname)).toEqual(route);
  });

  it.each([
    ['path', 'GET', '/v1/brains/brn_1/assets/download'],
    ['id', 'GET', `/v1/brains/brn_1/assets/${ASSET}/download`],
    ['version', 'GET', `/v1/brains/brn_1/assets/${ASSET}/versions/${VERSION}/download`],
  ] as const)(
    'the published %s download path is the one the matcher claims',
    (form, method, pathname) => {
      const published = assetDownloadPath(form)
        .replace('{brainId}', 'brn_1')
        .replace('{assetId}', ASSET)
        .replace('{version}', VERSION);
      expect(published).toBe(pathname);
      expect(assetDownloadRoute(method, published)?.form).toBe(form);
    },
  );

  it.each([
    [{ by: 'brain', brainId: 'brn_1' }, { form: 'path' }, '/v1/brains/brn_1/assets/download'],
    [
      { by: 'brain', brainId: 'brn_1' },
      { form: 'id', assetId: ASSET },
      `/v1/brains/brn_1/assets/${ASSET}/download`,
    ],
    [
      { by: 'brain', brainId: 'brn_1' },
      { form: 'version', assetId: ASSET, version: VERSION },
      `/v1/brains/brn_1/assets/${ASSET}/versions/${VERSION}/download`,
    ],
    [
      { by: 'workspace', workspaceId: 'acme', brainId: 'handbook' },
      { form: 'path' },
      '/v1/workspaces/acme/brains/handbook/assets/download',
    ],
    [
      { by: 'workspace', workspaceId: 'acme', brainId: 'handbook' },
      { form: 'id', assetId: LEGACY_ASSET },
      `/v1/workspaces/acme/brains/handbook/assets/${LEGACY_ASSET}/download`,
    ],
    [
      { by: 'workspace', workspaceId: 'acme', brainId: 'handbook' },
      { form: 'version', assetId: ASSET, version: VERSION },
      `/v1/workspaces/acme/brains/handbook/assets/${ASSET}/versions/${VERSION}/download`,
    ],
  ] as const)(
    'a request for %o reads %o at %s, which the matcher claims back',
    (mount, route, pathname) => {
      expect(assetDownloadRequestPath(mount, route)).toBe(pathname);
      expect(assetDownloadRoute('GET', pathname)).toEqual(route);
      expect(brainApiMountOf(pathname)).toEqual(mount);
    },
  );

  it.each([
    '/brains/brn_1/assets/download',
    '/v1/brains/brn_1',
    '/v1/workspaces/acme/assets/download',
    '/brains/brn_1/v1/brains/brn_1/assets/download',
  ])('%s is on no brain mount', (pathname) => {
    expect(brainApiMountOf(pathname)).toBeUndefined();
  });

  it('a version recorded before prefixed IDs, as 32 lowercase hex digits, names a version download', () => {
    const recorded = '0123456789abcdef0123456789abcdef';
    expect(
      assetDownloadRoute('GET', `/v1/brains/brn_1/assets/${ASSET}/versions/${recorded}/download`),
    ).toEqual({ form: 'version', assetId: ASSET, version: recorded });
  });

  it('each identifier is one encoded path segment', () => {
    const route = { form: 'version', assetId: 'e?f', version: 'g#h%20' } as const;
    const pathname = assetDownloadRequestPath(
      { by: 'workspace', workspaceId: 'a/b', brainId: 'c d' },
      route,
    );
    expect(pathname).toBe(
      '/v1/workspaces/a%2Fb/brains/c%20d/assets/e%3Ff/versions/g%23h%2520/download',
    );
    expect(assetDownloadRoute('GET', pathname)).toEqual(route);
  });

  it('matches a mount by its exact decoded brain and workspace IDs', () => {
    const mount = { by: 'workspace', workspaceId: 'a?b', brainId: 'c d%20' } as const;
    const pathname = assetDownloadRequestPath(mount, { form: 'path' });
    expect(brainApiMountOf(pathname)).toEqual(mount);
    expect(brainApiMountOf('/v1/brains/a%2Fb/assets/download')).toBeUndefined();
  });

  it.each(['%2E%2E', 'bad%escape'])('does not match an invalid download segment %s', (segment) => {
    expect(
      assetDownloadRoute('GET', `/v1/brains/brn_1/assets/${segment}/download`),
    ).toBeUndefined();
    expect(
      assetDownloadRoute('GET', `/v1/brains/brn_1/assets/${ASSET}/versions/${segment}/download`),
    ).toBeUndefined();
  });

  it.each([
    ['GET', '/v1/brains/brn_1/assets/lookup', 'brains_assets_lookup'],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}`, 'brains_assets_get'],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/versions`, 'brains_assets_versions_list'],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/versions/${VERSION}`, 'brains_assets_versions_get'],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/versions/download`, 'brains_assets_versions_get'],
    [
      'POST',
      `/v1/brains/brn_1/assets/${ASSET}/versions/${VERSION}/restore`,
      'brains_assets_versions_restore',
    ],
  ])('%s %s stays its own operation and is no download route', (method, pathname, operationId) => {
    expect(brainPublicApiRoute(method, pathname)?.operationId).toBe(operationId);
    expect(assetDownloadRoute(method, pathname)).toBeUndefined();
  });

  it.each([
    ['GET', '/v1/brains/brn_1/assets/download', 'path'],
    ['HEAD', '/v1/workspaces/acme/brains/handbook/assets/download', 'path'],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/download`, 'id'],
    ['GET', `/v1/brains/brn_1/assets/${ASSET}/versions/${VERSION}/download`, 'version'],
  ])('%s %s is the %s download route and no contract operation', (method, pathname, form) => {
    expect(assetDownloadRoute(method, pathname)?.form).toBe(form);
    expect(brainPublicApiRoute(method, pathname)).toBeUndefined();
  });
});

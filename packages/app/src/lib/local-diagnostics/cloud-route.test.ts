import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { cloudRoute } from './cloud-route';

test('a /v1 request is labelled with its top-level resource and nothing after it', () => {
  expect(cloudRoute('/v1/brains/private-brain/documents/private-doc')).toBe('/v1/brains/*');
  expect(cloudRoute('/v1/workspaces/private-workspace/brains')).toBe('/v1/workspaces/*');
  expect(cloudRoute('/v1/me/notifications?cursor=secret')).toBe('/v1/me/*');
  expect(cloudRoute('/v1/invitations/private-invitation/preview?token=secret')).toBe(
    '/v1/invitations/*',
  );
  expect(cloudRoute('/v1/me/invitations/private-invitation/accept')).toBe('/v1/me/*');
  expect(cloudRoute('/v1/workspaces/private/invitations/secret/resend')).toBe('/v1/workspaces/*');
});

test('a /v1 request outside the public API contract keeps the shared resource label', () => {
  expect(cloudRoute('/v1/mcp')).toBe('/v1/:resource');
  expect(cloudRoute('/v1/private-resource/secret')).toBe('/v1/:resource');
  expect(cloudRoute('/v1')).toBe('/v1/:resource');
});

test('every top-level resource of the public API contract has its own label', () => {
  const resources = new Set(
    listPublicApiProcedures(publicApiContract)
      .map((entry) => entry.route.path)
      .filter((path) => path.startsWith('/v1/'))
      .map((path) => path.split('/')[2]),
  );
  expect(resources.size).toBeGreaterThan(1);
  for (const resource of resources)
    expect(cloudRoute(`/v1/${resource}/private-id`)).toBe(`/v1/${resource}/*`);
});

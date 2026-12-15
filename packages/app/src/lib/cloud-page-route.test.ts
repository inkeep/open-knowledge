import { readdirSync } from 'node:fs';
import { publicApiOpenApiDocument } from '@inkeep/openknowledge-core/public-api-openapi';
import { expect, test } from 'vitest';
import { cloudPageRoute } from './cloud-page-route';

test.each([
  ['/', '/'],
  ['', '/'],
  ['/acme-team', '/:workspace'],
  ['/acme-team/', '/:workspace'],
  ['/acme-team/~/settings/members', '/:workspace/~/settings'],
  ['/acme-team/~/trash', '/:workspace/~'],
  ['/acme-team/launch-notes', '/:workspace/:brain'],
  ['/acme-team/launch-notes/', '/:workspace/:brain'],
  ['/acme-team/launch-notes/~/settings/general', '/:workspace/:brain/~/settings'],
  ['/acme-team/launch-notes/api/documents/headings', '/:workspace/:brain/api/documents'],
  ['/acme-team/launch-notes/api/Secret%20plans', '/:workspace/:brain/api'],
  ['/acme-team/launch-notes/Secret%20plans/chart.png', '/:workspace/:brain/:path'],
  ['/brains/8f2c1b7e-0d4a-4c51-9a3e-2b6f0e1d9c47/', '/brains/:id'],
  ['/brains/8f2c1b7e-0d4a-4c51-9a3e-2b6f0e1d9c47/api/pages', '/brains/:id/api/pages'],
  ['/invitations/inv_93kd02', '/invitations/:id'],
  ['/file-invitations/fi_93kd02', '/file-invitations/:id'],
  ['/auth/callback', '/auth/:action'],
  ['/api/config', '/api/config'],
  ['/api/Secret%20plans', '/api'],
  ['/login', '/login'],
  ['/setup', '/setup'],
  ['/welcome', '/welcome'],
  ['/~/account', '/~/account'],
  ['/~/account/profile', '/~/account/profile'],
  ['/~/account/acme-team', '/~/account'],
  ['/~/workspaces/ws_123', '/~/workspaces/:id'],
  ['/~/workspaces/ws_123/settings/billing', '/~/workspaces/:id/settings'],
  ['/~/somewhere/else', '/~'],
  ['/v1/brains/8f2c1b7e/documents', '/v1/brains/:id/documents'],
  ['/v1/brains/8f2c1b7e/documents/d41c/headings', '/v1/brains/:id/documents'],
  ['/v1/brains/8f2c1b7e/documents/d41c/access', '/v1/brains/:id/documents'],
  ['/v1/workspaces/acme-team/invitations', '/v1/workspaces/:id/invitations'],
  ['/v1/workspaces/acme-team/billing/checkout', '/v1/workspaces/:id/billing'],
  ['/v1/me', '/v1/me'],
  ['/v1/me/notifications', '/v1/me/notifications'],
  ['/v1/me/sessions/abc', '/v1/me/sessions'],
  ['/v1/plans/plan_01m7p56r9wf3jtg6dpvx1etd74', '/v1/plans/:id'],
  ['/v1/trial-offers/offer_launch', '/v1/trial-offers/:id'],
  ['/v1/plans/plan_01m7p56r9wf3jtg6dpvx1etd74/secret-name', '/v1/plans/:id'],
  ['/v1/trial-offers/offer_launch/secret-name', '/v1/trial-offers/:id'],
  ['/v1/Secret%20plans', '/v1'],
  ['/assets/index-B2hGqTP-.js', '/assets/index-B2hGqTP-.js'],
  ['/favicon.svg', '/favicon.svg'],
  ['/offline-sw.js', '/offline-sw.js'],
])('names %j as the route %j', (pathname, route) => {
  expect(cloudPageRoute(pathname)).toBe(route);
});

test('every /v1 route in the public API is labelled by a leading part of its template, at least its root word, with :id for each placeholder it keeps, even when an id looks like a word', () => {
  const templates = Object.keys(publicApiOpenApiDocument.paths).filter((path) =>
    path.startsWith('/v1/'),
  );
  expect(templates).not.toEqual([]);
  const mislabelled = templates.flatMap((template) => {
    const placeholders = template.split('/').map((part) => (part.startsWith('{') ? ':id' : part));
    const route = cloudPageRoute(template.replace(/\{[^}]+\}/g, 'acme-team')).split('/');
    const named = route.every((part, index) => part === placeholders[index]);
    return named && route.length > 2 ? [] : [`${template} -> ${route.join('/')}`];
  });
  expect(mislabelled).toEqual([]);
});

test('every entry of the web app public folder keeps its path, apart from dot-named host files such as .DS_Store', () => {
  const served = readdirSync(new URL('../../public/', import.meta.url), {
    withFileTypes: true,
  }).filter((entry) => !entry.name.startsWith('.'));
  expect(served).not.toEqual([]);
  const relabelled = served.flatMap((entry) => {
    const path = entry.isDirectory() ? `/${entry.name}/chunk-B2hGqTP-.js` : `/${entry.name}`;
    const route = cloudPageRoute(path);
    return route === path ? [] : [`${path} -> ${route}`];
  });
  expect(relabelled).toEqual([]);
});

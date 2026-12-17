import { expect, test } from 'vitest';
import { appleAppLinks } from './apple-app-links.ts';
import { parseCloudPageLink } from './cloud-desktop-link.ts';

function applePattern(pattern: string): RegExp {
  const source = [...pattern]
    .map((char) =>
      char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.\\+^${}()|[\]]/g, '\\$&'),
    )
    .join('');
  return new RegExp(`^${source}$`);
}

function opensInApp(path: string): boolean {
  const [details] = appleAppLinks().applinks.details;
  const matched = details?.components.find((component) => applePattern(component['/']).test(path));
  return matched !== undefined && matched.exclude !== true;
}

test.each([
  '/acme/team-wiki',
  '/acme/team-wiki/',
  '/acme/team-wiki/~',
  '/acme/team-wiki/~/release-1.2',
  '/acme/team-wiki/~/roadmap',
  '/acme/team-wiki/~/plans/roadmap',
  '/acme/team-wiki/~/settings/general',
])('macOS hands %s to the app, which reads it as a page', (path) => {
  expect(opensInApp(path)).toBe(true);
  expect(parseCloudPageLink(`https://app.openknowledge.com${path}`)).not.toBeNull();
});

test.each([
  '/',
  '/inkeep',
  '/inkeep/',
  '/inkeep/~',
  '/inkeep/~/settings/billing',
  '/~/account/profile',
  '/~/workspaces/ws_1/settings/members',
  '/auth/authorize',
  '/auth/callback/google',
  '/login',
  '/consent',
  '/setup',
  '/welcome',
  '/mcp',
  '/v1/mcp',
  '/v1/docs',
  '/invitations/inv_1',
  '/file-invitations/inv_1',
  '/brains/11111111-2222-3333-4444-555555555555',
  '/brains/11111111-2222-3333-4444-555555555555/mcp',
  '/projects/11111111-2222-3333-4444-555555555555',
  '/.well-known/oauth-protected-resource/acme/team-wiki/mcp',
  '/assets/index.js',
  '/this-device/0195ca00/~/notes',
  '/acme/team-wiki/mcp',
  '/cp-fonts/inter.woff2',
  '/cp-email/github.png',
  '/acme/team-wiki/collab',
  '/acme/team-wiki/api/documents',
  '/acme/team-wiki/auth/callback',
  '/me/team-wiki/~/notes',
])('macOS leaves %s in the browser', (path) => {
  expect(opensInApp(path)).toBe(false);
});

test('the association names every packaged build of the app', () => {
  expect(appleAppLinks().applinks.details.map(({ appIDs }) => appIDs)).toEqual([
    [
      '6NZGSG335T.com.inkeep.open-knowledge',
      '6NZGSG335T.com.inkeep.open-knowledge.beta',
      '6NZGSG335T.com.inkeep.open-knowledge.cloud',
    ],
  ]);
});

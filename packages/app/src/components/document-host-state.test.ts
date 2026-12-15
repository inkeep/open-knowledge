import { describe, expect, test } from 'vitest';
import { type DocumentHost, deriveDocumentHost } from './document-host-state';

const TOKEN = 't'.repeat(43);

describe('which app a document hosts', () => {
  test.each(['/', '/welcome', '/setup', '/invitations/inv-1'])(
    'a page served without the launcher shell at %s hosts the app',
    (pathname) => {
      expect(deriveDocumentHost({ launcherShell: false, pathname, search: '' })).toEqual({
        kind: 'app',
      });
    },
  );

  test.each<[string, string, DocumentHost]>([
    ['/setup', '', { kind: 'launcher', page: { kind: 'setup' } }],
    [
      '/file-invitations/finv_1',
      `?token=${TOKEN}`,
      {
        kind: 'launcher',
        page: { kind: 'file-invitation', link: { invitationId: 'finv_1', token: TOKEN } },
      },
    ],
    [
      '/file-invitations/finv_1',
      '',
      {
        kind: 'launcher',
        page: { kind: 'file-invitation', link: { invitationId: 'finv_1', token: '' } },
      },
    ],
    [
      '/invitations/abc%20def',
      '',
      { kind: 'launcher', page: { kind: 'invitation', invitationId: 'abc def' } },
    ],
    [
      '/invitations/inv_1%E0',
      '',
      { kind: 'launcher', page: { kind: 'invitation', invitationId: 'inv_1%E0' } },
    ],
    ['/invitations/', '', { kind: 'launcher', page: { kind: 'welcome' } }],
    ['/invitations/a/b', '', { kind: 'launcher', page: { kind: 'welcome' } }],
    ['/welcome', '?mode=login', { kind: 'launcher', page: { kind: 'welcome' } }],
    ['/', '', { kind: 'launcher', page: { kind: 'welcome' } }],
  ])('the launcher shell at %s%s hosts %j', (pathname, search, host) => {
    expect(deriveDocumentHost({ launcherShell: true, pathname, search })).toEqual(host);
  });
});

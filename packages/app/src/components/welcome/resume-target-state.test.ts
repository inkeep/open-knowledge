import { describe, expect, test } from 'vitest';
import { parseResumeTarget, type ResumeTarget, resumeHref } from './resume-target-state';

const ORIGIN = 'https://cloud.example.test';

function resumeOf(search: string, hash = ''): { target: ResumeTarget; href: string } {
  const target = parseResumeTarget({ origin: ORIGIN, search, hash });
  return { target, href: resumeHref(target, ORIGIN) };
}

describe('where a sign-in resumes', () => {
  test.each<[string, string, ResumeTarget, string]>([
    ['nothing named', '', { kind: 'home' }, '/'],
    [
      'a desktop or MCP authorize request, minus the chooser parameters',
      '?client_id=ok-desktop&state=s&code_challenge=c&email=a%40b.test&method=email&mode=login&error=access_denied&error_description=d&provider=google',
      { kind: 'authorize', query: 'client_id=ok-desktop&state=s&code_challenge=c' },
      '/auth/oauth2/authorize?client_id=ok-desktop&state=s&code_challenge=c',
    ],
    [
      'an authorize request whose login prompt the sign-in satisfied',
      '?client_id=app&prompt=login&state=s',
      { kind: 'authorize', query: 'client_id=app&state=s' },
      '/auth/oauth2/authorize?client_id=app&state=s',
    ],
    [
      'an authorize request whose create prompt the sign-in satisfied',
      '?client_id=app&prompt=create&state=s',
      { kind: 'authorize', query: 'client_id=app&state=s' },
      '/auth/oauth2/authorize?client_id=app&state=s',
    ],
    [
      'an authorize request whose max_age the sign-in satisfied',
      '?client_id=app&max_age=0&state=s',
      { kind: 'authorize', query: 'client_id=app&state=s' },
      '/auth/oauth2/authorize?client_id=app&state=s',
    ],
    [
      'an authorize request that still asks for consent',
      '?client_id=app&prompt=login+consent&state=s',
      { kind: 'authorize', query: 'client_id=app&prompt=consent&state=s' },
      '/auth/oauth2/authorize?client_id=app&prompt=consent&state=s',
    ],
    [
      'an authorize request carried in next',
      `?next=${encodeURIComponent('/auth/oauth2/authorize?client_id=app&prompt=login&max_age=0&state=s')}`,
      { kind: 'authorize', query: 'client_id=app&state=s' },
      '/auth/oauth2/authorize?client_id=app&state=s',
    ],
    [
      'an authorize request carried in next with nothing left to carry',
      `?next=${encodeURIComponent('/auth/oauth2/authorize?prompt=login')}`,
      { kind: 'authorize', query: '' },
      '/auth/oauth2/authorize?',
    ],
    [
      'an authorize request that also names an invitation and a page',
      `?client_id=app&state=s&invitation=inv-1&next=${encodeURIComponent('/acme/wiki/')}`,
      {
        kind: 'authorize',
        query: `client_id=app&state=s&invitation=inv-1&next=${encodeURIComponent('/acme/wiki/')}`,
      },
      `/auth/oauth2/authorize?client_id=app&state=s&invitation=inv-1&next=${encodeURIComponent('/acme/wiki/')}`,
    ],
    [
      'an invitation',
      '?invitation=inv%201',
      { kind: 'invitation', invitationId: 'inv 1' },
      '/invitations/inv%201',
    ],
    [
      'an invitation and a page',
      `?invitation=inv-1&next=${encodeURIComponent('/acme/wiki/')}`,
      { kind: 'invitation', invitationId: 'inv-1' },
      '/invitations/inv-1',
    ],
    [
      'a page with its own link',
      `?next=${encodeURIComponent('/acme/wiki/?doc=a#notes/plan')}`,
      { kind: 'page', path: '/acme/wiki/?doc=a#notes/plan' },
      '/acme/wiki/?doc=a#notes/plan',
    ],
    ['another site', `?next=${encodeURIComponent('//evil.example/')}`, { kind: 'home' }, '/'],
    [
      'another site by address',
      `?next=${encodeURIComponent('https://evil.example/')}`,
      { kind: 'home' },
      '/',
    ],
  ])('resumes %s', (_case, search, target, path) => {
    expect(resumeOf(search)).toEqual({ target, href: `${ORIGIN}${path}` });
  });

  test.each([
    [`?next=${encodeURIComponent('/acme/wiki')}`, '#/?thread=t-1', '/acme/wiki#/?thread=t-1'],
    [
      `?next=${encodeURIComponent('/acme/wiki?view=edit')}`,
      '#/?thread=t-1',
      '/acme/wiki?view=edit#/?thread=t-1',
    ],
    [
      `?next=${encodeURIComponent('/acme/wiki#notes/plan')}`,
      '#/?thread=t-1',
      '/acme/wiki#notes/plan',
    ],
    [`?next=${encodeURIComponent('//evil.example/')}`, '#/?thread=t-1', '/'],
    ['?invitation=inv-1', '#/?thread=t-1', '/invitations/inv-1'],
  ])('resumes %j with the link %s at %s', (search, hash, path) => {
    expect(resumeOf(search, hash).href).toBe(`${ORIGIN}${path}`);
  });

  test.each([
    '//evil.example/',
    'https://evil.example/',
    '/\t/evil.example/',
    '/\n/evil.example/',
    '/\\evil.example/',
    '\\\\evil.example/',
    'javascript:alert(1)',
    '/%2F/evil.example/',
  ])('keeps a sign-in that names %j on this site', (next) => {
    const { href } = resumeOf(`?next=${encodeURIComponent(next)}`, '#/x');
    expect(new URL(href).origin).toBe(ORIGIN);
  });
});

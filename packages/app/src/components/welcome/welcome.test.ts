import { afterEach, describe, expect, test, vi } from 'vitest';
import { readWelcomeQuery, sendEmailCode, startSocialSignIn, verifyEmailCode } from './welcome';

const ORIGIN = 'https://cloud.example.test';
const WELCOME_LOCATION = { origin: ORIGIN, pathname: '/welcome', search: '', hash: '' };

const UPLOAD_REQUEST_LOGIN = `/acme/wiki/login?return_to=${encodeURIComponent(
  'https://cloud.example.test/acme/wiki/#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7&folder=img&name=photo.png',
)}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function callbackAfterSignIn(search: string, hash = ''): Promise<unknown> {
  const bodies: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_path: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ url: 'https://idp.example.test/authorize', redirect: true });
    }),
  );
  await startSocialSignIn('google', { origin: ORIGIN, pathname: '/welcome', search, hash }, null);
  expect(bodies).toHaveLength(1);
  return (bodies[0] as { callbackURL: unknown }).callbackURL;
}

describe('a code send past the per-address limit', () => {
  test.each([
    ['mid-minute', Date.UTC(2026, 10, 11, 23, 40, 30), 61, Date.UTC(2026, 10, 11, 23, 42)],
    ['on a whole minute', Date.UTC(2026, 10, 11, 23, 40), 60, Date.UTC(2026, 10, 11, 23, 41)],
  ])(
    'names the first whole minute at or after the limit lifts, %s',
    async (_case, now, seconds, retryAt) => {
      vi.spyOn(Date, 'now').mockReturnValue(now);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json(
            { code: 'EMAIL_CODE_SEND_LIMIT_REACHED' },
            { status: 429, headers: { 'X-Retry-After': String(seconds) } },
          ),
        ),
      );

      expect(await sendEmailCode('ada@example.test')).toEqual({
        status: 'too-many-codes',
        retryAt,
      });
    },
  );
});

describe.each([
  {
    path: '/auth/email-otp/send-verification-otp',
    signIn: (token: string | null) => sendEmailCode('ada@example.test', token),
  },
  {
    path: '/auth/sign-in/email-otp',
    signIn: (token: string | null) =>
      verifyEmailCode('ada@example.test', '123456', WELCOME_LOCATION, token),
  },
  {
    path: '/auth/sign-in/social',
    signIn: (token: string | null) => startSocialSignIn('google', WELCOME_LOCATION, null, token),
  },
])('reports browser verification refusals from $path', ({ path, signIn }) => {
  test.each([
    ['TURNSTILE_VERIFICATION_FAILED', 403, 'challenge-rejected', 'test-challenge-token'],
    ['TURNSTILE_REQUIRED', 403, 'challenge-reload', null],
    ['TURNSTILE_UNAVAILABLE', 503, 'challenge-unavailable', 'test-challenge-token'],
  ] as const)('reports %s (%i) as %s', async (code, status, outcome, token) => {
    const fetchCall = vi.fn(async () => Response.json({ code }, { status }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', fetchCall);

    await expect(signIn(token)).resolves.toEqual({ status: outcome });
    expect(fetchCall).toHaveBeenCalledExactlyOnceWith(
      path,
      expect.objectContaining({
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/json',
          ...(token === null ? {} : { 'x-captcha-response': token }),
        }),
      }),
    );
    if (path === '/auth/sign-in/social')
      expect(warn).toHaveBeenCalledExactlyOnceWith('[welcome] sign-in start refused', {
        provider: 'google',
        status,
        code,
      });
  });
});

test('does not log unexpected data in a social start refusal code', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ code: 'unexpected response data' }, { status: 400 })),
  );
  await expect(startSocialSignIn('google', WELCOME_LOCATION, null)).resolves.toEqual({
    status: 'failed',
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith('[welcome] sign-in start refused', {
    provider: 'google',
    status: 400,
    code: null,
  });
});

describe('the address a sign-in returns to', () => {
  test.each([
    ['', '/'],
    [`?next=${encodeURIComponent('/acme/wiki/?doc=a#notes/plan')}`, '/acme/wiki/?doc=a#notes/plan'],
    [`?next=${encodeURIComponent(UPLOAD_REQUEST_LOGIN)}`, UPLOAD_REQUEST_LOGIN],
    [`?next=${encodeURIComponent('//evil.example/')}`, '/'],
    [`?next=${encodeURIComponent('https://evil.example/')}`, '/'],
    [
      `?next=${encodeURIComponent('/auth/oauth2/authorize?client_id=ok-desktop&code_challenge=c')}`,
      '/auth/oauth2/authorize?client_id=ok-desktop&code_challenge=c',
    ],
    [
      '?client_id=ok-desktop&state=s&code_challenge=c&email=a%40b.test&mode=login&error=access_denied&provider=google',
      '/auth/oauth2/authorize?client_id=ok-desktop&state=s&code_challenge=c',
    ],
    ['?client_id=app&prompt=login&state=s', '/auth/oauth2/authorize?client_id=app&state=s'],
    ['?client_id=app&prompt=create&state=s', '/auth/oauth2/authorize?client_id=app&state=s'],
    ['?client_id=app&max_age=0&state=s', '/auth/oauth2/authorize?client_id=app&state=s'],
    [
      '?client_id=app&prompt=login+consent&state=s',
      '/auth/oauth2/authorize?client_id=app&prompt=consent&state=s',
    ],
    [
      `?next=${encodeURIComponent('/auth/oauth2/authorize?client_id=app&prompt=login&max_age=0&state=s')}`,
      '/auth/oauth2/authorize?client_id=app&state=s',
    ],
  ])('returns a sign-in from %j to %s', async (search, destination) => {
    expect(await callbackAfterSignIn(search)).toBe(`${ORIGIN}${destination}`);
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
  ])('returns a sign-in from %j with link %s to %s', async (search, hash, destination) => {
    expect(await callbackAfterSignIn(search, hash)).toBe(`${ORIGIN}${destination}`);
  });
});

test('reports an unrecognized sign-in error code', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(readWelcomeQuery('?error=something_new&provider=github').error).toBe('failed');
  expect(warn).toHaveBeenCalledWith('[welcome] unrecognized sign-in error', {
    error: 'something_new',
    description: null,
    provider: 'github',
  });
});

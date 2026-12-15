import { DOC_ROUTE_NAME_MAX_LENGTH } from '@inkeep/openknowledge-core/doc-route';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SyncTimeoutError } from '@/editor/sync-promise';
import { scrubBreadcrumb, scrubEvent, userAgentFamily } from './sentry-scrub';

const ORIGIN = 'https://app.example.test';
const CHROME_ON_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.80 Safari/537.36';

beforeEach(() => {
  vi.stubGlobal('location', { origin: ORIGIN, href: `${ORIGIN}/workspace/brain/` });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const textOf = (breadcrumbs: { message?: string }[] | undefined) =>
  breadcrumbs?.map((breadcrumb) => breadcrumb.message);

test("an app sync error's message is dropped, and the page name it carries is removed from later breadcrumb text", () => {
  const error = new SyncTimeoutError('Quarterly scrubcanary/Board notes', 5_000, 'none');
  const scrubbed = scrubEvent(
    {
      exception: { values: [{ type: 'SyncTimeoutError', value: error.message }] },
      breadcrumbs: [{ category: 'app', message: error.message }],
    },
    { originalException: error },
  );
  expect(scrubbed.exception?.values?.[0]).toMatchObject({
    type: 'SyncTimeoutError',
    value: '[redacted] (SyncTimeoutError)',
  });
  expect(textOf(scrubbed.breadcrumbs)).toEqual(['Sync timed out for "[page]" after 5000ms']);
});

test.each([
  ["Cannot read properties of undefined (reading 'docName')", 'TypeError'],
  ["Cannot set properties of null (setting 'scrollTop')", 'TypeError'],
  ['editor.view.focus is not a function', 'TypeError'],
  ['structuredClone is not defined', 'ReferenceError'],
  ["undefined is not an object (evaluating 'provider.document')", 'TypeError'],
  ['can\'t access property "length", items is undefined', 'TypeError'],
  ['Failed to fetch', 'TypeError'],
  ['Load failed', 'TypeError'],
  ['NetworkError when attempting to fetch resource.', 'TypeError'],
])('an engine message whose only variable part is an identifier is kept: %s', (value, type) => {
  const scrubbed = scrubEvent({ exception: { values: [{ type, value }] } });
  expect(scrubbed.exception?.values?.[0]?.value).toBe(value);
});

test.each([
  ['Unexpected token \'L\', "Launch Falcon on March 3" is not valid JSON', 'SyntaxError'],
  ["Cannot read properties of undefined (reading 'Launch Falcon')", 'TypeError'],
  ['(intermediate value).open is not a function', 'TypeError'],
  ['Failed to fetch secret-plans/q3-roadmap.md', 'TypeError'],
  ['could not save Launch Falcon', 'Error'],
  ['could not save Launch Falcon', 'not an identifier!'],
])('any other message becomes [redacted] with the error name: %s', (value, type) => {
  const scrubbed = scrubEvent({ exception: { values: [{ type, value }] } });
  expect(scrubbed.exception?.values?.[0]?.value).toBe(
    `[redacted] (${type === 'not an identifier!' ? 'Error' : type})`,
  );
});

test('a captured message keeps only an engine message, and extra data and log entries are dropped', () => {
  const free = scrubEvent({
    message: 'Saved Launch Falcon',
    logentry: { message: 'Saved %s', params: ['Launch Falcon'] },
    extra: { __serialized__: { title: 'Launch Falcon' } },
  });
  expect(free).toEqual({ message: '[redacted]', logentry: { message: '[redacted]' } });
  expect(scrubEvent({ message: 'Failed to fetch' }).message).toBe('Failed to fetch');
});

test('stack frames parsed out of an error message are dropped, and a value with no matching error keeps no frames', () => {
  const error = new Error('Could not save\n    at Secret plans/q3-roadmap.md:1:1');
  const frames = [
    { filename: 'Secret plans/q3-roadmap.md', lineno: 1, colno: 1 },
    { filename: `${ORIGIN}/assets/index-abc.js`, lineno: 10, colno: 20 },
  ];
  const scrubbed = scrubEvent(
    {
      exception: {
        values: [
          { type: 'Error', value: 'x', stacktrace: { frames } },
          { type: 'Error', value: 'y', stacktrace: { frames } },
        ],
      },
    },
    { originalException: error },
  );
  expect(scrubbed.exception?.values?.map((value) => value.stacktrace?.frames)).toEqual([
    [],
    [frames[1]],
  ]);
});

test('the user agent is reduced to its browser and system family', () => {
  const scrubbed = scrubEvent({ request: { headers: { 'User-Agent': CHROME_ON_MAC } } });
  expect(scrubbed.request?.headers).toEqual({ 'User-Agent': 'Chrome/macOS' });
  expect(
    userAgentFamily('Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/158.0 Safari/537.36'),
  ).toBe('Chrome/Linux');
});

test('short page and folder names, and names in scripts written without spaces, are redacted in breadcrumb text only', () => {
  vi.stubGlobal('location', {
    href: 'https://app.example.test/team/notes/#/Q3/%E8%AE%A1%E5%88%92',
  });
  const scrubbed = scrubEvent({
    environment: 'Q3',
    tags: { service: 'Q3' },
    breadcrumbs: [{ message: 'could not open "计划" in Q3: 打开计划失败, Q3x unchanged' }],
  });
  expect(textOf(scrubbed.breadcrumbs)).toEqual([
    'could not open "[page]" in [page]: 打开[page]失败, Q3x unchanged',
  ]);
  expect(scrubbed.environment).toBe('Q3');
  expect(scrubbed.tags).toEqual({ service: 'Q3' });
});

test('a skill opened at its Studio address has its path redacted in breadcrumb text', () => {
  vi.stubGlobal('location', {
    href: `${ORIGIN}/team/notes/#/__skills__/.claude/skills/run%20tests/SKILL`,
  });
  const scrubbed = scrubEvent({ breadcrumbs: [{ message: 'could not save run tests' }] });
  expect(textOf(scrubbed.breadcrumbs)).toEqual(['could not save [page]']);
});

test('a template opened at its managed address has its name redacted in breadcrumb text', () => {
  vi.stubGlobal('location', {
    href: `${ORIGIN}/team/notes/#/__template__/Weekly%20review`,
  });
  const scrubbed = scrubEvent({ breadcrumbs: [{ message: 'could not save Weekly review' }] });
  expect(textOf(scrubbed.breadcrumbs)).toEqual(['could not save [page]']);
});

test('a page name in Lao, also written without spaces, is redacted inside a sentence', () => {
  vi.stubGlobal('location', {
    href: `https://app.example.test/team/notes/#/${encodeURIComponent('ລາຍງານ')}`,
  });
  const scrubbed = scrubEvent({ breadcrumbs: [{ message: 'ເປີດລາຍງານບໍ່ໄດ້' }] });
  expect(textOf(scrubbed.breadcrumbs)).toEqual(['ເປີດ[page]ບໍ່ໄດ້']);
});

test('a URL inside breadcrumb text loses its query and fragment, and on the app origin its path becomes its route', () => {
  const scrubbed = scrubEvent({
    breadcrumbs: [
      {
        message: `GET ${ORIGIN}/acme-team/launch-notes/api/asset?path=Secret%20plans.png failed with 500, then https://cdn.example.test/fonts/inter.woff2?v=2#top failed`,
        data: { from: '/acme-team/launch-notes/api/asset?path=Secret%20plans.png' },
      },
    ],
  });
  expect(scrubbed.breadcrumbs?.[0]).toEqual({
    message: `GET ${ORIGIN}/:workspace/:brain/api/asset failed with 500, then https://cdn.example.test/fonts/inter.woff2 failed`,
    data: { from: '/:workspace/:brain/api/asset' },
  });
});

test('route labels keep their words when the session opened pages with the same names', () => {
  vi.stubGlobal('location', {
    origin: ORIGIN,
    href: `${ORIGIN}/acme-team/launch-notes/#/documents/api`,
  });
  const scrubbed = scrubEvent({
    breadcrumbs: [
      { message: `saving documents failed at ${ORIGIN}/acme-team/launch-notes/api/documents` },
      { category: 'fetch', data: { url: `${ORIGIN}/v1/brains/8f2c1b7e/documents` } },
      { category: 'fetch', data: { url: '/v1/brains/8f2c1b7e/documents?limit=20' } },
      { category: 'fetch', data: { url: 'https://cdn.example.test/documents/chart.png' } },
    ],
  });
  expect(scrubbed.breadcrumbs?.[0]?.message).toBe(
    `saving [page] failed at ${ORIGIN}/:workspace/:brain/api/documents`,
  );
  expect(scrubbed.breadcrumbs?.slice(1).map((breadcrumb) => breadcrumb.data?.url)).toEqual([
    `${ORIGIN}/v1/brains/:id/documents`,
    '/v1/brains/:id/documents',
    'https://cdn.example.test/[page]/chart.png',
  ]);
});

test('an open page whose name has an apostrophe leaves none of its name in the page URL, a fetch URL or breadcrumb text', () => {
  const pageUrl = `${ORIGIN}/acme-team/launch-notes/#/${encodeURIComponent("Bob's plans")}`;
  vi.stubGlobal('location', { origin: ORIGIN, href: pageUrl });
  const scrubbed = scrubEvent({
    request: { url: pageUrl },
    breadcrumbs: [
      { message: `Failed to fetch '${pageUrl}': offline` },
      {
        category: 'fetch',
        data: { url: `${ORIGIN}/acme-team/launch-notes/Bob's%20plans/chart.png` },
      },
      { category: 'fetch', data: { url: "https://cdn.example.test/files/Bob's%20plans.png" } },
    ],
  });
  expect(scrubbed.request?.url).toBe(`${ORIGIN}/:workspace/:brain`);
  expect(scrubbed.breadcrumbs?.[0]?.message).toBe(
    `Failed to fetch '${ORIGIN}/:workspace/:brain': offline`,
  );
  expect(scrubbed.breadcrumbs?.slice(1).map((breadcrumb) => breadcrumb.data?.url)).toEqual([
    `${ORIGIN}/:workspace/:brain/:path`,
    'https://cdn.example.test/files/[page].png',
  ]);
});

test('an open page name written with a space inside a URL in breadcrumb text leaves no part of itself, on the app origin or another', () => {
  vi.stubGlobal('location', {
    origin: ORIGIN,
    href: `${ORIGIN}/acme-team/launch-notes/#/Secret%20plans.md`,
  });
  const scrubbed = scrubEvent({
    breadcrumbs: [
      {
        message: `opening ${ORIGIN}/acme-team/launch-notes/#/Secret plans.md failed: https://cdn.example.test/files/Secret plans.png did not load`,
      },
    ],
  });
  expect(textOf(scrubbed.breadcrumbs)).toEqual([
    `opening ${ORIGIN}/:workspace/:brain failed: https://cdn.example.test/files/[page].png did not load`,
  ]);
});

test('punctuation after a URL in breadcrumb text stays in the sentence and out of the route, an apostrophe inside one does not end it, and a URL that is a whole value loses all of its query', () => {
  const scrubbed = scrubEvent({
    breadcrumbs: [
      { message: `sent to ${ORIGIN}/login, then (${ORIGIN}/v1/me/settings): ${ORIGIN}/acme-team.` },
      { message: "GET https://cdn.example.test/users/O'Brien?token=abc123 failed" },
      {
        category: 'fetch',
        data: { url: `${ORIGIN}/acme-team/launch-notes/api/asset?path=Draft%20(old)` },
      },
    ],
  });
  expect(scrubbed.breadcrumbs?.[0]?.message).toBe(
    `sent to ${ORIGIN}/login, then (${ORIGIN}/v1/me/settings): ${ORIGIN}/:workspace.`,
  );
  expect(scrubbed.breadcrumbs?.[1]?.message).toBe(
    "GET https://cdn.example.test/users/O'Brien failed",
  );
  expect(scrubbed.breadcrumbs?.[2]?.data?.url).toBe(`${ORIGIN}/:workspace/:brain/api/asset`);
});

test('a page name is redacted in later breadcrumb text after other pages open, including a longer name that starts with a shorter one', () => {
  for (const fragment of ['#/Plans/', '#/Plans%202026', '#/Roadmap']) {
    scrubBreadcrumb({
      category: 'navigation',
      data: { to: `${ORIGIN}/acme-team/launch-notes/${fragment}` },
    });
  }
  const scrubbed = scrubEvent({
    breadcrumbs: [
      {
        message: `opening ${ORIGIN}/acme-team/launch-notes/#/Plans 2026 failed: https://cdn.example.test/files/Plans 2026.png did not load`,
      },
    ],
  });
  expect(textOf(scrubbed.breadcrumbs)).toEqual([
    `opening ${ORIGIN}/:workspace/:brain failed: https://cdn.example.test/files/[page].png did not load`,
  ]);
});

test.each(['<', '>', '"', ','])(
  'URLs joined by %s without whitespace are each reduced by their own origin in breadcrumb text and a fetch URL',
  (separator) => {
    vi.stubGlobal('location', {
      origin: ORIGIN,
      href: `${ORIGIN}/acme-team/launch-notes/#/Secret%20plans`,
    });
    const otherUrl = 'https://cdn.example.test/files/a.png';
    const joined = `${otherUrl}${separator}${ORIGIN}/acme-team/launch-notes/Secret%20plans.png`;
    const scrubbed = scrubEvent({
      breadcrumbs: [
        { message: joined },
        { message: `failed: ${joined} did not load` },
        { category: 'fetch', data: { url: joined } },
      ],
    });
    const reduced = `${otherUrl}${separator}${ORIGIN}/:workspace/:brain/:path`;
    expect(textOf(scrubbed.breadcrumbs?.slice(0, 2))).toEqual([
      reduced,
      `failed: ${reduced} did not load`,
    ]);
    expect(scrubbed.breadcrumbs?.[2]?.data?.url).toBe(reduced);
  },
);

test('a page named with as many Chinese characters as a route admits leaves later page loads and breadcrumbs scrubbed', () => {
  const name = '计划'.repeat(DOC_ROUTE_NAME_MAX_LENGTH / 2);
  vi.stubGlobal('location', {
    origin: ORIGIN,
    href: `${ORIGIN}/acme-team/launch-notes/#/${encodeURIComponent(name)}`,
  });
  const pageLoad = scrubEvent({
    type: 'transaction',
    transaction: '/:workspace/:brain',
    request: { url: location.href },
  });
  const error = scrubEvent({ breadcrumbs: [{ message: `could not open "${name}" again` }] });
  expect(pageLoad.request?.url).toBe(`${ORIGIN}/:workspace/:brain`);
  expect(textOf(error.breadcrumbs)).toEqual(['could not open "[page]" again']);
});

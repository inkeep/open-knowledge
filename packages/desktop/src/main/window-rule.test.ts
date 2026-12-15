import { describe, expect, test } from 'vitest';
import { decideWindowRequest, type RegisteredWindow } from './window-rule.ts';

const ON_LOCAL_BRAIN: RegisteredWindow = { localServerOrigin: 'http://127.0.0.1:4317' };
const ON_NO_LOCAL_BRAIN: RegisteredWindow = { localServerOrigin: null };
const WINDOW_URL = 'ok-app://localhost/acme/handbook#/readme';

function navigate(
  appWindow: RegisteredWindow | undefined,
  url: string,
  startedBy: 'app page' | 'another frame' = 'app page',
) {
  return decideWindowRequest(appWindow, {
    event: 'navigation',
    url,
    startedByAppPage: startedBy === 'app page',
  });
}

function openWindow(appWindow: RegisteredWindow | undefined, url: string) {
  return decideWindowRequest(appWindow, { event: 'new-window', url, windowUrl: WINDOW_URL });
}

const decide = { navigation: navigate, 'new-window': openWindow } as const;

describe("a brain file of the current local server opens only by a navigation the app's own page starts", () => {
  test('a navigation the app page starts to a file of the local brain the window shows opens that file', () => {
    expect(navigate(ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/assets/diagram%20one.png')).toEqual({
      kind: 'open-file',
      relPath: 'assets/diagram one.png',
    });
  });

  test('a navigation the app page starts to a file whose name has nothing before its dot goes to the file opener, not to the system', () => {
    expect(navigate(ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/assets/.png')).toEqual({
      kind: 'open-file',
      relPath: 'assets/.png',
    });
  });

  test('a navigation the app page starts to a file whose name ends in whitespace opens that file', () => {
    expect(navigate(ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/assets/a.png%20')).toEqual({
      kind: 'open-file',
      relPath: 'assets/a.png ',
    });
  });

  test('a navigation another frame starts to a file of the local brain opens nothing', () => {
    expect(
      navigate(ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/assets/diagram%20one.png', 'another frame'),
    ).toEqual({ kind: 'refuse', reason: 'not-started-by-app-page' });
  });

  test('a new window for a file of the local brain opens nothing', () => {
    expect(openWindow(ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/assets/diagram%20one.png')).toEqual({
      kind: 'refuse',
      reason: 'project-file-in-new-window',
    });
  });

  test.each([
    ['an HTML page of that server', ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/notes/page.html'],
    ['a file of another local server', ON_LOCAL_BRAIN, 'http://127.0.0.1:5123/assets/a.png'],
    ['a server address with an invalid escape', ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/%ZZ.png'],
    [
      'a server address with a truncated UTF-8 escape',
      ON_LOCAL_BRAIN,
      'http://127.0.0.1:4317/%E0%A4.png',
    ],
    [
      'a server file in a window on no local brain',
      ON_NO_LOCAL_BRAIN,
      'http://127.0.0.1:4317/a.png',
    ],
  ])(
    '%s is not opened as a file and goes to the system as a web address',
    (_case, appWindow, url) => {
      expect(navigate(appWindow, url)).toEqual({ kind: 'hand-to-system' });
    },
  );
});

describe("a navigation into the local brain server's API is refused", () => {
  test('a navigation to an API route of the server the window shows is refused', () => {
    expect(navigate(ON_LOCAL_BRAIN, 'http://127.0.0.1:4317/api/documents?name=a')).toEqual({
      kind: 'refuse',
      reason: 'local-server-api',
    });
  });
});

describe('a new window for the same document with an in-app route becomes a move within the window', () => {
  test('the route is handed back to move to', () => {
    expect(openWindow(ON_LOCAL_BRAIN, 'ok-app://localhost/acme/handbook#/notes/intro')).toEqual({
      kind: 'move-within',
      fragment: '#/notes/intro',
    });
  });
});

const WEB_ADDRESSES = ['https://docs.example.com/guide', 'http://example.com/'];

const LISTED_OTHER_ADDRESSES = [
  'mailto:team@example.com',
  'openknowledge://open?brain=b1',
  'claude://code/new?folder=%2FUsers%2Fme',
  'codex://new?path=%2FUsers%2Fme',
  'cursor://anysphere.cursor-deeplink/prompt?workspace=%2FUsers%2Fme',
  'jetbrains://php-storm/navigate/reference?project=example-project&path=src%2FExample.php',
];

const UNLISTED_ADDRESSES = [
  'tel:+15550100',
  'file:///Users/me/notes/a.md',
  'data:text/html,<p>hi</p>',
  'about:blank',
  'ok-local-asset://0123456789abcdef0123456789abcdef/staging/a.png',
  'jetbrains://idea/plugin?id=com.example.plugin',
];

describe("a navigation the app's own page starts goes to main's list of what it hands the system", () => {
  test.each([...WEB_ADDRESSES, ...LISTED_OTHER_ADDRESSES])(
    'a navigation to %s is handed to the system',
    (url) => {
      expect(navigate(ON_NO_LOCAL_BRAIN, url)).toEqual({ kind: 'hand-to-system' });
    },
  );

  test.each(UNLISTED_ADDRESSES)('a navigation to %s is refused', (url) => {
    expect(navigate(ON_NO_LOCAL_BRAIN, url)).toEqual({
      kind: 'refuse',
      reason: 'not-handed-to-system',
    });
  });
});

describe('a navigation another frame starts hands the system web addresses only', () => {
  test.each(WEB_ADDRESSES)('a navigation to %s is handed to the system', (url) => {
    expect(navigate(ON_LOCAL_BRAIN, url, 'another frame')).toEqual({ kind: 'hand-to-system' });
  });

  test.each([...LISTED_OTHER_ADDRESSES, ...UNLISTED_ADDRESSES])(
    'a navigation to %s is refused',
    (url) => {
      expect(navigate(ON_LOCAL_BRAIN, url, 'another frame')).toEqual({
        kind: 'refuse',
        reason: 'not-started-by-app-page',
      });
    },
  );
});

describe('a new window hands the system web addresses only, in every window', () => {
  const windows = [
    ['on a local brain', ON_LOCAL_BRAIN],
    ['on no local brain', ON_NO_LOCAL_BRAIN],
  ] as const;

  test.each(
    windows.flatMap(([label, appWindow]) =>
      WEB_ADDRESSES.map((url) => [label, appWindow, url] as const),
    ),
  )('in a window %s, a new window for %s is handed to the system', (_label, appWindow, url) => {
    expect(openWindow(appWindow, url)).toEqual({ kind: 'hand-to-system' });
  });

  test.each(
    windows.flatMap(([label, appWindow]) =>
      [...LISTED_OTHER_ADDRESSES, ...UNLISTED_ADDRESSES].map(
        (url) => [label, appWindow, url] as const,
      ),
    ),
  )('in a window %s, a new window for %s is refused', (_label, appWindow, url) => {
    expect(openWindow(appWindow, url)).toEqual({ kind: 'refuse', reason: 'not-a-web-address' });
  });
});

describe('a navigation to an app address proceeds', () => {
  test.each([
    ['on a local brain', ON_LOCAL_BRAIN],
    ['on no local brain', ON_NO_LOCAL_BRAIN],
  ])('a window %s reloads at the app route it navigates to', (_case, appWindow) => {
    expect(navigate(appWindow, 'ok-app://localhost/acme/handbook/~/settings')).toEqual({
      kind: 'proceed',
    });
  });
});

describe('a new window for any other app address is refused', () => {
  test.each([
    ['another document', 'ok-app://localhost/acme/roadmap#/notes/intro'],
    [
      'the same document with a fragment that is not a route',
      'ok-app://localhost/acme/handbook#usage',
    ],
  ])('%s is refused', (_case, url) => {
    expect(openWindow(ON_LOCAL_BRAIN, url)).toEqual({
      kind: 'refuse',
      reason: 'app-address-in-new-window',
    });
  });
});

describe('a web contents the registry does not hold refuses everything', () => {
  test.each([
    ['navigation', 'ok-app://localhost/acme/handbook'],
    ['navigation', 'https://docs.example.com/guide'],
    ['new-window', 'ok-app://localhost/acme/handbook#/notes/intro'],
    ['new-window', 'https://docs.example.com/guide'],
  ] as const)('a %s to %s is refused', (event, url) => {
    expect(decide[event](undefined, url)).toEqual({
      kind: 'refuse',
      reason: 'unregistered-window',
    });
  });
});

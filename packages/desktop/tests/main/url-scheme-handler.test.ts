import { resolve } from 'node:path';
import { buildOpenInDesktopLink, DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Mock } from 'vitest';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  brainId,
  CLOUD_SERVER,
  cloudBrain,
} from '../../src/main/landing/references.test-helper.ts';
import {
  type AppLink,
  parseOpenKnowledgeFileUrl,
  registerProtocolHandler,
} from '../../src/main/url-scheme.ts';

// biome-ignore lint/suspicious/noExplicitAny: bun's `mock()` default was any-callable; the fakes below are assigned to precisely-typed SUT deps, which is where the checking happens.
type AnyMock = Mock<(...args: any[]) => any>;

type AppEvent = 'open-url' | 'open-file' | 'second-instance' | 'will-quit';
type OpenUrlListener = (event: { preventDefault: () => void }, url: string) => void;
type OpenFileListener = (event: { preventDefault: () => void }, path: string) => void;
type SecondInstanceListener = (event: unknown, argv: readonly string[]) => void;
type WillQuitListener = () => void;
type AppListener = OpenUrlListener | OpenFileListener | SecondInstanceListener | WillQuitListener;

interface FakeApp {
  on: AnyMock;
  whenReady: () => Promise<void>;
  isPackaged: boolean;
  setAsDefaultProtocolClient: AnyMock;
  removeAsDefaultProtocolClient: AnyMock;
  fireOpenUrl: (url: string) => void;
  fireOpenFile: (path: string) => { preventDefault: AnyMock };
  fireSecondInstance: (argv: readonly string[]) => void;
  fireWillQuit: () => void;
  resolveReady: () => void;
}

function makeFakeApp(opts?: { isPackaged?: boolean }): FakeApp {
  const listeners = new Map<AppEvent, AppListener>();
  let resolveReadyFn: (() => void) | null = null;
  const whenReady = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    resolveReadyFn = resolve;
    return promise;
  };
  const on = vi.fn((event: AppEvent, cb: AppListener) => {
    listeners.set(event, cb);
  });
  return {
    on,
    whenReady,
    isPackaged: opts?.isPackaged ?? true,
    setAsDefaultProtocolClient: vi.fn(() => true),
    removeAsDefaultProtocolClient: vi.fn(() => true),
    fireOpenUrl: (url) => {
      const cb = listeners.get('open-url') as OpenUrlListener | undefined;
      if (!cb) throw new Error('open-url listener not registered');
      const event = { preventDefault: vi.fn(() => {}) };
      cb(event, url);
    },
    fireOpenFile: (path) => {
      const cb = listeners.get('open-file') as OpenFileListener | undefined;
      if (!cb) throw new Error('open-file listener not registered');
      const event = { preventDefault: vi.fn(() => {}) };
      cb(event, path);
      return event;
    },
    fireSecondInstance: (argv) => {
      const cb = listeners.get('second-instance') as SecondInstanceListener | undefined;
      if (!cb) throw new Error('second-instance listener not registered');
      cb({}, argv);
    },
    fireWillQuit: () => {
      const cb = listeners.get('will-quit') as WillQuitListener | undefined;
      if (!cb) throw new Error('will-quit listener not registered');
      cb();
    },
    resolveReady: () => {
      if (!resolveReadyFn) throw new Error('whenReady not awaited yet');
      resolveReadyFn();
    },
  };
}

interface TestEnv {
  app: FakeApp;
  routeLink: AnyMock;
  routed: AppLink[];
  timers: Array<{ cb: () => void; ms: number }>;
  log: NonNullable<Parameters<typeof registerProtocolHandler>[0]['log']>;
  warnLog: Array<{ obj: Record<string, unknown>; msg: string }>;
  infoLog: Array<{ obj: Record<string, unknown>; msg: string }>;
  errorLog: Array<{ obj: Record<string, unknown>; msg: string }>;
}

function makeEnv(opts?: { isPackaged?: boolean }): TestEnv {
  const routed: AppLink[] = [];
  const timers: Array<{ cb: () => void; ms: number }> = [];
  const warnLog: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const infoLog: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const errorLog: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  return {
    app: makeFakeApp(opts),
    routeLink: vi.fn((link: AppLink) => {
      routed.push(link);
    }),
    routed,
    timers,
    log: {
      warn: (obj, msg) => warnLog.push({ obj, msg }),
      info: (obj, msg) => infoLog.push({ obj, msg }),
      error: (obj, msg) => errorLog.push({ obj, msg }),
    },
    warnLog,
    infoLog,
    errorLog,
  };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('registerProtocolHandler — setAsDefaultProtocolClient', () => {
  test.each(['stable', 'beta', 'cloud'] as const)(
    '%s queues a cold-start Cloud brain link until the start drains it, and routes a warm one at once',
    (product) => {
      const env = makeEnv();
      const control = registerProtocolHandler({
        app: env.app,
        routeLink: env.routeLink,
        protocolScheme: DESKTOP_PRODUCTS[product].protocolScheme,
        cloudProjects: DESKTOP_PRODUCTS[product].backgroundHost,
        getInitialArgv: () => [],
        setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      });
      const brainUrl = `${CLOUD_SERVER}/projects/${brainId(1)}`;
      env.app.fireOpenUrl(
        buildOpenInDesktopLink(
          brainUrl,
          {
            path: storedDocumentPath('projects/atlas/launch-tracker.md'),
            anchor: 'launch-gates',
          },
          product,
        ) ?? '',
      );
      expect(env.routed).toEqual([]);
      control.drainQueuedUrls();
      env.app.fireSecondInstance([
        DESKTOP_PRODUCTS[product].protocolScheme,
        buildOpenInDesktopLink(brainUrl, { path: storedDocumentPath('second.mdx') }, product) ?? '',
      ]);
      expect(env.routed).toEqual([
        {
          kind: 'cloud-brain',
          brain: cloudBrain(1),
          destination: {
            kind: 'doc',
            path: 'projects/atlas/launch-tracker.md',
            anchor: 'launch-gates',
          },
        },
        {
          kind: 'cloud-brain',
          brain: cloudBrain(1),
          destination: { kind: 'doc', path: 'second.mdx' },
        },
      ]);
    },
  );

  test('Stable rejects an open link for another build', () => {
    const env = makeEnv();
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      protocolScheme: 'openknowledge',
      cloudProjects: true,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.routeUrl(
      buildOpenInDesktopLink(
        'https://app.openknowledge.com/projects/11111111-2222-3333-4444-555555555555',
        { path: storedDocumentPath('first.md') },
        'cloud',
      ) ?? '',
    );
    control.drainQueuedUrls();
    expect(env.routed).toEqual([]);
  });
  test('isolated development never claims or removes the installed app scheme', () => {
    const env = makeEnv({ isPackaged: false });
    registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      registerWithOperatingSystem: false,
      registerDevProtocol: true,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    expect(env.app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(env.app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(env.app.on).not.toHaveBeenCalledWith('will-quit', expect.anything());
  });

  test('a dev build leaves the scheme unclaimed unless OK_DEV_PROTOCOL opts in', () => {
    const env = makeEnv({ isPackaged: false });
    registerProtocolHandler({
      log: env.log,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    expect(env.app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(env.app.on).not.toHaveBeenCalledWith('will-quit', expect.anything());
    const skip = env.infoLog.find((e) => e.msg.includes('OK_DEV_PROTOCOL=1'))?.msg ?? '';
    expect(skip).toContain('not registered');
    expect(skip).toContain('or nowhere');
    expect(skip).not.toContain('installed app');
  });

  test('calls setAsDefaultProtocolClient in dev mode when OK_DEV_PROTOCOL opts in', () => {
    const env = makeEnv({ isPackaged: false });
    registerProtocolHandler({
      registerDevProtocol: true,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    expect(env.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('openknowledge');
  });

  test('registers and routes file opens through the Beta scheme', async () => {
    const env = makeEnv({ isPackaged: true });
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      protocolScheme: 'openknowledge-beta',
    });

    expect(env.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('openknowledge-beta');
    env.app.fireOpenFile(resolve('/Users/me/notes/beta.md'));
    env.app.resolveReady();
    await flushPromises();
    control.drainQueuedUrls();
    expect(env.routed).toEqual([{ kind: 'file', path: resolve('/Users/me/notes/beta.md') }]);
  });

  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    test(`packaged ${platform} builds self-heal the scheme binding per boot`, () => {
      const env = makeEnv({ isPackaged: true });
      registerProtocolHandler({
        app: env.app,
        routeLink: env.routeLink,
        setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
        platform,
      });
      expect(env.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('openknowledge');
      expect(env.app.on).not.toHaveBeenCalledWith('will-quit', expect.anything());
    });
  }

  test('logs a warn when setAsDefaultProtocolClient returns false', () => {
    const env = makeEnv({ isPackaged: false });
    env.app.setAsDefaultProtocolClient = vi.fn(() => false);
    registerProtocolHandler({
      registerDevProtocol: true,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      log: env.log,
    });
    expect(env.warnLog).toHaveLength(1);
    expect(env.warnLog[0]?.msg).toContain('returned false');
  });

  test('escalates a failed packaged self-heal to error, not warn', () => {
    const env = makeEnv({ isPackaged: true });
    env.app.setAsDefaultProtocolClient = vi.fn(() => false);
    registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      log: env.log,
      platform: 'darwin',
    });
    expect(env.warnLog).toHaveLength(0);
    expect(env.errorLog).toHaveLength(1);
    expect(env.errorLog[0]?.msg).toContain('packaged setAsDefaultProtocolClient returned false');
  });

  test('escalates a throwing packaged self-heal to error, not warn', () => {
    const env = makeEnv({ isPackaged: true });
    env.app.setAsDefaultProtocolClient = vi.fn(() => {
      throw new Error('Launch Services unavailable');
    });
    registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      log: env.log,
      platform: 'darwin',
    });
    expect(env.warnLog).toHaveLength(0);
    expect(env.errorLog).toHaveLength(1);
    expect(env.errorLog[0]?.msg).toContain('packaged setAsDefaultProtocolClient failed');
  });
});

describe('registerProtocolHandler — will-quit Launch Services cleanup', () => {
  test('registers will-quit handler that calls removeAsDefaultProtocolClient in dev mode', () => {
    const env = makeEnv({ isPackaged: false });
    registerProtocolHandler({
      registerDevProtocol: true,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    env.app.fireWillQuit();
    expect(env.app.removeAsDefaultProtocolClient).toHaveBeenCalledWith('openknowledge');
  });

  test('does NOT register will-quit handler in packaged builds', () => {
    const env = makeEnv({ isPackaged: true });
    registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    expect(() => env.app.fireWillQuit()).toThrow(/will-quit listener not registered/);
    expect(env.app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  test('does NOT register will-quit handler when setAsDefaultProtocolClient returned false', () => {
    const env = makeEnv({ isPackaged: false });
    env.app.setAsDefaultProtocolClient = vi.fn(() => false);
    registerProtocolHandler({
      registerDevProtocol: true,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    expect(() => env.app.fireWillQuit()).toThrow(/will-quit listener not registered/);
    expect(env.app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  test('swallows removeAsDefaultProtocolClient throws with a warn log line', () => {
    const env = makeEnv({ isPackaged: false });
    env.app.removeAsDefaultProtocolClient = vi.fn(() => {
      throw new Error('launch services refused');
    });
    registerProtocolHandler({
      registerDevProtocol: true,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      log: env.log,
    });
    expect(() => env.app.fireWillQuit()).not.toThrow();
    expect(
      env.warnLog.some((e) => e.msg.includes('removeAsDefaultProtocolClient failed on will-quit')),
    ).toBe(true);
  });
});

function quitApp(app: FakeApp, outcome: 'completes' | 'cancelled'): void {
  const emit = (name: string) => {
    for (const [event, listener] of app.on.mock.calls) if (event === name) listener();
  };
  emit('before-quit');
  if (outcome === 'cancelled') return;
  emit('will-quit');
  emit('quit');
}

describe('registerProtocolHandler — the dev scheme across a quit a window cancels', () => {
  const registerDevBuild = (env: TestEnv) =>
    registerProtocolHandler({
      registerDevProtocol: true,
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });

  test('a quit cancelled after before-quit leaves the dev build registered for the scheme', () => {
    const env = makeEnv({ isPackaged: false });
    registerDevBuild(env);
    expect(env.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('openknowledge');

    quitApp(env.app, 'cancelled');

    expect(env.app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  test('a quit that completes gives the scheme back', () => {
    const env = makeEnv({ isPackaged: false });
    registerDevBuild(env);

    quitApp(env.app, 'completes');

    expect(env.app.removeAsDefaultProtocolClient).toHaveBeenCalledWith('openknowledge');
  });
});

describe('registerProtocolHandler — queue-then-flush', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = makeEnv();
  });

  test('queues URLs received before whenReady resolves', async () => {
    registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });

    env.app.fireOpenUrl('openknowledge://open?project=/tmp/p&path=a.md');
    env.app.resolveReady();
    await flushPromises();
    expect(env.routed).toEqual([]);
  });

  test('silent-drops malformed URLs with a single warn log line', async () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      log: env.log,
    });
    env.app.fireOpenUrl('openknowledge://open?path=a.md');
    env.app.resolveReady();
    await flushPromises();
    control.drainQueuedUrls();

    expect(env.routed).toEqual([]);
    expect(env.warnLog).toHaveLength(1);
    expect(env.warnLog[0]?.msg).toContain('dropped malformed URL');
  });
});

describe('registerProtocolHandler — single-file launch control', () => {
  let env: TestEnv;
  const FILE_URL = `openknowledge://open?file=${encodeURIComponent('/Users/me/notes/todo.md')}`;

  beforeEach(() => {
    env = makeEnv();
  });

  test('drainQueuedUrls() routes a queued file= URL that nothing routed before it', async () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      platform: 'linux',
    });
    env.app.fireOpenUrl(FILE_URL);
    env.app.resolveReady();
    await flushPromises();

    expect(env.routed).toEqual([]);
    expect(env.timers).toEqual([]);

    control.drainQueuedUrls();
    expect(env.routed).toEqual([{ kind: 'file', path: resolve('/Users/me/notes/todo.md') }]);
  });
});

describe('registerProtocolHandler — second-instance argv parsing', () => {
  test('extracts openknowledge:// entries from second-instance argv', () => {
    const env = makeEnv();
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    env.app.fireSecondInstance([
      '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
      'openknowledge://open?project=/tmp/si&path=readme.md',
    ]);

    expect(env.routed).toEqual([
      {
        kind: 'folder',
        folder: resolve('/tmp/si'),
        destination: { kind: 'doc', path: 'readme.md' },
      },
    ]);
  });

  test('ignores argv entries that are not openknowledge:// URLs', () => {
    const env = makeEnv();
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    env.app.fireSecondInstance(['--some-flag', 'random-positional', 'https://example.com']);

    expect(env.routed).toEqual([]);
  });
});

describe('registerProtocolHandler — cold-start process.argv scan', () => {
  test('queues openknowledge:// URL from process.argv on cold-start CLI launch', () => {
    const env = makeEnv();
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      getInitialArgv: () => [
        '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
        'openknowledge://open?project=/tmp/cs&path=a.md',
      ],
    });
    expect(env.routed).toEqual([]);

    control.drainQueuedUrls();

    expect(env.routed).toEqual([
      { kind: 'folder', folder: resolve('/tmp/cs'), destination: { kind: 'doc', path: 'a.md' } },
    ]);
  });

  test('no-op when no openknowledge:// URLs in initial argv', () => {
    const env = makeEnv();
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      getInitialArgv: () => ['/path/to/electron', '/path/to/main.js', '--some-flag'],
    });
    control.drainQueuedUrls();

    expect(env.routed).toEqual([]);
  });

  test('defaults to no-op when getInitialArgv is omitted', () => {
    const env = makeEnv();
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    expect(env.routed).toEqual([]);
  });
});

describe('parseOpenKnowledgeFileUrl', () => {
  test('parses a well-formed file= URL to an absolute resolved path', () => {
    const parsed = parseOpenKnowledgeFileUrl(
      `openknowledge://open?file=${encodeURIComponent('/Users/me/notes/todo.md')}`,
    );
    expect(parsed).toEqual({ host: 'open', file: resolve('/Users/me/notes/todo.md') });
  });

  test('rejects a relative path, `..` traversal, null bytes, and a missing param', () => {
    expect(parseOpenKnowledgeFileUrl('openknowledge://open?file=notes/todo.md')).toBeNull();
    expect(
      parseOpenKnowledgeFileUrl(
        `openknowledge://open?file=${encodeURIComponent('/Users/me/../etc/passwd')}`,
      ),
    ).toBeNull();
    expect(parseOpenKnowledgeFileUrl('openknowledge://open?file=%00/x.md')).toBeNull();
    expect(parseOpenKnowledgeFileUrl('openknowledge://open?project=/tmp/p&path=a.md')).toBeNull();
  });

  test('rejects a foreign protocol / host', () => {
    expect(parseOpenKnowledgeFileUrl('https://open/?file=/x.md')).toBeNull();
    expect(
      parseOpenKnowledgeFileUrl(`openknowledge://share?file=${encodeURIComponent('/x.md')}`),
    ).toBeNull();
  });
});

describe('registerProtocolHandler — single-file open (file=)', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = makeEnv();
  });

  test('a file= URL routes as a lone file, not a brain', () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    env.app.fireOpenUrl(
      `openknowledge://open?file=${encodeURIComponent('/Users/me/notes/todo.md')}`,
    );

    expect(env.routed).toEqual([{ kind: 'file', path: resolve('/Users/me/notes/todo.md') }]);
  });

  test('a project=&path= URL still routes as a brain folder (file= branch did not shadow it)', () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    env.app.fireOpenUrl('openknowledge://open?project=/tmp/p&path=a.md');

    expect(env.routed).toEqual([
      { kind: 'folder', folder: resolve('/tmp/p'), destination: { kind: 'doc', path: 'a.md' } },
    ]);
  });

  test('a path= link opens the page at that file path, and the window goes to its hash', () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    env.app.fireOpenUrl('openknowledge://open?project=/tmp/p&path=guides%2Fsetup.md');
    env.app.fireOpenUrl('openknowledge://open?project=/tmp/p&path=foo.mdx');

    expect(env.routed).toEqual([
      {
        kind: 'folder',
        folder: resolve('/tmp/p'),
        destination: { kind: 'doc', path: 'guides/setup.md' },
      },
      { kind: 'folder', folder: resolve('/tmp/p'), destination: { kind: 'doc', path: 'foo.mdx' } },
    ]);
    const [first] = env.routed;
    if (first?.kind !== 'folder' || first.destination?.kind !== 'doc') {
      throw new Error('the link did not route to a page');
    }
    expect(documentLinkHash(first.destination.path)).toBe('#/guides/setup.md');
  });

  test('a doc= link is dropped as malformed, with or without an extension', () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
      log: env.log,
    });
    control.drainQueuedUrls();

    env.app.fireOpenUrl('openknowledge://open?project=/tmp/p&doc=guides%2Fsetup');
    env.app.fireOpenUrl('openknowledge://open?project=/tmp/p&doc=guides%2Fsetup.md');

    expect(env.routed).toEqual([]);
    expect(env.warnLog.map((entry) => entry.msg)).toEqual([
      expect.stringContaining('dropped malformed URL'),
      expect.stringContaining('dropped malformed URL'),
    ]);
  });
});

describe('registerProtocolHandler — open-file Apple event (Finder Open With)', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = makeEnv();
  });

  test('a warm open-file event routes as a lone file with the raw path + calls preventDefault', () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    const event = env.app.fireOpenFile(resolve('/Users/me/notes/todo.md'));

    expect(event.preventDefault).toHaveBeenCalled();
    expect(env.routed).toEqual([{ kind: 'file', path: resolve('/Users/me/notes/todo.md') }]);
  });

  test('a path with spaces/special chars round-trips through the synthesized file= URL', () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });
    control.drainQueuedUrls();

    const messy = resolve('/Users/me/My Notes/draft #1 & more.md');
    env.app.fireOpenFile(messy);

    expect(env.routed).toEqual([{ kind: 'file', path: messy }]);
  });

  test('a cold-launch open-file (before whenReady) queues, then drains as a lone file', async () => {
    const control = registerProtocolHandler({
      app: env.app,
      routeLink: env.routeLink,
      setTimeout: (cb, ms) => env.timers.push({ cb, ms }),
    });

    env.app.fireOpenFile(resolve('/Users/me/notes/todo.md'));
    env.app.resolveReady();
    await flushPromises();
    expect(env.routed).toEqual([]);

    control.drainQueuedUrls();
    expect(env.routed).toEqual([{ kind: 'file', path: resolve('/Users/me/notes/todo.md') }]);
  });
});

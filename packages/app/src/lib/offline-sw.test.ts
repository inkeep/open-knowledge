import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearSignedOutAccount } from '@inkeep/openknowledge-core/cloud-constants';
import { describe, expect, test, vi } from 'vitest';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SCRIPT = readFileSync(join(import.meta.dirname, '../../public/offline-sw.js'), 'utf8');

type Listener = (event: unknown) => void;

function htmlResponse(body: string) {
  return new Response(body, { headers: { 'content-type': 'text/html' } });
}

function loadWorker(network: (url: string) => Promise<Response>) {
  const listeners = new Map<string, Listener>();
  const stores = new Map<string, Map<string, Response>>();
  let savedFileReadsFail = false;
  const failingWrites = new Set<string>();
  const keyOf = (key: string | Request) =>
    new URL(typeof key === 'string' ? key : key.url, ORIGIN).href;
  const caches = {
    match: async (key: string | Request, options: { cacheName: string }) =>
      stores.get(options.cacheName)?.get(keyOf(key))?.clone(),
    open: async (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        match: async (key: string | Request) => {
          if (savedFileReadsFail) throw new DOMException('Internal error', 'UnknownError');
          return store.get(keyOf(key))?.clone();
        },
        put: async (key: string | Request, response: Response) => {
          if (failingWrites.has(name))
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
          store.set(keyOf(key), response);
        },
        delete: async (key: string | Request) => store.delete(keyOf(key)),
        keys: async () => [...store.keys()],
      };
    },
    has: async (name: string) => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  const requested: string[] = [];
  const browserFetch = async (url: string, redirect: RequestRedirect): Promise<Response> => {
    requested.push(new URL(url).pathname);
    const response = await network(url);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    if (redirect === 'error') throw new TypeError('Failed to fetch');
    if (redirect === 'manual')
      return Object.defineProperty(Response.error(), 'type', { value: 'opaqueredirect' });
    return redirected(await browserFetch(new URL(location, url).href, redirect));
  };
  const fetchImpl = vi.fn(async (input: string | Request, init?: RequestInit) =>
    typeof input === 'string'
      ? browserFetch(new URL(input, ORIGIN).href, init?.redirect ?? 'follow')
      : browserFetch(input.url, init?.redirect ?? input.redirect),
  );
  new Function('self', 'caches', 'fetch', SCRIPT)(self, caches, fetchImpl);

  async function dispatchFetch(
    path: string,
    mode: RequestMode,
    redirect: RequestRedirect,
  ): Promise<Response | 'passed-through'> {
    let responded: Promise<Response> | undefined;
    const pending: Promise<unknown>[] = [];
    listeners.get('fetch')?.({
      request: { method: 'GET', url: `${ORIGIN}${path}`, mode, redirect },
      respondWith: (response: Promise<Response>) => {
        responded = response;
      },
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    if (responded === undefined) return 'passed-through';
    const response = await responded;
    await Promise.all(pending);
    return response;
  }

  const navigate = (path: string) => dispatchFetch(path, 'navigate', 'manual');
  const load = (path: string) => dispatchFetch(path, 'cors', 'follow');

  async function register(shell: string, urls: string[] = []) {
    const pending: Promise<unknown>[] = [];
    listeners.get('message')?.({
      data: { type: 'warm', shell, urls },
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    await Promise.all(pending);
  }

  async function activate() {
    const pending: Promise<unknown>[] = [];
    listeners.get('activate')?.({
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    await Promise.all(pending);
  }

  async function install(addRoutes?: (route: unknown) => Promise<void>) {
    const lifetime: Promise<unknown>[] = [];
    listeners.get('install')?.({
      ...(addRoutes === undefined ? {} : { addRoutes }),
      waitUntil: (work: Promise<unknown>) => lifetime.push(work),
    });
    await Promise.all(lifetime);
    return lifetime.length;
  }

  async function signOutInAPage() {
    vi.stubGlobal('caches', caches);
    try {
      await clearSignedOutAccount(undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  }

  const savedAssets = () =>
    [...(stores.get('ok-offline-assets-v1')?.keys() ?? [])].map((href) => new URL(href).pathname);

  const seedSavedAsset = (path: string, response: Response) => {
    const store = stores.get('ok-offline-assets-v1') ?? new Map<string, Response>();
    stores.set('ok-offline-assets-v1', store);
    store.set(`${ORIGIN}${path}`, response);
  };

  const cacheNames = () => [...stores.keys()];

  const failSavedFileReads = () => {
    savedFileReadsFail = true;
  };

  const failWritesTo = (cacheName: string) => failingWrites.add(cacheName);

  return {
    navigate,
    load,
    register,
    activate,
    install,
    signOutInAPage,
    savedAssets,
    seedSavedAsset,
    failSavedFileReads,
    failWritesTo,
    cacheNames,
    requested,
  };
}

function redirected(response: Response): Response {
  const clone = response.clone.bind(response);
  Object.defineProperty(response, 'redirected', { value: true });
  Object.defineProperty(response, 'clone', { value: () => redirected(clone()) });
  return response;
}

const offline = async (): Promise<Response> => {
  throw new TypeError('Failed to fetch');
};

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_RETENTION_MS = 3 * DAY_MS;
const FIRST_DEPLOY = Date.parse('2026-10-01T00:00:00Z');

const buildFiles = (build: number) => [`index-build00${build}.js`, `lazy-build00${build}.js`];
const savedBuildFiles = (...builds: number[]) =>
  builds.flatMap((build) => buildFiles(build).map((file) => `/assets/${file}`)).sort();

function deployedCloud({ listVersion = 1 } = {}) {
  const deployedAt: number[] = [];
  let listsBuilds = true;
  const live = () => deployedAt.length;
  const retainedBuilds = () => {
    const generations = [];
    for (let build = live(); build >= 1; build--) {
      const replacedAt = build === live() ? Date.now() : (deployedAt[build] ?? 0);
      if (Date.now() - replacedAt > SERVER_RETENTION_MS) break;
      generations.push({
        commit: `commit-${build}`,
        deployedAt: new Date(deployedAt[build - 1] ?? 0).toISOString(),
        files: buildFiles(build),
      });
    }
    return { version: listVersion, generations };
  };
  let online = true;
  const network = async (url: string): Promise<Response> => {
    if (!online) return offline();
    const { pathname } = new URL(url);
    if (pathname === '/assets/deploy-retention.json')
      return listsBuilds ? Response.json(retainedBuilds()) : htmlResponse('<html>app page</html>');
    if (pathname.startsWith('/assets/') || pathname.startsWith('/excalidraw-assets/'))
      return new Response('chunk', { headers: { 'content-type': 'text/javascript' } });
    return htmlResponse(`<html><script src="/assets/index-build00${live()}.js"></script></html>`);
  };
  return {
    network,
    deploy: () => deployedAt.push(Date.now()),
    listBuilds: (lists: boolean) => {
      listsBuilds = lists;
    },
    goOffline: () => {
      online = false;
    },
  };
}

const atDay = (day: number) => vi.setSystemTime(FIRST_DEPLOY + day * DAY_MS);

describe('the offline service worker', () => {
  test('leaves login, sign-in and other non-brain pages to the browser', async () => {
    const worker = loadWorker(async () => htmlResponse('page'));
    for (const path of [
      '/',
      '/login',
      '/auth/callback',
      '/invitations/abc',
      '/projects/not-a-project-id',
      `/projects/${BRAIN_ID}`,
      `/projects/${BRAIN_ID}/`,
      '/acme/handbook/extra',
      '/Acme/Handbook',
    ]) {
      expect(await worker.navigate(path), path).toBe('passed-through');
    }
  });

  test('a browser that takes routes starts each brain page load on the network while the worker starts', async () => {
    const routes: unknown[] = [];
    const worker = loadWorker(async () => htmlResponse('<html>project</html>'));
    await worker.install(async (route) => {
      routes.push(route);
    });

    const [registered] = routes;
    const pageLoad = {
      condition: {
        urlPattern: expect.any(String),
        requestMode: 'navigate',
        requestMethod: 'GET',
      },
      source: 'race-network-and-fetch-handler',
    };
    expect(registered).toEqual([pageLoad, pageLoad]);
    const patterns = (registered as { condition: { urlPattern: string } }[]).map(
      (route) => new URLPattern(route.condition.urlPattern, `${ORIGIN}/offline-sw.js`),
    );
    const routed = (path: string) => patterns.some((pattern) => pattern.test(`${ORIGIN}${path}`));
    for (const path of [
      '/acme/notes',
      '/acme/handbook/',
      '/acme/handbook?from=link',
      '/acme/handbook/~',
      '/acme/handbook/~/notes/plan',
    ]) {
      expect(await worker.navigate(path), path).not.toBe('passed-through');
      expect(routed(path), path).toBe(true);
    }
    for (const path of ['/', '/login', '/acme/handbook/extra', '/auth/callback/google']) {
      expect(routed(path), path).toBe(false);
    }
  });

  test('a browser that refuses the page load route says so in a warning', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const worker = loadWorker(async () => htmlResponse('<html>project</html>'));

      await worker.install(async () => {
        throw new TypeError('Failed to execute addRoutes');
      });

      await vi.waitFor(() =>
        expect(warned).toHaveBeenCalledWith(
          '[offline] could not route project page loads to the network',
          expect.any(TypeError),
        ),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('a browser without routes installs the worker and still serves brain pages online and offline', async () => {
    let version = 1;
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse(`<html>v${version}</html>`);
    });

    expect(await worker.install()).toBe(0);

    await worker.register('/acme/handbook/');
    version = 2;
    expect(await text(worker.navigate('/acme/handbook'))).toBe('<html>v2</html>');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toBe('<html>v2</html>');
  });

  test('opens a registered brain page offline by its readable address', async () => {
    let online = true;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      return htmlResponse(`<html>${new URL(url).pathname}</html>`);
    });
    await worker.register('/acme/notes/');
    await worker.register('/acme/handbook/');
    online = false;

    expect(await text(worker.navigate('/acme/notes'))).toBe('<html>/acme/notes/</html>');
    expect(await text(worker.navigate('/acme/handbook'))).toBe('<html>/acme/handbook/</html>');
    expect(await text(worker.navigate('/acme/handbook/~/docs/onboarding'))).toBe(
      '<html>/acme/handbook/</html>',
    );
  });

  test('keeps a registered page current when it is opened online', async () => {
    let version = 1;
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse(`<html>v${version}</html>`);
    });
    await worker.register('/acme/handbook/');
    version = 2;
    await worker.navigate('/acme/handbook');
    online = false;

    expect(await text(worker.navigate('/acme/handbook'))).toBe('<html>v2</html>');
  });

  test('a new version of a saved page is used offline only once its files are saved', async () => {
    let version = 1;
    let online = true;
    let newFilesReachable = false;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      if (url.endsWith('/assets/v2.js') && !newFilesReachable) return offline();
      if (url.includes('/assets/')) return new Response('chunk');
      return htmlResponse(`<html><script src="/assets/v${version}.js"></script></html>`);
    });
    await worker.register('/acme/handbook/');
    version = 2;
    await worker.navigate('/acme/handbook');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toContain('/assets/v1.js');

    online = true;
    newFilesReachable = true;
    await worker.navigate('/acme/handbook');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toContain('/assets/v2.js');
  });

  test('files no saved page has needed for two weeks are removed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
      let version = 1;
      const worker = loadWorker(async (url) => {
        if (url.includes('/assets/')) return new Response('chunk');
        return htmlResponse(`<html><script src="/assets/v${version}.js"></script></html>`);
      });
      await worker.register('/acme/handbook/');
      expect(worker.savedAssets()).toEqual(['/assets/v1.js']);

      version = 2;
      vi.setSystemTime(new Date('2026-10-16T00:00:00Z'));
      await worker.navigate('/acme/handbook');

      expect(worker.savedAssets()).toEqual(['/assets/v2.js']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('after daily deploys the saved files are the current build and recent ones, its lazy chunks included', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.register('/acme/handbook/');
      await worker.load('/assets/lazy-build001.js');
      for (let day = 1; day <= 5; day++) {
        atDay(day);
        cloud.deploy();
        await worker.navigate('/acme/handbook');
        await worker.load(`/assets/lazy-build00${day + 1}.js`);
      }

      atDay(5.5);
      await worker.navigate('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(4, 5, 6));

      atDay(9);
      await worker.navigate('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(6));
    } finally {
      vi.useRealTimers();
    }
  });

  test('a saved brain page keeps every file of its build after the server stops listing that build', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.register('/acme/notes/');
      await worker.register('/acme/handbook/');
      await worker.load('/assets/lazy-build001.js');
      for (let day = 1; day <= 5; day++) {
        atDay(day);
        cloud.deploy();
        await worker.navigate('/acme/handbook');
        await worker.load(`/assets/lazy-build00${day + 1}.js`);
      }

      atDay(9);
      await worker.navigate('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(1, 6));

      cloud.goOffline();
      expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build001.js');
      expect(await text(worker.load('/assets/lazy-build001.js'))).toBe('chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  test('when the server lists no builds, a file a saved page may load later is kept for two weeks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const worker = loadWorker(async (url) =>
        new URL(url).pathname.startsWith('/assets/index-')
          ? new Response('entry', { headers: { 'content-type': 'text/javascript' } })
          : new URL(url).pathname.startsWith('/assets/lazy-')
            ? new Response('chunk', { headers: { 'content-type': 'text/javascript' } })
            : htmlResponse('<html><script src="/assets/index-build001.js"></script></html>'),
      );
      await worker.register('/acme/handbook/');
      await worker.load('/assets/lazy-build001.js');

      atDay(10);
      await worker.navigate('/acme/handbook');

      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(1));
    } finally {
      vi.useRealTimers();
    }
  });

  test('a saved brain page keeps its build after the worker updates and the server stops listing that build', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.register('/acme/notes/');
      await worker.load('/assets/lazy-build001.js');
      await worker.activate();
      atDay(1);
      cloud.deploy();

      atDay(15);
      await worker.register('/acme/handbook/');

      expect(worker.savedAssets()).toContain('/assets/lazy-build001.js');
    } finally {
      vi.useRealTimers();
    }
  });

  test('a saved brain page whose build is unknown keeps two weeks for every file while another page is known', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      cloud.listBuilds(false);
      await worker.register('/acme/notes/');
      await worker.load('/assets/lazy-build001.js');
      for (let day = 1; day <= 5; day++) {
        atDay(day);
        cloud.listBuilds(day === 5);
        cloud.deploy();
        await worker.register('/acme/handbook/');
        await worker.load(`/assets/lazy-build00${day + 1}.js`);
      }

      atDay(5.5);
      await worker.navigate('/acme/handbook');
      expect(worker.savedAssets()).toContain('/assets/lazy-build001.js');

      cloud.goOffline();
      expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build001.js');
      expect(await text(worker.load('/assets/lazy-build001.js'))).toBe('chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  test('a build list of a version the worker does not know counts as no list', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud({ listVersion: 2 });
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.register('/acme/handbook/');
      await worker.load('/assets/lazy-build001.js');
      atDay(1);
      cloud.deploy();
      await worker.navigate('/acme/handbook');

      atDay(5);
      await worker.navigate('/acme/handbook');

      expect(worker.savedAssets().sort()).toEqual(
        [...savedBuildFiles(1), '/assets/index-build002.js'].sort(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('a drawing font a saved page loads later keeps two weeks when older builds go after three days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const font = '/excalidraw-assets/fonts/Excalifont/Excalifont-Regular.woff2';
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.register('/acme/handbook/', [`${ORIGIN}${font}`]);
      await worker.load('/assets/lazy-build001.js');
      atDay(1);
      cloud.deploy();
      await worker.navigate('/acme/handbook');

      atDay(5);
      await worker.navigate('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual([font, '/assets/index-build002.js'].sort());

      cloud.goOffline();
      expect(await text(worker.load(font))).toBe('chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  test('files of older builds still go when the builds of saved pages cannot be recorded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      worker.failWritesTo('ok-offline-builds-v1');
      cloud.deploy();
      await worker.register('/acme/handbook/');
      await worker.load('/assets/lazy-build001.js');
      atDay(1);
      cloud.deploy();
      await worker.navigate('/acme/handbook');
      await worker.load('/assets/lazy-build002.js');

      atDay(5);
      await worker.navigate('/acme/handbook');

      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(2));
      expect(warned).toHaveBeenCalledWith(
        '[offline] could not save the builds of saved pages',
        expect.any(DOMException),
      );
    } finally {
      warned.mockRestore();
      vi.useRealTimers();
    }
  });

  test('a saved file with a content hash in its name is served again without the network', async () => {
    const worker = loadWorker(async () => new Response('chunk'));
    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');

    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
    expect(worker.requested).toEqual(['/assets/editor-Ab3_d-9Z.js']);
  });

  test('a fresh hashed file is served without cloning the cache match', async (ctx) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(FIRST_DEPLOY + DAY_MS - 1);
    ctx.onTestFinished(() => clock.mockRestore());
    const worker = loadWorker(offline);
    const path = '/assets/editor-Ab3_d-9Z.js';
    const cached = new Response('chunk', {
      headers: { 'openknowledge-offline-cached-at': String(FIRST_DEPLOY) },
    });
    const stored = cached.clone();
    vi.spyOn(stored, 'clone').mockReturnValueOnce(cached);
    worker.seedSavedAsset(path, stored);
    const clone = vi.spyOn(cached, 'clone');

    expect(await text(worker.load(path))).toBe('chunk');
    expect(clone).not.toHaveBeenCalled();
  });

  test('a file without a content hash in its name comes from the network while online', async () => {
    let version = 1;
    const worker = loadWorker(async () => new Response(`v${version}`));
    for (const path of [
      '/excalidraw-assets/fonts.css',
      '/favicon.svg',
      '/assets/preview-frame.html',
    ]) {
      version = 1;
      await worker.load(path);
      version = 2;
      expect(await text(worker.load(path)), path).toBe('v2');
    }
  });

  test('the app page answered in place of a missing hashed file is never served as that file', async () => {
    let deployed = false;
    const worker = loadWorker(async () =>
      deployed ? new Response('chunk') : htmlResponse('<html>app page</html>'),
    );
    await worker.load('/assets/editor-Ab3_d-9Z.js');
    expect(worker.savedAssets()).toEqual([]);

    deployed = true;
    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
  });

  test('an app page that an earlier worker saved as a hashed file is replaced from the network', async () => {
    const worker = loadWorker(async () => new Response('chunk'));
    worker.seedSavedAsset('/assets/editor-Ab3_d-9Z.js', htmlResponse('<html>app page</html>'));

    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
    expect(worker.requested).toEqual(['/assets/editor-Ab3_d-9Z.js']);
  });

  test('a hashed file still loads online when the saved files cannot be read', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const worker = loadWorker(async () => new Response('chunk'));
      await worker.load('/assets/editor-Ab3_d-9Z.js');
      worker.failSavedFileReads();

      expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
      expect(worker.requested).toHaveLength(2);
      expect(warned).toHaveBeenCalledWith(
        '[offline] could not read a saved file',
        expect.any(DOMException),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('a hashed file in regular use is kept past two weeks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
      const worker = loadWorker(async (url) =>
        url.includes('/assets/') ? new Response('chunk') : htmlResponse('<html></html>'),
      );
      await worker.register('/acme/handbook/');
      await worker.load('/assets/editor-Ab3_d-9Z.js');

      vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));
      expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
      vi.setSystemTime(new Date('2026-10-18T00:00:00Z'));
      await worker.navigate('/acme/handbook');

      expect(worker.savedAssets()).toEqual(['/assets/editor-Ab3_d-9Z.js']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('signing out in a page forgets every saved brain page', async () => {
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse('<html>project</html>');
    });
    await worker.register('/acme/notes/');
    await worker.register('/acme/handbook/');
    await worker.signOutInAPage();
    online = false;

    await expect(worker.navigate('/acme/notes')).rejects.toThrow('Failed to fetch');
    await expect(worker.navigate('/acme/handbook')).rejects.toThrow('Failed to fetch');
    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a page outside a brain open after sign-out leaves no saved page store behind', async () => {
    const worker = loadWorker(async () => htmlResponse('<html>project</html>'));
    await worker.register('/acme/notes/');
    await worker.signOutInAPage();

    await worker.register('/brains/b1/', [`${ORIGIN}/assets/editor-AAAAAAAA.js`]);

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a brain page still downloading at sign-out is not saved', async () => {
    const held = Promise.withResolvers<void>();
    const worker = loadWorker(async () => {
      await held.promise;
      return htmlResponse('<html>project</html>');
    });
    const saving = worker.register('/acme/notes/');
    await vi.waitFor(() => expect(worker.requested).toContain('/acme/notes/'));

    await worker.signOutInAPage();
    held.resolve();
    await saving;

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a visit still loading at sign-out does not save its brain page again', async () => {
    let held: Promise<void> | null = null;
    const worker = loadWorker(async () => {
      await held;
      return htmlResponse('<html>project</html>');
    });
    await worker.register('/acme/notes/');
    const release = Promise.withResolvers<void>();
    held = release.promise;
    const visiting = worker.navigate('/acme/notes');
    await vi.waitFor(() => expect(worker.requested).toContain('/acme/notes'));

    await worker.signOutInAPage();
    release.resolve();
    await visiting;

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a save that finishes after signing out leaves no saved page store behind', async () => {
    const held = Promise.withResolvers<void>();
    const worker = loadWorker(async (url) => {
      if (new URL(url).pathname === '/assets/editor-AAAAAAAA.js') {
        await held.promise;
        return new Response('editor', { headers: { 'content-type': 'text/javascript' } });
      }
      return htmlResponse('<html>project</html>');
    });
    await worker.register('/acme/notes/');
    const saving = worker.register('/acme/notes/', [`${ORIGIN}/assets/editor-AAAAAAAA.js`]);
    await vi.waitFor(() => expect(worker.requested).toContain('/assets/editor-AAAAAAAA.js'));

    await worker.signOutInAPage();
    held.resolve();
    await saving;

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a sign-in page or a redirect seen online never replaces the saved brain page', async () => {
    let answer: () => Response = () => htmlResponse('<html>project</html>');
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return answer();
    });
    await worker.register('/acme/handbook/');
    answer = () =>
      new Response('<html>sign in</html>', {
        status: 401,
        headers: { 'content-type': 'text/html' },
      });
    await worker.navigate('/acme/handbook');
    answer = () => redirected(htmlResponse('<html>login</html>'));
    await worker.navigate('/acme/handbook');
    online = false;

    expect(await text(worker.navigate('/acme/handbook'))).toBe('<html>project</html>');
  });

  test('saving the page of a brain the browser is not signed in to never starts a brain sign-in', async () => {
    const shell = '/acme/notes/';
    const login = `${shell}login`;
    let online = true;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      const { pathname } = new URL(url);
      if (pathname === shell)
        return new Response(null, { status: 302, headers: { location: `${ORIGIN}${login}` } });
      if (pathname === login)
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://issuer.example.com/authorize',
            'set-cookie': `ok-project-${BRAIN_ID}.login_state=background`,
          },
        });
      return htmlResponse('<html>issuer</html>');
    });
    await worker.register(shell);
    online = false;

    expect(worker.requested).toEqual([shell]);
    await expect(worker.navigate(shell)).rejects.toThrow('Failed to fetch');
  });

  test('does not save a named-link page the app never registered', async () => {
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse('<html>some page</html>');
    });
    await worker.navigate('/acme/handbook');
    online = false;

    await expect(worker.navigate('/acme/handbook')).rejects.toThrow('Failed to fetch');
  });
});

async function text(result: Promise<Response | 'passed-through'>): Promise<string> {
  const response = await result;
  if (response === 'passed-through') throw new Error('the worker did not handle the page');
  return response.text();
}

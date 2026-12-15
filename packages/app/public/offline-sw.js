const SHELL_CACHE = 'ok-offline-shell-v1';
const ASSET_CACHE = 'ok-offline-assets-v1';
const BUILD_CACHE = 'ok-offline-builds-v1';
const CURRENT_CACHES = new Set([SHELL_CACHE, ASSET_CACHE, BUILD_CACHE]);
const BUILD_LIST = '/assets/deploy-retention.json';
const BUILD_LIST_VERSION = 1;
const SAVED_BUILDS = '/ok-offline/saved-builds';
const CACHED_AT = 'openknowledge-offline-cached-at';
const UNUSED_ASSET_MS = 14 * 24 * 60 * 60 * 1000;
const OLDER_BUILD_MS = 72 * 60 * 60 * 1000;
const USE_STAMP_MS = 24 * 60 * 60 * 1000;
const HASHED_FILE = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const NAMED_PROJECT_PATH = /^\/([^/]+)\/([^/]+)(?:\/(?:~(?:\/.*)?)?)?$/;
const ENTITY_ALIAS = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ENTITY_ALIAS_LENGTH = 63;
const PROJECT_PAGE_LOAD_ROUTES = ['/:workspace/:project{/}?', '/:workspace/:project/~{/*}?'].map(
  (urlPattern) => ({
    condition: { urlPattern, requestMode: 'navigate', requestMethod: 'GET' },
    source: 'race-network-and-fetch-handler',
  }),
);
const RESERVED_FIRST_SEGMENTS = new Set([
  '2fa',
  'about',
  'abuse',
  'account',
  'admin',
  'administrator',
  'anonymous',
  'api',
  'assets',
  'auth',
  'billing',
  'blog',
  'brain',
  'brains',
  'callback',
  'careers',
  'cdn',
  'cdn-cgi',
  'changelog',
  'checkout',
  'collab',
  'consent',
  'console',
  'contact',
  'dashboard',
  'debug',
  'demo',
  'device',
  'devices',
  'doc',
  'docs',
  'download',
  'downloads',
  'embed',
  'everyone',
  'example',
  'excalidraw-assets',
  'export',
  'file',
  'file-invitations',
  'files',
  'fonts',
  'forgot-password',
  'graphql',
  'guest',
  'health',
  'healthz',
  'help',
  'home',
  'hooks',
  'hostmaster',
  'import',
  'inbox',
  'integrations',
  'internal',
  'invitations',
  'invite',
  'join',
  'legal',
  'livez',
  'login',
  'logout',
  'mcp',
  'me',
  'media',
  'member',
  'members',
  'metrics',
  'mfa',
  'moderator',
  'new',
  'no-reply',
  'noreply',
  'notifications',
  'null',
  'oauth',
  'oauth2',
  'official',
  'oidc',
  'ok',
  'onboarding',
  'open-knowledge',
  'openfga',
  'openknowledge',
  'operator',
  'org',
  'organization',
  'organizations',
  'orgs',
  'page',
  'pages',
  'password',
  'people',
  'ping',
  'plans',
  'postmaster',
  'press',
  'preview',
  'pricing',
  'privacy',
  'profile',
  'project',
  'projects',
  'public',
  'publish',
  'ready',
  'readyz',
  'recent',
  'register',
  'reset-password',
  'root',
  'rpc',
  'saml',
  'search',
  'security',
  'settings',
  'setup',
  'share',
  'shared',
  'sign-in',
  'sign-out',
  'sign-up',
  'signin',
  'signout',
  'signup',
  'site',
  'sitemap',
  'sites',
  'sso',
  'staff',
  'starred',
  'static',
  'status',
  'support',
  'sw',
  'system',
  'team',
  'teams',
  'templates',
  'terms',
  'test',
  'this-device',
  'trash',
  'trust',
  'undefined',
  'upgrade',
  'upload',
  'uploads',
  'user',
  'users',
  'v1',
  'verify',
  'version',
  'webhooks',
  'webmaster',
  'welcome',
  'workspaces',
  'ws',
]);
const SHORT_FIRST_SEGMENT_MAX_LENGTH = 2;

function isEntityAlias(segment) {
  return segment.length <= MAX_ENTITY_ALIAS_LENGTH && ENTITY_ALIAS.test(segment);
}

function projectShellKey(pathname) {
  const named = NAMED_PROJECT_PATH.exec(pathname);
  if (
    !named ||
    RESERVED_FIRST_SEGMENTS.has(named[1]) ||
    named[1].length <= SHORT_FIRST_SEGMENT_MAX_LENGTH
  )
    return null;
  return isEntityAlias(named[1]) && isEntityAlias(named[2]) ? `/${named[1]}/${named[2]}/` : null;
}

function isStaticAsset(url) {
  return (
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/assets/') ||
      url.pathname.startsWith('/excalidraw-assets/') ||
      url.pathname === '/favicon.svg')
  );
}

function isHashedFile(url) {
  return HASHED_FILE.test(url.pathname);
}

function isHtml(response) {
  return (response.headers.get('content-type') || '').includes('text/html');
}

function isCacheableShell(response) {
  return response.ok && !response.redirected && isHtml(response);
}

async function stamped(response) {
  const headers = new Headers(response.headers);
  headers.set(CACHED_AT, String(Date.now()));
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function saveAsset(request, response) {
  if (!response.ok || response.type === 'opaque' || response.redirected) return false;
  if (isHashedFile(new URL(request.url)) && isHtml(response)) return false;
  const cache = await caches.open(ASSET_CACHE);
  await cache.put(request, await stamped(response));
  return true;
}

async function savedShells() {
  return (await caches.has(SHELL_CACHE)) ? caches.open(SHELL_CACHE) : null;
}

async function refreshRegisteredShell(shells, key, response) {
  if (shells !== null) await promoteShell(shells, key, response, true);
  await pruneAssets(shells);
}

async function navigate(event, key) {
  const shells = savedShells();
  try {
    const response = await fetch(event.request);
    const copy = response.clone();
    event.waitUntil(shells.then((saved) => refreshRegisteredShell(saved, key, copy)));
    return response;
  } catch (error) {
    const cached = await caches.match(key, { cacheName: SHELL_CACHE });
    if (cached) return cached;
    throw error;
  }
}

async function asset(event) {
  try {
    const response = await fetch(event.request);
    event.waitUntil(saveAsset(event.request, response.clone()));
    return response;
  } catch (error) {
    const cached = await (await caches.open(ASSET_CACHE)).match(event.request);
    if (cached) return cached;
    throw error;
  }
}

async function markUsed(cache, request, cached) {
  if (Date.now() - Number(cached.headers.get(CACHED_AT)) < USE_STAMP_MS) return;
  await cache.put(request, await stamped(cached.clone()));
}

async function savedHashedFile(request) {
  try {
    const cache = await caches.open(ASSET_CACHE);
    const cached = await cache.match(request);
    return cached && !isHtml(cached) ? { cache, cached } : null;
  } catch (error) {
    console.warn('[offline] could not read a saved file', error);
    return null;
  }
}

async function hashedFile(event) {
  const saved = await savedHashedFile(event.request);
  if (saved === null) return asset(event);
  event.waitUntil(markUsed(saved.cache, event.request, saved.cached));
  return saved.cached;
}

const SHELL_ASSET_REFERENCE = /(?:src|href)="(\/(?:assets|excalidraw-assets)\/[^"]+)"/g;
const WARM_CONCURRENCY = 8;

async function shellAssetUrls(response) {
  if (!isCacheableShell(response)) return [];
  const html = await response.clone().text();
  return Array.from(html.matchAll(SHELL_ASSET_REFERENCE), (match) => match[1]);
}

async function warmAsset(cache, value) {
  let url;
  try {
    url = new URL(value, self.location.origin);
  } catch {
    return false;
  }
  if (!isStaticAsset(url)) return false;
  if (await cache.match(url.href)) return true;
  try {
    const request = new Request(url.href, { credentials: 'same-origin', redirect: 'manual' });
    return await saveAsset(request, await fetch(request));
  } catch {
    return false;
  }
}

async function warmAll(urls) {
  const cache = await caches.open(ASSET_CACHE);
  const queue = [...new Set(urls)];
  let complete = true;
  await Promise.all(
    Array.from({ length: WARM_CONCURRENCY }, async () => {
      while (queue.length > 0) if (!(await warmAsset(cache, queue.shift()))) complete = false;
    }),
  );
  return complete;
}

async function promoteShell(shells, key, response, onlyIfSaved) {
  if (!isCacheableShell(response)) return;
  if (onlyIfSaved && !(await shells.match(key))) return;
  if (!(await warmAll(await shellAssetUrls(response)))) return;
  await shells.put(key, response);
}

function buildsIn(generations) {
  if (!Array.isArray(generations)) return [];
  return generations
    .filter(
      (build) =>
        build !== null &&
        typeof build === 'object' &&
        typeof build.commit === 'string' &&
        Array.isArray(build.files) &&
        build.files.every((file) => typeof file === 'string'),
    )
    .map(({ commit, files }) => ({
      commit,
      files,
      hrefs: new Set(files.map((file) => new URL(`/assets/${file}`, self.location.origin).href)),
    }));
}

async function publishedBuilds() {
  try {
    const response = await fetch(BUILD_LIST, { credentials: 'same-origin', redirect: 'manual' });
    if (!response.ok || isHtml(response)) return [];
    const list = await response.json();
    return list?.version === BUILD_LIST_VERSION ? buildsIn(list.generations) : [];
  } catch {
    return [];
  }
}

async function keptBuilds() {
  if (!(await caches.has(BUILD_CACHE))) return [];
  const kept = await (await caches.open(BUILD_CACHE)).match(SAVED_BUILDS);
  return kept ? buildsIn((await kept.json()).builds) : [];
}

async function keepBuilds(kept, used) {
  const commits = (builds) => builds.map((build) => build.commit).join('\n');
  if (commits(kept) === commits(used)) return;
  const record = { builds: used.map(({ commit, files }) => ({ commit, files })) };
  try {
    await (await caches.open(BUILD_CACHE)).put(
      SAVED_BUILDS,
      new Response(JSON.stringify(record), { headers: { 'content-type': 'application/json' } }),
    );
  } catch (error) {
    console.warn('[offline] could not save the builds of saved pages', error);
  }
}

function isBuildFile(href) {
  return new URL(href).pathname.startsWith('/assets/');
}

function buildOf(shellFiles, builds) {
  const files = shellFiles.filter(isBuildFile);
  if (files.length === 0) return undefined;
  return builds.find((build) => files.every((href) => build.hrefs.has(href)));
}

async function savedShellBuilds(shellFiles) {
  const kept = await keptBuilds();
  let builds = kept;
  if (shellFiles.some((files) => buildOf(files, builds) === undefined))
    builds = [...kept, ...(await publishedBuilds())];
  const used = [];
  let complete = true;
  for (const files of shellFiles) {
    const build = buildOf(files, builds);
    if (build === undefined) complete = false;
    else if (!used.some((other) => other.commit === build.commit)) used.push(build);
  }
  return { kept, used, complete };
}

async function savedShellFiles(shells) {
  if (shells === null) return [];
  const shellFiles = [];
  for (const request of await shells.keys()) {
    const shell = await shells.match(request);
    if (!shell) continue;
    const urls = await shellAssetUrls(shell);
    shellFiles.push(urls.map((url) => new URL(url, self.location.origin).href));
  }
  return shellFiles;
}

async function pruneAssets(shells) {
  const shellFiles = await savedShellFiles(shells);
  const builds = await savedShellBuilds(shellFiles);
  const keep = new Set([...shellFiles.flat(), ...builds.used.flatMap((build) => [...build.hrefs])]);
  const cache = await caches.open(ASSET_CACHE);
  const now = Date.now();
  for (const request of await cache.keys()) {
    const href = typeof request === 'string' ? request : request.url;
    if (keep.has(href)) continue;
    const cached = await cache.match(request);
    if (!cached) continue;
    const cachedAt = cached.headers.get(CACHED_AT);
    const unusedFor = builds.complete && isBuildFile(href) ? OLDER_BUILD_MS : UNUSED_ASSET_MS;
    if (cachedAt === null) await cache.put(request, await stamped(cached));
    else if (Number(cachedAt) < now - unusedFor) await cache.delete(request);
  }
  await keepBuilds(builds.kept, builds.used);
}

async function warm(shell, urls) {
  const key = projectShellKey(shell);
  const shells = key === null ? await savedShells() : await caches.open(SHELL_CACHE);
  if (key !== null) {
    try {
      await promoteShell(
        shells,
        key,
        await fetch(key, { credentials: 'same-origin', redirect: 'manual' }),
        false,
      );
    } catch (error) {
      console.warn('[offline] could not save project page', error);
    }
  }
  await warmAll(urls);
  await pruneAssets(shells);
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  if (typeof event.addRoutes !== 'function') return;
  event.addRoutes(PROJECT_PAGE_LOAD_ROUTES).catch((error) => {
    console.warn('[offline] could not route project page loads to the network', error);
  });
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('ok-offline-') && !CURRENT_CACHES.has(name)) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    const key = projectShellKey(url.pathname);
    if (key !== null) event.respondWith(navigate(event, key));
    return;
  }
  if (isHashedFile(url)) event.respondWith(hashedFile(event));
  else if (isStaticAsset(url)) event.respondWith(asset(event));
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === null || typeof data !== 'object') return;
  if (data.type === 'warm' && typeof data.shell === 'string' && Array.isArray(data.urls)) {
    event.waitUntil(
      warm(
        data.shell,
        data.urls.filter((value) => typeof value === 'string'),
      ),
    );
  }
});

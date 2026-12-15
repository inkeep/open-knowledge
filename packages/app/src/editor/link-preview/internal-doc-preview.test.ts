import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import { onServerWithoutBrainApi, resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainScopeFromPath,
  enterBrain,
  initializeBrainScope,
  switchBrainScope,
} from '@/lib/brain-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { filePathToDocName } from '@/lib/doc-hash';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import {
  CONTENT_CACHE_MAX_ENTRIES,
  deriveContentFields,
  deriveFolderPath,
  extractDocTags,
  loadBacklinkCount,
  loadDocContent,
} from './internal-doc-preview.ts';

describe('deriveFolderPath', () => {
  test('returns the folder segment of a nested docName', () => {
    expect(deriveFolderPath('guides/setup/install')).toBe('guides/setup');
    expect(deriveFolderPath('notes/todo')).toBe('notes');
  });

  test('returns null for a root-level docName', () => {
    expect(deriveFolderPath('readme')).toBe(null);
    expect(deriveFolderPath('')).toBe(null);
  });
});

describe('extractDocTags', () => {
  test('parses a frontmatter tags array', () => {
    const md = '---\ntitle: Doc\ntags: [alpha, beta]\n---\nBody text.';
    expect(extractDocTags(md)).toEqual(['alpha', 'beta']);
  });

  test('accepts a single scalar tag', () => {
    const md = '---\ntags: showcase\n---\nBody.';
    expect(extractDocTags(md)).toEqual(['showcase']);
  });

  test('returns an empty array when there is no frontmatter', () => {
    expect(extractDocTags('Just body text, no frontmatter.')).toEqual([]);
  });

  test('returns an empty array when frontmatter has no tags key', () => {
    expect(extractDocTags('---\ntitle: Doc\n---\nBody.')).toEqual([]);
  });
});

describe('deriveContentFields', () => {
  test('derives tags and an excerpt that excludes frontmatter', () => {
    const md = '---\ntitle: Hidden\ntags: [x]\n---\n# Title\n\nThe body prose to preview.';
    const fields = deriveContentFields(md, null);
    expect(fields.tags).toEqual(['x']);
    expect(fields.excerpt).toBe('The body prose to preview.');
    expect(fields.excerpt).not.toContain('Hidden');
  });

  test('scopes the excerpt to the anchored section', () => {
    const md = '## Overview\n\nOverview text.\n\n## Details\n\nDetails text.';
    const fields = deriveContentFields(md, 'details');
    expect(fields.excerpt).toContain('Details text.');
    expect(fields.excerpt).not.toContain('Overview text.');
  });
});

vi.mock('@/lib/document-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-paths')>()),
  documentPathOf: async (docName: string) => storedDocumentPath(`${docName}.md`),
}));

const BRAIN_ID = 'project-1';
const DOCUMENT_ROUTE = /^\/v1\/brains\/([^/]+)\/documents\/content$/;

beforeEach(() => {
  setBrainRuntime(false);
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  __resetServerCapabilitiesStoreForTests();
  resetBrainApiReportsForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LOCAL_BRAIN_SERVER = 'http://127.0.0.1:3210';
const CLOUD_SERVER =
  parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const CLOUD_BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const LOCAL_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function desktopWindow(fetch?: LocalEndpointFetch): LocalEndpointStandIn {
  setBrowserBrainId(null);
  vi.stubGlobal('window', { location: new URL('file:///app/index.html'), okDesktop: {} });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      ...(fetch === undefined ? {} : { fetch }),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  return endpoint;
}

function desktopLocalWindow(): void {
  desktopWindow((url, init) => globalThis.fetch(url, init));
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(LOCAL_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    server: LOCAL_BRAIN_SERVER,
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface DocRequest {
  route: string;
  brainId: string;
  documentPath: string;
}

function documentRequest(input: RequestInfo | URL): DocRequest | null {
  const url = new URL(String(input), 'http://local');
  const match = DOCUMENT_ROUTE.exec(url.pathname);
  if (!match) return null;
  return {
    route: url.pathname,
    brainId: decodeURIComponent(match[1] ?? ''),
    documentPath: url.searchParams.get('path') ?? '',
  };
}

function documentContent(path: string, content: unknown) {
  return {
    document: { ...documentMetadata(path), id: generateResourceId('document'), title: path },
    ...(content === undefined ? {} : { content }),
    etag: '"sha256-preview"',
  };
}

function countingFetch(): {
  docCalls: string[];
  backlinkCalls: string[];
  requests: DocRequest[];
  urls: string[];
} {
  const docCalls: string[] = [];
  const backlinkCalls: string[] = [];
  const requests: DocRequest[] = [];
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input));
      const request = documentRequest(input);
      if (request) {
        const docName = filePathToDocName(request.documentPath);
        docCalls.push(docName);
        requests.push(request);
        return Promise.resolve(
          jsonResponse(documentContent(request.documentPath, `body of ${docName}`)),
        );
      }
      const url = new URL(String(input), 'http://local');
      if (url.pathname !== `/v1/brains/${BRAIN_ID}/links/backlink-counts`)
        return Promise.resolve(jsonResponse({}, 404));
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] };
      backlinkCalls.push(...paths);
      return Promise.resolve(
        jsonResponse({ counts: Object.fromEntries(paths.map((path) => [path, 0])) }),
      );
    }),
  );
  return { docCalls, backlinkCalls, requests, urls };
}

function failingFetch(failure: () => Promise<Response>): { attempts: string[] } {
  const attempts: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const request = documentRequest(input);
      attempts.push(request === null ? String(input) : filePathToDocName(request.documentPath));
      return failure();
    }),
  );
  return { attempts };
}

let docSeq = 0;
function uniqueDoc(): string {
  docSeq += 1;
  return `evict-doc-${docSeq}`;
}

describe('loadDocContent — bounded LRU content cache', () => {
  test('an entry older than the cap is evicted and re-fetched', async () => {
    const { docCalls } = countingFetch();
    const victim = uniqueDoc();
    await loadDocContent(victim);
    for (let i = 0; i < CONTENT_CACHE_MAX_ENTRIES; i += 1) {
      await loadDocContent(uniqueDoc());
    }
    await loadDocContent(victim);
    expect(docCalls.filter((d) => d === victim)).toHaveLength(2);
  });

  test('a cache hit bumps recency, so a re-read doc survives later inserts', async () => {
    const { docCalls } = countingFetch();
    const survivor = uniqueDoc();
    await loadDocContent(survivor);
    for (let i = 0; i < CONTENT_CACHE_MAX_ENTRIES - 1; i += 1) {
      await loadDocContent(uniqueDoc());
    }
    await loadDocContent(survivor);
    for (let i = 0; i < CONTENT_CACHE_MAX_ENTRIES - 1; i += 1) {
      await loadDocContent(uniqueDoc());
    }
    await loadDocContent(survivor);
    expect(docCalls.filter((d) => d === survivor)).toHaveLength(1);
  });
});

describe('loadBacklinkCount — bounded LRU count cache', () => {
  test('an entry older than the cap is evicted and re-fetched', async () => {
    const { backlinkCalls } = countingFetch();
    const victim = uniqueDoc();
    await loadBacklinkCount(victim);
    for (let i = 0; i < CONTENT_CACHE_MAX_ENTRIES; i += 1) {
      await loadBacklinkCount(uniqueDoc());
    }
    await loadBacklinkCount(victim);
    expect(backlinkCalls.filter((path) => path === `${victim}.md`)).toHaveLength(2);
  });

  test('a document the counts leave out has no count, and is asked about again', async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        asked.push(...(JSON.parse(String(init?.body)) as { paths: string[] }).paths);
        return Promise.resolve(jsonResponse({ counts: {} }));
      }),
    );
    const deleted = uniqueDoc();

    await expect(loadBacklinkCount(deleted)).resolves.toBeNull();
    await expect(loadBacklinkCount(deleted)).resolves.toBeNull();
    expect(asked).toEqual([`${deleted}.md`, `${deleted}.md`]);
  });

  test('a server without a link graph is not asked for a count', async () => {
    const { backlinkCalls } = countingFetch();
    setAdvertisedServerCapabilities({ linkGraph: false });
    await expect(loadBacklinkCount(uniqueDoc())).resolves.toBeNull();
    expect(backlinkCalls).toEqual([]);
  });
});

describe('loadDocContent: brain API read', () => {
  test('reads the target through the brain documents API, never the legacy route', async () => {
    const { requests, urls } = countingFetch();
    const docName = uniqueDoc();
    await expect(loadDocContent(docName)).resolves.toBe(`body of ${docName}`);
    expect(requests).toEqual([
      {
        route: `/v1/brains/${BRAIN_ID}/documents/content`,
        brainId: BRAIN_ID,
        documentPath: `${docName}.md`,
      },
    ]);
    expect(urls.some((url) => url.includes('/api/document'))).toBe(false);
  });

  test('a local window that has not published its brain id reads the local brain', async () => {
    setBrowserBrainId(null);
    const { requests } = countingFetch();
    await loadDocContent(uniqueDoc());
    expect(requests.map((request) => request.brainId)).toEqual(['local']);
  });

  test('a cloud tab without a brain id makes no request, shows no excerpt and logs it once', async () => {
    setBrowserBrainId(null);
    vi.stubGlobal('window', { location: new URL('http://cloud.example/acme/handbook/') });
    initializeBrainScope(brainScopeFromPath('/acme/handbook/'));
    const { urls } = countingFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(loadDocContent(uniqueDoc())).resolves.toBe(null);
    await expect(loadDocContent(uniqueDoc())).resolves.toBe(null);
    expect(urls).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ event: 'brain-api-unavailable', reason: 'no-project-id' }),
    );
  });

  test('a cloud tab reads through its brain path', async () => {
    vi.stubGlobal('window', { location: new URL('http://cloud.example/acme/handbook/') });
    initializeBrainScope(brainScopeFromPath('/acme/handbook/'));
    const { urls } = countingFetch();
    const docName = uniqueDoc();
    await loadDocContent(docName);
    expect(urls.map((url) => new URL(url).pathname)).toEqual([
      `/acme/handbook/v1/brains/${BRAIN_ID}/documents/content`,
    ]);
  });

  test('a Desktop local window without a brain id reads the local brain at its API origin', async () => {
    desktopLocalWindow();
    const { urls } = countingFetch();
    await loadDocContent(uniqueDoc());
    expect(urls.map((url) => `${new URL(url).origin}${new URL(url).pathname}`)).toEqual([
      `http://127.0.0.1:3210/v1/brains/${LOCAL_BRAIN_ID}/documents/content`,
    ]);
  });

  test("a Desktop cloud window reads its Cloud brain through the desktop app's endpoint, naming the brain's account", async () => {
    const endpoint = desktopWindow();
    endpoint.answerCloud('brains.documents.content.lookup', () =>
      documentContent('x.md', 'cloud body'),
    );
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId: parseCloudBrainId(CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
      },
      name: 'Atlas',
    });
    const { urls } = countingFetch();

    await expect(loadDocContent(uniqueDoc())).resolves.toBe('cloud body');

    expect(
      endpoint.requests.map((request) => [
        request.url.pathname,
        request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      ]),
    ).toEqual([[`/v1/brains/${CLOUD_BRAIN_ID}/documents/content`, 'account-a']]);
    expect(urls).toEqual([]);
  });

  test('the read goes through the window brain API sender, like the legacy route did', async () => {
    countingFetch();
    const sent: Array<{ scope: string; path: string }> = [];
    routePublicApiRequests(window, (scope, url, init) => {
      sent.push({ scope, path: new URL(String(url)).pathname });
      return fetch(url, init);
    });
    await loadDocContent(uniqueDoc());
    expect(sent).toEqual([{ scope: 'project', path: `/v1/brains/${BRAIN_ID}/documents/content` }]);
  });

  test('a link to a symlink alias previews the alias name the page list resolves it to', async () => {
    const alias = `${uniqueDoc()}-alias`;
    const canonical = uniqueDoc();
    const intent = resolveLinkTargetIntent(alias, { pages: new Set([canonical, alias]) });
    expect(intent).toMatchObject({ kind: 'navigate', displayState: 'resolved' });
    const previewDocName = intent.kind === 'navigate' ? intent.hashDocName : null;
    expect(previewDocName).toBe(alias);
    countingFetch();
    await expect(loadDocContent(alias)).resolves.toBe(`body of ${alias}`);
  });

  test('a newer server answer still previews the text it carries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({ ...documentContent('x.md', 'newer body'), archived: ['soon'] }),
        ),
      ),
    );
    await expect(loadDocContent(uniqueDoc())).resolves.toBe('newer body');
  });
});

describe('loadDocContent: failures keep the preview without an excerpt', () => {
  const failures: Array<[string, () => Promise<Response>, string, number | string]> = [
    [
      'a missing document',
      () =>
        Promise.resolve(
          jsonResponse({ defined: true, code: 'NOT_FOUND', message: 'Document not found' }, 404),
        ),
      'not-found',
      404,
    ],
    [
      'an auth failure',
      () =>
        Promise.resolve(
          jsonResponse({ defined: true, code: 'UNAUTHORIZED', message: 'Sign in' }, 401),
        ),
      'unauthorized',
      401,
    ],
    [
      'a gateway outage page',
      () => Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 })),
      'network',
      502,
    ],
    [
      'an unreachable server',
      () => Promise.reject(new TypeError('fetch failed')),
      'network',
      'fetch failed',
    ],
  ];

  test.each([
    ['text that is not a string', documentContent('x.md', 42)],
    ['no text at all', documentContent('x.md', undefined)],
  ])(
    'an answer with %s is reported as an answer this build cannot read and is retried next time',
    async (_label, answer) => {
      const { attempts } = failingFetch(() => Promise.resolve(jsonResponse(answer)));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const docName = uniqueDoc();
      await expect(loadDocContent(docName)).resolves.toBe(null);
      await expect(loadDocContent(docName)).resolves.toBe(null);
      expect(attempts).toEqual([docName, docName]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        '[link-preview] public API response this build cannot read',
        {
          procedure: 'brains.documents.content.lookup',
          status: null,
          fields: ['content'],
        },
      );
    },
  );

  test.each(failures)(
    '%s resolves to null, warns, and is retried next time',
    async (_label, failure, kind, detail) => {
      const { attempts } = failingFetch(failure);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const docName = uniqueDoc();
      await expect(loadDocContent(docName)).resolves.toBe(null);
      await expect(loadDocContent(docName)).resolves.toBe(null);
      expect(attempts).toEqual([docName, docName]);
      expect(warn).toHaveBeenCalledWith('[link-preview] internal doc read failed:', kind, detail);
    },
  );

  test.each([
    [
      'its web app shell',
      () =>
        Promise.resolve(
          new Response('<!doctype html><div id="root"></div>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        ),
      200,
    ],
    [
      'its own not-found problem',
      () =>
        Promise.resolve(
          new Response(
            JSON.stringify({ type: 'urn:ok:error:not-found', title: 'Not found.', status: 404 }),
            { status: 404, headers: { 'content-type': 'application/problem+json' } },
          ),
        ),
      404,
    ],
  ])(
    'a local server without the /v1 brain routes that answers with %s is reported as needing a restart',
    async (_label, failure, status) => {
      desktopLocalWindow();
      const { attempts } = failingFetch(failure);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const reported = vi.fn();
      const stop = onServerWithoutBrainApi(reported);
      const docName = uniqueDoc();

      await expect(loadDocContent(docName)).resolves.toBe(null);
      await expect(loadDocContent(docName)).resolves.toBe(null);
      stop();

      expect(attempts).toEqual([docName, docName]);
      expect(reported).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          event: 'brain-api-server-outdated',
          procedure: 'brains.documents.content.lookup',
          source: 'gateway',
          status,
        }),
      );
    },
  );

  test.each([500, 502, 503, 429, 401, 403])(
    'a local server answering with a %i page is an ordinary failure, not an outdated server',
    async (status) => {
      desktopLocalWindow();
      failingFetch(() =>
        Promise.resolve(
          new Response('<!doctype html><title>page</title>', {
            status,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        ),
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const reported = vi.fn();
      const stop = onServerWithoutBrainApi(reported);

      await expect(loadDocContent(uniqueDoc())).resolves.toBe(null);
      stop();

      expect(reported).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[link-preview] internal doc read failed:',
        expect.any(String),
        status,
      );
    },
  );

  test('an aborted read resolves to null without a warning', async () => {
    failingFetch(() => Promise.reject(new DOMException('aborted', 'AbortError')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(loadDocContent(uniqueDoc())).resolves.toBe(null);
    expect(warn).not.toHaveBeenCalled();
  });
});

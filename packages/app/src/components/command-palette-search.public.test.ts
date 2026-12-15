import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  createPublicApiClient,
  type PublicApiClient,
  type PublicApiClientOptions,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';

const mocked = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectBrainPublicApi: mocked.connect,
}));

import { fetchBrainSearchEntries } from './command-palette-search.ts';

afterEach(() => {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function searchClient() {
  const search = vi.fn().mockResolvedValue({
    items: [{ kind: 'document', path: 'notes/note.md', title: 'Note' }],
  });
  mocked.connect.mockResolvedValue({ brains: { search } } as unknown as PublicApiClient);
  return search;
}

test('a browser window on a folder server searches through the public client without a search source', async () => {
  setBrowserBrainId('project-1');
  const search = searchClient();
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  const result = await fetchBrainSearchEntries('note', { signal });
  expect(result.entries.map(({ path, name }) => ({ path, name }))).toEqual([
    { path: 'notes/note.md', name: 'note.md' },
  ]);
  expect(search).toHaveBeenCalledWith(
    expect.objectContaining({ brainId: 'project-1', query: 'note' }),
    { signal },
  );
  expect(search.mock.calls[0]?.[0]).not.toHaveProperty('source');
  expect(mocked.connect).toHaveBeenCalledWith({ validation: 'except-outputs' });
  expect(fetcher).not.toHaveBeenCalled();
});

test('a Desktop cloud window searches its cloud project by its brain id', async () => {
  const brainId = 'abcdef01-2345-4234-8234-123456789012';
  vi.stubGlobal('window', {
    location: { origin: 'file://', pathname: '/index.html' },
    okDesktop: {},
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'wsp_atlas',
      brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Atlas',
  });
  const search = searchClient();
  await fetchBrainSearchEntries('note');
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ brainId }), expect.anything());
});

test('a cloud tab without a brain id never reaches the legacy search route', async () => {
  vi.stubGlobal('window', {
    location: { origin: 'https://cloud.example', pathname: '/projects/p1/notes' },
  });
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(fetchBrainSearchEntries('note')).rejects.toBeInstanceOf(BrainApiUnavailableError);
  expect(mocked.connect).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

test('search fails as having no client instead of falling back when no brain client is available', async () => {
  setBrowserBrainId('project-1');
  mocked.connect.mockResolvedValue(undefined);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(fetchBrainSearchEntries('note')).rejects.toMatchObject({
    name: 'ProjectApiUnavailableError',
    reason: 'no-client',
  });
  expect(fetcher).not.toHaveBeenCalled();
});

test('the cloud command palette keeps the results it knows when a newer server adds a result kind', async () => {
  setBrowserBrainId('project-1');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.connect.mockImplementation(async (options: Pick<PublicApiClientOptions, 'validation'>) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      ...options,
      origin: 'https://project.example',
      fetch: async () =>
        Response.json({
          items: [
            { kind: 'document', path: 'notes/note.md', title: 'Note' },
            { kind: 'image', path: 'notes/photo.png', title: 'Photo' },
          ],
        }),
    }),
  );

  const result = await fetchBrainSearchEntries('note');

  expect(result.entries.map((entry) => entry.path)).toEqual(['notes/note.md']);
  warn.mockRestore();
});

test.each([
  ['an object without an items list', {}],
  ['a JSON array', []],
  ['an items value that is not a list', { items: 'none' }],
  ['the results list of an older answer', { results: [] }],
])(
  'a cloud search answered with %s fails and logs once instead of showing no results',
  async (_name, answer) => {
    setBrowserBrainId('project-1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const search = vi.fn().mockResolvedValue(answer);
    mocked.connect.mockResolvedValue({ brains: { search } } as unknown as PublicApiClient);

    await expect(fetchBrainSearchEntries('note')).rejects.toThrow();

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[search] public API response this build cannot read',
      { procedure: 'brains.search', status: null, fields: ['items'] },
    );
    warn.mockRestore();
  },
);

test.each([
  ['an object without an items list', {}],
  ['a JSON array', []],
])(
  'a local search answered with %s fails and logs once instead of showing no results',
  async (_name, answer) => {
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:5173', pathname: '/', protocol: 'http:' },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const requested: string[] = [];
    mocked.connect.mockImplementation(async (options: Pick<PublicApiClientOptions, 'validation'>) =>
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        ...options,
        origin: 'http://127.0.0.1:5173',
        fetch: async (url) => {
          requested.push(String(url));
          return Response.json(answer);
        },
      }),
    );

    await expect(fetchBrainSearchEntries('note')).rejects.toThrow(
      'The search answer did not carry an items list.',
    );

    expect(requested).toEqual(['http://127.0.0.1:5173/v1/brains/local/search']);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[search] public API response this build cannot read',
      { procedure: 'brains.search', status: null, fields: ['items'] },
    );
    warn.mockRestore();
  },
);

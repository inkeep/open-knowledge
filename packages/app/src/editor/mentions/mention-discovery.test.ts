import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import {
  __resetMentionDirectoryForTests,
  currentMentionScope,
  filterMentionSuggestions,
  getCachedMentionPages,
  getCachedMentionPeople,
  getCachedMentionPerson,
  loadMentionPeople,
  MENTION_PEOPLE_REVALIDATE_MS,
  mentionPeopleAvailable,
} from './mention-discovery';

const ANOTHER_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const CACHED_PEOPLE_A_ID = '0a0b0c0d-0000-4000-8000-000000000002';
const CACHED_PEOPLE_B_ID = '0a0b0c0d-0000-4000-8000-000000000003';
const DISPLAY_CACHE_A_ID = '0a0b0c0d-0000-4000-8000-000000000004';
const DISPLAY_CACHE_B_ID = '0a0b0c0d-0000-4000-8000-000000000005';
const LONG_SESSION_ID = '0a0b0c0d-0000-4000-8000-000000000006';
const OVERLOADED_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000007';
const PREVIOUS_BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000008';
const PREVIOUS_BRAIN_B_ID = '0a0b0c0d-0000-4000-8000-000000000009';
const BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000010';
const REFUSED_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000011';

const people = Array.from({ length: 12 }, (_, index) => ({
  userId: `0000000000${index}`,
  displayName: `Alex ${index}`,
  email: null,
  mentionToken: `<@0000000000${index}>`,
}));
const pages = [{ documentPath: 'alex', title: 'Alex' }];

function directory(): Response {
  return Response.json({
    candidates: people,
    people: people.map(({ userId, displayName }) => ({ userId, displayName, removed: false })),
    peopleComplete: false,
  });
}

function mentionPage(items: typeof people, nextCursor: string | null): Response {
  return Response.json({
    items,
    nextCursor,
    people: items.map(({ userId, displayName }) => ({ userId, displayName, removed: false })),
    peopleComplete: true,
  });
}

function browserTab(pathname = '/'): void {
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:4000', pathname, protocol: 'http:' },
  });
}

function unavailable(status: number, retryAfter?: string): Response {
  return new Response(JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'busy' }), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
    },
  });
}

function cloudBrainTab(): void {
  browserTab();
  setCommentsAvailable(true);
}

afterEach(() => {
  __resetPageListCacheForTests();
  __resetMentionDirectoryForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setCommentsAvailable(false);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

describe('mention discovery', () => {
  test('brains cached titles, extensions, assets and visible non-Markdown files losslessly', () => {
    setPageListCache({
      scope: currentMentionScope(),
      pages: new Set(['plan.mdx', 'pending-metadata.md']),
      folderPaths: new Set(['notes']),
      pagesBySlug: new Map(),
      pageTitles: new Map([['plan.mdx', 'Project plan']]),
      pageExtensions: new Map([['plan.mdx', '.mdx']]),
      assetPaths: new Set(['.assets/image.png']),
      filePaths: new Set(['notes/chart.mmd', '.ok/config.yml']),
    });
    expect(getCachedMentionPages()).toEqual([
      { kind: 'page', documentPath: 'plan.mdx', title: 'Project plan' },
      { kind: 'asset', documentPath: '/.assets/image.png', title: 'image.png' },
      { kind: 'asset', documentPath: '/notes/chart.mmd', title: 'chart.mmd' },
    ]);
    setBrowserBrainId(ANOTHER_BRAIN_ID);
    expect(getCachedMentionPages()).toBeNull();
  });

  test('cached people are exposed only within their resolved project scope', async () => {
    cloudBrainTab();
    setBrowserBrainId(CACHED_PEOPLE_A_ID);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => directory()),
    );
    await loadMentionPeople();
    expect(getCachedMentionPeople()).toEqual(people);
    setBrowserBrainId(CACHED_PEOPLE_B_ID);
    expect(getCachedMentionPeople()).toEqual([]);
  });
  test('uses the Cloud comments capability before browser brain identity is available', () => {
    expect(mentionPeopleAvailable()).toBe(false);
    setCommentsAvailable(true);
    expect(mentionPeopleAvailable()).toBe(true);
  });

  test('a browser on a cloud brain offers people once its config names the comments service', () => {
    browserTab('/projects/12345678-1234-4234-8234-123456789012/');
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    expect(mentionPeopleAvailable()).toBe(false);
    setCommentsAvailable(true);
    expect(mentionPeopleAvailable()).toBe(true);
  });

  test('a local brain that keeps its comments in files never asks for people', async () => {
    browserTab();
    const fetchMock = vi.fn(async () => directory());
    vi.stubGlobal('fetch', fetchMock);
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');

    expect(mentionPeopleAvailable()).toBe(false);
    expect(await loadMentionPeople()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a desktop cloud window offers people from the start', () => {
    vi.stubGlobal('window', { okDesktop: {} });
    enterBrain({
      brain: {
        host: 'cloud',
        account: {
          server:
            parseCloudServer('https://ok.example.com') ?? expect.unreachable('the server parses'),
          accountId: 'account-a',
        },
        workspaceId: 'wsp_atlas',
        brainId:
          parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
          expect.unreachable('the brain id parses'),
      },
      name: 'Atlas',
    });
    expect(mentionPeopleAvailable()).toBe(true);
  });

  test('keeps a matching file visible when many people match', () => {
    const results = filterMentionSuggestions(pages, people, 'alex');
    expect(results).toHaveLength(8);
    expect(results.filter((item) => item.kind === 'file')).toEqual([
      { kind: 'file', page: pages[0] },
    ]);
    expect(results[0].kind).toBe('person');
  });

  test('uses spare slots for files and excludes folders', () => {
    const files = Array.from({ length: 9 }, (_, index) => ({
      documentPath: `notes/${index}`,
      title: `Note ${index}`,
    }));
    const results = filterMentionSuggestions(
      [...files, { kind: 'folder', documentPath: 'notes', title: 'Notes' }],
      [],
      '',
    );
    expect(results).toHaveLength(8);
    expect(results.every((item) => item.kind === 'file' && item.page.kind !== 'folder')).toBe(true);
  });

  test('loads every local mention page and keeps names that cannot be mentioned', async () => {
    cloudBrainTab();
    setBrowserBrainId(BRAIN_A_ID);
    const removed = { userId: 'usr_8gone0000001', displayName: 'Jane', removed: true };
    const names = people.map(({ userId, displayName }) => ({
      userId,
      displayName,
      removed: false,
    }));
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      const query = new URL(url).search;
      requests.push(query);
      const first = query === '';
      return Response.json({
        items: first ? people.slice(0, 6) : people.slice(6),
        nextCursor: first ? 'remaining' : null,
        people: first ? [...names.slice(0, 6), removed] : names.slice(6),
        peopleComplete: true,
      });
    });
    expect(await loadMentionPeople()).toEqual(people);
    expect(requests).toEqual(['', '?cursor=remaining&limit=100']);
    expect(getCachedMentionPerson(removed.userId)).toEqual(removed);
    expect(getCachedMentionPerson(names[11].userId)).toEqual(names[11]);
  });

  test('restarts from page one and discards earlier results after a stale mention cursor', async () => {
    cloudBrainTab();
    setBrowserBrainId(BRAIN_A_ID);
    const queries: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      queries.push(new URL(url).search);
      if (queries.length === 1) return mentionPage([people[0]], 'old');
      if (queries.length === 2) return publicApiError(409, 'CURSOR_STALE', 'Cursor stale');
      return mentionPage([people[1]], null);
    });

    expect(await loadMentionPeople()).toEqual([people[1]]);
    expect(queries).toEqual(['', '?cursor=old&limit=100', '']);
    expect(getCachedMentionPerson(people[0].userId)).toBeUndefined();
  });

  test('stops after one restart if the next mention cursor is also stale', async () => {
    cloudBrainTab();
    setBrowserBrainId(BRAIN_A_ID);
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(mentionPage([people[0]], 'old'))
      .mockResolvedValueOnce(publicApiError(409, 'CURSOR_STALE', 'Cursor stale'))
      .mockResolvedValueOnce(mentionPage([people[1]], 'new'))
      .mockResolvedValueOnce(publicApiError(409, 'CURSOR_STALE', 'Cursor stale'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(loadMentionPeople()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(getCachedMentionPeople()).toEqual([]);
  });

  test('keeps the cached directory when a later page of a refresh fails', async () => {
    cloudBrainTab();
    setBrowserBrainId(BRAIN_A_ID);
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(directory())
      .mockResolvedValueOnce(mentionPage([people[0]], 'remaining'))
      .mockResolvedValueOnce(unavailable(503, '30'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await loadMentionPeople()).toEqual(people);
    await expect(loadMentionPeople({ revalidate: true })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getCachedMentionPeople()).toEqual(people);
  });

  test('shows a person renamed across pages once, under their latest name', async () => {
    cloudBrainTab();
    setBrowserBrainId(BRAIN_A_ID);
    const renamed = { ...people[0], displayName: 'Zoe' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(mentionPage([people[0]], 'more'))
        .mockResolvedValueOnce(mentionPage([people[1], renamed], null)),
    );
    expect(await loadMentionPeople()).toEqual([people[1], renamed]);
    expect(getCachedMentionPerson(renamed.userId)?.displayName).toBe('Zoe');
  });

  test('does not deliver people from a previous brain', async () => {
    cloudBrainTab();
    let release: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        release = resolve;
        return promise;
      }),
    );
    setBrowserBrainId(PREVIOUS_BRAIN_A_ID);
    const result = loadMentionPeople();
    await vi.waitFor(() => expect(release).toBeDefined());
    setBrowserBrainId(PREVIOUS_BRAIN_B_ID);
    release?.(directory());
    expect(await result).toEqual([]);
  });

  test('deduplicates in-flight directory reads and reuses a completed read for the revalidation window', async () => {
    cloudBrainTab();
    const fetchMock = vi.fn(async () => directory());
    vi.stubGlobal('fetch', fetchMock);
    setBrowserBrainId(BRAIN_A_ID);
    const [first, second] = await Promise.all([loadMentionPeople(), loadMentionPeople()]);
    expect(first).toEqual(people);
    expect(second).toEqual(people);
    expect(await loadMentionPeople()).toEqual(people);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + MENTION_PEOPLE_REVALIDATE_MS);
    expect(await loadMentionPeople()).toEqual(people);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await loadMentionPeople({ revalidate: true })).toEqual(people);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('retries one overloaded people read after the server-provided delay', async () => {
    cloudBrainTab();
    setBrowserBrainId(OVERLOADED_BRAIN_ID);
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(unavailable(503, '0'))
      .mockResolvedValueOnce(directory());
    vi.stubGlobal('fetch', fetchMock);

    expect(await loadMentionPeople()).toEqual(people);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('stops after one retry and does not retry refusals or long server pauses', async () => {
    cloudBrainTab();
    setBrowserBrainId(REFUSED_BRAIN_ID);
    const fetchMock = vi.fn(async () => unavailable(429, '0'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadMentionPeople()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => unavailable(503, '30'));
    await expect(loadMentionPeople()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => new Response('{}', { status: 403 }));
    await expect(loadMentionPeople()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('keeps the people list in memory however long the window stays open', async () => {
    cloudBrainTab();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => directory()),
    );
    setBrowserBrainId(LONG_SESSION_ID);
    vi.useFakeTimers();
    try {
      await loadMentionPeople();
      vi.advanceTimersByTime(60 * 60_000);
      expect(getCachedMentionPeople()).toEqual(people);
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps the last resolved display name only within the current brain', async () => {
    cloudBrainTab();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => directory()),
    );
    setBrowserBrainId(DISPLAY_CACHE_A_ID);
    expect(getCachedMentionPerson(people[0].userId)).toBeUndefined();
    await loadMentionPeople();
    expect(getCachedMentionPerson(people[0].userId)).toEqual({
      userId: people[0].userId,
      displayName: people[0].displayName,
      removed: false,
    });
    setBrowserBrainId(DISPLAY_CACHE_B_ID);
    expect(getCachedMentionPerson(people[0].userId)).toBeUndefined();
  });
});

import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { dismissDocNotice, fetchDocNotices } from './use-doc-notices';

const connectLocalApi = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/lib/local-api-client', () => ({ connectLocalApi }));

afterEach(() => {
  connectLocalApi.mockClear();
  vi.restoreAllMocks();
});

describe('document notices without a local server', () => {
  test('there are no notices to show, and no failure is reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(fetchDocNotices()).resolves.toEqual([]);

    expect(connectLocalApi).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a dismissal removes nothing, and no failure is reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(dismissDocNotice('notes.md', 'n-1')).resolves.toBe(false);

    expect(connectLocalApi).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

function localServerAnswering(answer: object) {
  connectLocalApi.mockImplementationOnce((async (options: LocalApiClientOptions) =>
    createLocalApiClient({
      ...options,
      origin: 'http://127.0.0.1:5173',
      fetch: async () => Response.json(answer),
    })) as never);
}

describe('document notices from a local server', () => {
  const common = {
    path: 'notes.md',
    file: 'notes.md',
    createdAt: '2026-12-01T08:00:00.000Z',
    lastAt: '2026-12-01T08:00:00.000Z',
    events: 1,
  };
  const kept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 };
  const current = [
    { ...common, id: 'n-1', kind: 'save_held', cause: 'keeps_changing' },
    {
      ...common,
      id: 'n-2',
      kind: 'moved_to_backup',
      side: 'theirs',
      reason: 'outside_settings_invalid',
      backup: '~/backups/notes.md',
    },
    { ...common, id: 'n-3', kind: 'both_kept', kept },
  ];

  test.each([true, false])('a dismissal returns the server result %s', async (dismissed) => {
    localServerAnswering({ dismissed });

    await expect(dismissDocNotice('guides/intro.mdx', 'n-1')).resolves.toBe(dismissed);
    expect(connectLocalApi).toHaveBeenCalledTimes(1);
  });

  test('are shown as the server lists them', async () => {
    localServerAnswering({ items: current, nextCursor: null });

    await expect(fetchDocNotices()).resolves.toEqual(current);
  });
});

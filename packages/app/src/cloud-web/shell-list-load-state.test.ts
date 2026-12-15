import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, test } from 'vitest';
import {
  deriveShellListLoad,
  type ShellListLoad,
  type ShellListRead,
} from './shell-list-load-state';

const READ: ShellListRead<readonly string[]> = {
  data: undefined,
  status: 'pending',
  errorUpdatedAt: 0,
  isFetching: true,
};

describe('deriveShellListLoad', () => {
  const rows: readonly [
    string,
    ShellListRead<readonly string[]>,
    ShellListLoad<readonly string[]>,
  ][] = [
    ['the first read is under way', READ, { kind: 'loading' }],
    [
      'the first read is waiting for the network',
      { ...READ, isFetching: false },
      { kind: 'loading' },
    ],
    [
      'the read failed and nothing is shown yet',
      { ...READ, status: 'error', errorUpdatedAt: 1, isFetching: false },
      { kind: 'failed' },
    ],
    ['a retry after a failure is under way', { ...READ, errorUpdatedAt: 1 }, { kind: 'retrying' }],
    [
      'the list arrived',
      { ...READ, data: ['acme'], status: 'success', isFetching: false },
      { kind: 'ready', data: ['acme'], refreshing: false },
    ],
    [
      'an empty list is still a list',
      { ...READ, data: [], status: 'success', isFetching: false },
      { kind: 'ready', data: [], refreshing: false },
    ],
    [
      'a shown list is being read again',
      { ...READ, data: ['acme'], status: 'success' },
      { kind: 'ready', data: ['acme'], refreshing: true },
    ],
    [
      'a shown list whose refresh failed keeps showing',
      { ...READ, data: ['acme'], status: 'error', errorUpdatedAt: 1, isFetching: false },
      { kind: 'ready', data: ['acme'], refreshing: false },
    ],
  ];
  test.each(rows)('%s', (_name, read, load) => {
    expect(deriveShellListLoad(read)).toEqual(load);
  });
});

describe('a real query read through a failure and a retry', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  afterEach(() => client.clear());

  test('reads loading, then failed, then retrying while the retry runs, then ready', async () => {
    let answer: () => Promise<readonly string[]> = () => Promise.reject(new Error('offline'));
    const observer = new QueryObserver(client, {
      queryKey: ['shell-list-load'],
      queryFn: () => answer(),
    });
    const seen: ShellListLoad<readonly string[]>['kind'][] = [];
    const record = (read: ShellListRead<readonly string[]>) => {
      const kind = deriveShellListLoad(read).kind;
      if (seen.at(-1) !== kind) seen.push(kind);
    };
    record(observer.getCurrentResult());
    const unsubscribe = observer.subscribe(record);
    await expect.poll(() => seen.at(-1)).toBe('failed');

    answer = () => Promise.resolve(['acme']);
    await observer.refetch();
    unsubscribe();

    expect(seen).toEqual(['loading', 'failed', 'retrying', 'ready']);
  });
});

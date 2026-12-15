import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../brain-capabilities';
import { brainDirectoryScope } from '../brain-directory-scope';
import { bindSystemChannel } from '../system-channel-liveness';
import { fullGraphReadOptions } from './graph-reads';
import { queryClient } from './query-client';
import { DEVICE_ROOT } from './query-roots';
import {
  days,
  defineResource,
  invalidateChannelResources,
  loadResource,
  readResource,
} from './resource';

beforeEach(() => {
  localStorage.clear();
  setBrowserBrainId('project-a');
  bindBrowserBrainPrincipal({
    id: 'ada',
    display_name: 'ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
});

afterEach(() => {
  queryClient.clear();
  setBrowserBrainId(null);
  localStorage.clear();
  vi.unstubAllGlobals();
});

test('channel changes replace an in-flight native read without refreshing unrelated reads', async () => {
  const pending = Promise.withResolvers<string>();
  let firstSignal: AbortSignal | undefined;
  const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
    if (read.mock.calls.length === 1) {
      firstSignal = signal;
      return pending.promise;
    }
    return Promise.resolve('updated graph');
  });
  const unrelated = vi.fn(async () => 'tags');
  const graph = new QueryObserver(queryClient, {
    queryKey: ['native-graph'],
    queryFn: read,
    meta: { channels: ['graph', 'files'] },
  });
  const tags = new QueryObserver(queryClient, {
    queryKey: ['native-tags'],
    queryFn: unrelated,
    meta: { channels: ['tags'] },
  });
  const unsubscribeGraph = graph.subscribe(() => {});
  const unsubscribeTags = tags.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    invalidateChannelResources(['graph']);
    await vi.waitFor(() => expect(graph.getCurrentResult().data).toBe('updated graph'));
    expect(firstSignal?.aborted).toBe(true);
    pending.resolve('stale graph');
    await pending.promise;
    expect(graph.getCurrentResult().data).toBe('updated graph');
    expect(unrelated).toHaveBeenCalledTimes(1);
    invalidateChannelResources(['files']);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  } finally {
    pending.resolve('stale graph');
    unsubscribeGraph();
    unsubscribeTags();
  }
});

function graphReadFixture(transientFailures = 0) {
  const brainId = '0195ca00-0000-7000-8000-000000000001';
  setBrowserBrainId(brainId);
  const read = vi.fn(async () => {
    if (transientFailures-- > 0) {
      return Response.json(
        { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Temporarily unavailable' },
        { status: 503 },
      );
    }
    return Response.json({ nodes: [], links: [], truncated: false });
  });
  vi.stubGlobal('fetch', (input: RequestInfo | URL) =>
    brainApiRoute(input) === 'links/graph'
      ? read()
      : Promise.resolve(new Response(null, { status: 404 })),
  );
  return {
    read,
    options: fullGraphReadOptions({
      root: [DEVICE_ROOT, 'no-brain'],
      brainId,
      directoryScope: brainDirectoryScope(),
    }),
  };
}

test('the full graph read skips window returns until its connection changes', async () => {
  let connected = true;
  const channel = bindSystemChannel(() => connected);
  channel.live();
  const { read, options } = graphReadFixture();
  const observer = new QueryObserver(queryClient, {
    ...options,
    staleTime: 0,
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    await vi.waitFor(() =>
      expect(observer.getCurrentResult().data).toEqual({ nodes: [], links: [], truncated: false }),
    );
    queryClient.getQueryCache().onFocus();
    await vi.waitFor(() => expect(queryClient.isFetching({ queryKey: options.queryKey })).toBe(0));
    expect(read).toHaveBeenCalledTimes(1);
    connected = false;
    queryClient.getQueryCache().onFocus();
    await vi.waitFor(() => expect(queryClient.isFetching({ queryKey: options.queryKey })).toBe(0));
    expect(read).toHaveBeenCalledTimes(1);
    queryClient.setQueryData(options.queryKey, (previous) => previous, { updatedAt: 0 });
    connected = true;
    channel.live();
    queryClient.getQueryCache().onFocus();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  } finally {
    unsubscribe();
    channel.release();
  }
});

test.each([1, 3])(
  'the full graph read retries at most once with %i transient failures',
  async (failures) => {
    const { read, options } = graphReadFixture(failures);
    const observer = new QueryObserver(queryClient, { ...options, retryDelay: 0 });
    const unsubscribe = observer.subscribe(() => {});
    try {
      if (failures === 1) {
        await vi.waitFor(() =>
          expect(observer.getCurrentResult().data).toEqual({
            nodes: [],
            links: [],
            truncated: false,
          }),
        );
      } else {
        await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
      }
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  },
);

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '66666666-7777-4888-9999-aaaaaaaaaaaa';

const localNotes = defineResource<string[]>({
  name: 'local-notes',
  version: 1,
  scope: 'project',
  fetch: async () => ['plan'],
  persist: { maxAge: days(7), schema: z.array(z.string()) },
});

function openLocalWebUi(brainId: string): void {
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: 'local-user',
    display_name: 'local-user',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

test('on the local web UI a cached value is kept under the brain its server named, with nothing installed', async () => {
  openLocalWebUi(LOCAL_BRAIN);
  expect(await loadResource(localNotes, {})).toEqual(['plan']);
  expect(Object.keys(localStorage)).toEqual([`ok@local/${LOCAL_BRAIN}:cache-v1:local-notes:1`]);
  queryClient.clear();

  openLocalWebUi(OTHER_LOCAL_BRAIN);
  expect(readResource(localNotes)).toBeUndefined();
  openLocalWebUi(LOCAL_BRAIN);
  expect(readResource(localNotes)).toEqual(['plan']);
});

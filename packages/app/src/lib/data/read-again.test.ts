import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { readAgain } from './read-again';

const KEY = ['brain', 'settings'] as const;

function serverHoldingRead(initial: number, held = 1) {
  let current = initial;
  let reads = 0;
  const heldAnswer = Promise.withResolvers<void>();
  return {
    change(value: number) {
      current = value;
    },
    read(): Promise<number> {
      reads += 1;
      const sent = current;
      if (reads !== held) return Promise.resolve(sent);
      return heldAnswer.promise.then(() => sent);
    },
    answerHeldRead() {
      heldAnswer.resolve();
    },
    failHeldRead() {
      heldAnswer.reject(new Error('The held read could not be sent.'));
    },
    reads: () => reads,
  };
}

function show(client: QueryClient, read: () => Promise<number>) {
  const answers: unknown[] = [];
  const stopRecording = client.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'success')
      answers.push(event.action.data);
  });
  const stopShowing = new QueryObserver(client, {
    queryKey: KEY,
    queryFn: read,
    retry: false,
  }).subscribe(() => {});
  return {
    answers,
    stop() {
      stopShowing();
      stopRecording();
    },
  };
}

describe('readAgain', () => {
  it('reads a shown query again once a first load that a signal interrupted has answered', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1);
    const shown = show(client, server.read);

    server.change(2);
    const signalled = readAgain(client, { queryKey: KEY });
    server.answerHeldRead();
    await signalled;

    expect(shown.answers).toEqual([1, 2]);
    expect(client.getQueryData(KEY)).toBe(2);
    shown.stop();
  });

  it('reads a shown query again when its interrupted first load failed', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1);
    const shown = show(client, server.read);

    server.change(2);
    const signalled = readAgain(client, { queryKey: KEY });
    server.failHeldRead();
    await signalled;

    expect(shown.answers).toEqual([2]);
    expect(client.getQueryData(KEY)).toBe(2);
    shown.stop();
  });

  it('lets a read awaiting the first load finish, and serves the newer value to the next read', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1);
    const options = { queryKey: KEY, queryFn: server.read, staleTime: Number.POSITIVE_INFINITY };

    const loading = client.query(options);
    server.change(2);
    const signalled = readAgain(client, { queryKey: KEY });
    server.answerHeldRead();

    await expect(loading).resolves.toBe(1);
    await signalled;
    await expect(client.query(options)).resolves.toBe(2);
  });

  it('serves the newer value to the next read when a signal interrupts a refetch nothing shows', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1, 2);
    const options = { queryKey: KEY, queryFn: server.read, staleTime: Number.POSITIVE_INFINITY };
    await expect(client.query(options)).resolves.toBe(1);

    const refetching = client.query({ ...options, staleTime: 0 });
    server.change(2);
    const signalled = readAgain(client, { queryKey: KEY });
    server.answerHeldRead();

    await expect(refetching).resolves.toBe(1);
    await signalled;
    await expect(client.query(options)).resolves.toBe(2);
  });

  it('reads a shown query once more, not twice, when a signal interrupts its refetch', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1, 2);
    const shown = show(client, server.read);
    await expect.poll(() => client.getQueryData(KEY)).toBe(1);

    const refetching = client.refetchQueries({ queryKey: KEY });
    server.change(2);
    await readAgain(client, { queryKey: KEY });
    await refetching;

    expect(client.getQueryData(KEY)).toBe(2);
    expect(server.reads()).toBe(3);
    shown.stop();
  });

  it('stops waiting when the query is removed during its first load, and reads nothing more', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1);
    const loading = client.query({ queryKey: KEY, queryFn: server.read });

    const signalled = readAgain(client, { queryKey: KEY });
    client.removeQueries({ queryKey: KEY });

    await expect(loading).rejects.toThrow();
    await signalled;
    expect(server.reads()).toBe(1);
  });

  it('is needed at the installed query library: a plain invalidation during a first load is absorbed', async () => {
    const client = new QueryClient();
    const server = serverHoldingRead(1);
    const shown = show(client, server.read);

    server.change(2);
    const invalidated = client.invalidateQueries({ queryKey: KEY });
    server.answerHeldRead();
    await invalidated;

    expect(shown.answers).toEqual([1]);
    expect(server.reads()).toBe(1);
    shown.stop();
  });
});

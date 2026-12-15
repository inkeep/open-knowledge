import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cachedModelCandidates, useModelCandidates } from './model-candidates';

function model(value: string) {
  return {
    value,
    label: value,
    description: null,
    group: null,
    contextChoices: [],
    context: null,
    selectability: 'selectable',
    setPhase: 'any',
  };
}

const MODELS = ['gpt-a', 'gpt-b', 'gpt-c'].map(model);

let sent: URL[];
let failingCursors: Set<string>;
let unavailableCursors: Set<string>;
let heldCursor: { readonly cursor: string; readonly release: Promise<void> } | null;

beforeEach(() => {
  sent = [];
  failingCursors = new Set();
  unavailableCursors = new Set();
  heldCursor = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname !== '/v1/local/agents/models') return new Response(null, { status: 404 });
      sent.push(url);
      const cursor = url.searchParams.get('cursor');
      if (cursor !== null && heldCursor?.cursor === cursor) await heldCursor.release;
      if (cursor !== null && unavailableCursors.delete(cursor))
        return Response.json({
          agentId: url.searchParams.get('agent'),
          reason: 'unavailable',
          items: [],
          nextCursor: null,
        });
      if (cursor !== null && failingCursors.delete(cursor))
        return Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'busy' }, { status: 503 });
      const start = Number(url.searchParams.get('cursor') ?? '0');
      return Response.json({
        agentId: url.searchParams.get('agent'),
        reason: null,
        items: MODELS.slice(start, start + 2),
        nextCursor: start + 2 < MODELS.length ? String(start + 2) : null,
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('the model picker offers every model this computer’s agent lists, across pages', async () => {
  const { result } = renderHook(() => useModelCandidates('codex-local-paging'));

  await waitFor(() =>
    expect(result.current.map((candidate) => candidate.value)).toEqual(['gpt-a', 'gpt-b', 'gpt-c']),
  );
  expect(sent.map((url) => url.searchParams.get('cursor'))).toEqual([null, '2']);
  expect(sent.every((url) => url.searchParams.get('agent') === 'codex-local-paging')).toBe(true);
  expect(cachedModelCandidates('codex-local-paging').map((candidate) => candidate.value)).toEqual([
    'gpt-a',
    'gpt-b',
    'gpt-c',
  ]);
});

test('a later page that fails keeps the models already read, and the next use reads the list again', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  failingCursors = new Set(['2']);
  const first = renderHook(() => useModelCandidates('codex-local-interrupted'));

  await waitFor(() =>
    expect(first.result.current.map((candidate) => candidate.value)).toEqual(['gpt-a', 'gpt-b']),
  );
  first.unmount();

  const second = renderHook(() => useModelCandidates('codex-local-interrupted'));
  await waitFor(() =>
    expect(second.result.current.map((candidate) => candidate.value)).toEqual([
      'gpt-a',
      'gpt-b',
      'gpt-c',
    ]),
  );
  expect(sent.map((url) => url.searchParams.get('cursor'))).toEqual([null, '2', null, '2']);
});

test('a later page whose probe answers unavailable keeps the models already read, and the next use reads the list again', async () => {
  unavailableCursors = new Set(['2']);
  const first = renderHook(() => useModelCandidates('codex-local-unavailable'));

  await waitFor(() =>
    expect(first.result.current.map((candidate) => candidate.value)).toEqual(['gpt-a', 'gpt-b']),
  );
  first.unmount();

  const second = renderHook(() => useModelCandidates('codex-local-unavailable'));
  await waitFor(() =>
    expect(second.result.current.map((candidate) => candidate.value)).toEqual([
      'gpt-a',
      'gpt-b',
      'gpt-c',
    ]),
  );
});

test('closing the picker while a later page is read still leaves every model for the new chat settings', async () => {
  const release = Promise.withResolvers<void>();
  heldCursor = { cursor: '2', release: release.promise };
  const picker = renderHook(() => useModelCandidates('codex-local-closed'));
  await waitFor(() =>
    expect(sent.map((url) => url.searchParams.get('cursor'))).toEqual([null, '2']),
  );

  picker.unmount();
  release.resolve();

  await waitFor(() =>
    expect(cachedModelCandidates('codex-local-closed').map((candidate) => candidate.value)).toEqual(
      ['gpt-a', 'gpt-b', 'gpt-c'],
    ),
  );
});

test('a read again that a later page cuts short still leaves every model the whole read before it listed for the new chat settings', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = renderHook(() => useModelCandidates('codex-local-reread'));
  await waitFor(() =>
    expect(first.result.current.map((candidate) => candidate.value)).toEqual([
      'gpt-a',
      'gpt-b',
      'gpt-c',
    ]),
  );
  first.unmount();

  failingCursors = new Set(['2']);
  renderHook(() => useModelCandidates('codex-local-reread'));
  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ agentId: 'codex-local-reread' }),
    ),
  );

  expect(sent.map((url) => url.searchParams.get('cursor'))).toEqual([null, '2', null, '2']);
  expect(cachedModelCandidates('codex-local-reread').map((candidate) => candidate.value)).toEqual([
    'gpt-a',
    'gpt-b',
    'gpt-c',
  ]);
});

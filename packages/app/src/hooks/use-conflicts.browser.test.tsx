import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import {
  ConflictsProvider,
  ConflictsProviderMissingError,
  useConflicts,
  useDocConflict,
} from './use-conflicts';

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '66666666-6666-4666-8666-666666666666';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function stuck(path: string, overrides: Partial<CloudFolderStuckDoc> = {}): CloudFolderStuckDoc {
  return {
    incidentId: `incident-${path}`,
    documentPath: path,
    relPath: path,
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 0,
    since: Date.UTC(2026, 10, 4, 10, 0, 0),
    nextRetryAt: null,
    ...overrides,
  };
}

function folderState(entries: readonly CloudFolderStuckDoc[]): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Cloud notes',
    phase: entries.length > 0 ? 'needs-attention' : 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: entries,
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
  };
}

let emitFolderState: (state: CloudFolderState) => void = () => {};

function installCloudWindow(seed: Promise<CloudFolderState | null>): void {
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  emitFolderState = (state) => {
    for (const listener of listeners) listener({ projectUrl: BRAIN_URL, state });
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: () => seed,
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

function Probe() {
  const { conflicts, loading } = useConflicts();
  return (
    <>
      <span data-testid="files">{conflicts.map((c) => c.file).join(',')}</span>
      <span data-testid="entries">{JSON.stringify(conflicts)}</span>
      <span data-testid="loading">{loading ? 'yes' : 'no'}</span>
    </>
  );
}

let consumerRenders = 0;

function RenderCountProbe() {
  const { conflicts } = useConflicts();
  consumerRenders += 1;
  return <span data-testid="render-count-files">{conflicts.length}</span>;
}

function DocProbe({ documentPath, testId }: { documentPath: string | null; testId: string }) {
  const entry = useDocConflict(documentPath);
  return <span data-testid={testId}>{entry === null ? 'none' : entry.file}</span>;
}

function EntryEffectProbe({ documentPath, testId }: { documentPath: string; testId: string }) {
  const entry = useDocConflict(documentPath);
  const [effectRuns, setEffectRuns] = useState(0);
  useEffect(() => {
    if (entry === null) return;
    setEffectRuns((runs) => runs + 1);
  }, [entry]);
  return <span data-testid={testId}>{effectRuns}</span>;
}

async function settle() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
}

beforeEach(() => {
  consumerRenders = 0;
  _resetCloudFolderState();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  _resetCloudFolderState();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.restoreAllMocks();
});

describe('ConflictsProvider', () => {
  test('a window that is not a cloud folder lists no conflicts and is never loading', () => {
    render(
      <ConflictsProvider>
        <Probe />
        <DocProbe documentPath="docs/a.md" testId="a" />
      </ConflictsProvider>,
    );

    expect(screen.getByTestId('files').textContent).toBe('');
    expect(screen.getByTestId('loading').textContent).toBe('no');
    expect(screen.getByTestId('a').textContent).toBe('none');
  });

  test('a cloud folder lists only its stuck conflicts, each with its file, page and detection time', async () => {
    installCloudWindow(
      Promise.resolve(
        folderState([
          stuck('docs/a.md'),
          stuck('docs/stalled.md', { reason: 'internal', owner: 'system', shape: null }),
          stuck('docs/b.md', { since: Date.UTC(2026, 10, 4, 10, 1, 0) }),
        ]),
      ),
    );

    render(
      <ConflictsProvider>
        <Probe />
      </ConflictsProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('loading').textContent).toBe('no'));
    expect(JSON.parse(screen.getByTestId('entries').textContent ?? '[]')).toEqual([
      {
        file: 'docs/a.md',
        detectedAt: '2026-11-04T10:00:00.000Z',
        conflict: 'reconcile',
        documentPath: 'docs/a.md',
      },
      {
        file: 'docs/b.md',
        detectedAt: '2026-11-04T10:01:00.000Z',
        conflict: 'reconcile',
        documentPath: 'docs/b.md',
      },
    ]);
  });

  test('folder states that keep the same conflicts leave consumers un-re-rendered', async () => {
    installCloudWindow(Promise.resolve(folderState([stuck('docs/a.md')])));
    render(
      <ConflictsProvider>
        <RenderCountProbe />
      </ConflictsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('render-count-files').textContent).toBe('1'));
    await settle();
    const rendersAtFirstSnapshot = consumerRenders;

    act(() => emitFolderState(folderState([stuck('docs/a.md')])));
    await settle();
    act(() => emitFolderState(folderState([stuck('docs/a.md')])));
    await settle();

    expect(consumerRenders).toBe(rendersAtFirstSnapshot);
    expect(screen.getByTestId('render-count-files').textContent).toBe('1');
  });

  test('a folder state that changes a conflict re-renders consumers', async () => {
    installCloudWindow(Promise.resolve(folderState([stuck('docs/a.md')])));
    render(
      <ConflictsProvider>
        <RenderCountProbe />
      </ConflictsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('render-count-files').textContent).toBe('1'));
    await settle();
    const rendersAtFirstSnapshot = consumerRenders;

    act(() => emitFolderState(folderState([stuck('docs/a.md', { since: Date.UTC(2026, 10, 5) })])));

    await waitFor(() => expect(consumerRenders).toBeGreaterThan(rendersAtFirstSnapshot));
  });

  test('an unrelated conflict appearing leaves this entry identical to entry-keyed effects', async () => {
    installCloudWindow(Promise.resolve(folderState([stuck('docs/a.md')])));
    render(
      <ConflictsProvider>
        <EntryEffectProbe documentPath="docs/a.md" testId="a-effects" />
        <DocProbe documentPath="docs/b.md" testId="b" />
      </ConflictsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('a-effects').textContent).toBe('1'));

    act(() => emitFolderState(folderState([stuck('docs/a.md'), stuck('docs/b.md')])));

    await waitFor(() => expect(screen.getByTestId('b').textContent).toBe('docs/b.md'));
    expect(screen.getByTestId('a-effects').textContent).toBe('1');
  });

  test('useDocConflict reads as no conflict until the folder state is read', async () => {
    const { promise: seed, resolve: answer } = Promise.withResolvers<CloudFolderState | null>();
    installCloudWindow(seed);
    render(
      <ConflictsProvider>
        <Probe />
        <DocProbe documentPath="docs/a.md" testId="a" />
        <DocProbe documentPath="docs/b.md" testId="b" />
        <DocProbe documentPath={null} testId="nothing-open" />
      </ConflictsProvider>,
    );

    expect(screen.getByTestId('loading').textContent).toBe('yes');
    expect(screen.getByTestId('a').textContent).toBe('none');
    expect(screen.getByTestId('b').textContent).toBe('none');
    expect(screen.getByTestId('nothing-open').textContent).toBe('none');

    await act(async () => answer(folderState([stuck('docs/a.md')])));

    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('docs/a.md'));
    expect(screen.getByTestId('loading').textContent).toBe('no');
    expect(screen.getByTestId('b').textContent).toBe('none');
  });

  test('an unknown page and no page both read as no conflict', async () => {
    installCloudWindow(Promise.resolve(folderState([stuck('docs/a.md')])));
    render(
      <ConflictsProvider>
        <DocProbe documentPath="docs/a.md" testId="known" />
        <DocProbe documentPath="docs/never-heard-of-it.md" testId="unknown" />
        <DocProbe documentPath={null} testId="nullish" />
      </ConflictsProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('known').textContent).toBe('docs/a.md'));
    expect(screen.getByTestId('unknown').textContent).toBe('none');
    expect(screen.getByTestId('nullish').textContent).toBe('none');
  });

  test('useDocConflict throws when rendered outside the provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<DocProbe documentPath="docs/a.md" testId="loose" />)).toThrow(
      ConflictsProviderMissingError,
    );
  });
});

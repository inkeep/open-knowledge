import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderState,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';

interface FakePoolEntry {
  documentPath: string;
  provider: {
    document: Y.Doc;
    configuration: { name: string };
    on(event: 'synced', listener: () => void): void;
    off(event: 'synced', listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.mock('@/editor/TiptapEditor', () => ({
  TiptapEditor: () => <div data-testid="tiptap-editor" />,
}));
vi.mock('@/editor/SourceEditor', () => ({
  SourceEditor: () => <div data-testid="source-editor" />,
}));
vi.mock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('./DiffViewBoundary', () => ({
  DiffViewBoundary: ({ conflict }: { conflict: { file: string } }) => (
    <div data-testid="diff-view">{conflict.file}</div>
  ),
}));
vi.mock('./EditorSkeleton', () => ({ EditorSkeleton: () => <div data-testid="skeleton" /> }));
vi.mock('./PageHeader', () => ({ PageHeader: () => <div /> }));
vi.mock('./PropertyPanel', () => ({ PropertyPanel: () => <div /> }));

const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { _resetCloudFolderState, cloudFolderStateIsRead } = await import('@/lib/cloud-folder-state');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '77777777-7777-4777-8777-777777777777';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'docs/notes.md';

function stuckConflict(documentPath: string): CloudFolderStuckDoc {
  return {
    incidentId: `incident-${documentPath}`,
    documentPath,
    relPath: documentPath,
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 0,
    since: 1_700_000_000_000,
    nextRetryAt: null,
  };
}

function folderState(stuck: readonly CloudFolderStuckDoc[]): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Cloud notes',
    phase: stuck.length > 0 ? 'needs-attention' : 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck,
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1_700_000_000_000,
  };
}

function installCloudWindow(seed: Promise<CloudFolderState | null>): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: () => seed,
        onFolderState: () => () => {},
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

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, '# Notes\n\nbody\n');
  return {
    documentPath,
    provider: {
      document,
      configuration: { name: documentPath },
      on: () => {},
      off: () => {},
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  };
}

function mountPool() {
  render(
    <ConflictsProvider>
      <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
    </ConflictsProvider>,
  );
}

beforeEach(() => {
  _resetCloudFolderState();
  __resetRenameSnapshotStore();
  poolEntries.length = 0;
  poolEntries.push(makeEntry(DOC));
});

afterEach(() => {
  cleanup();
  __resetCacheForTests();
  _resetCloudFolderState();
  __resetRenameSnapshotStore();
  for (const entry of poolEntries) entry.provider.document.destroy();
  poolEntries.length = 0;
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

describe('ActivityEntry in a cloud window', () => {
  test('the editor mounts while the folder state is still unread, and swaps for the diff view once it lands', async () => {
    const { promise: seed, resolve: answer } = Promise.withResolvers<CloudFolderState | null>();
    installCloudWindow(seed);
    mountPool();

    expect(await screen.findByTestId('tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('diff-view')).toBeNull();

    await act(async () => answer(folderState([stuckConflict(DOC)])));

    expect((await screen.findByTestId('diff-view')).textContent).toBe(DOC);
    expect(screen.queryByTestId('tiptap-editor')).toBeNull();
  });

  test('a conflict on another page leaves this page on its editor', async () => {
    installCloudWindow(Promise.resolve(folderState([stuckConflict('other/doc.md')])));
    mountPool();

    await waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true));
    await act(async () => {});
    expect(screen.getByTestId('tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('diff-view')).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');

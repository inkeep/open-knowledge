import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { fetchApiConfig } from '@/lib/api-config';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { docTabId, type EditorTabSessionState, editorTabSessionItem } from './editor-tabs';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

let collabUrl: string | null = null;

vi.doMock('@/lib/use-collab-url', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/use-collab-url')>('@/lib/use-collab-url');
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl,
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');

function Harness() {
  const context = useDocumentContext();
  return <output data-testid="tabs">{context.openTabs.join('|')}</output>;
}

function session(documentPath: string): string {
  const tabId = docTabId(documentPath);
  const state: EditorTabSessionState = {
    updatedAt: '2026-05-13T00:00:00.000Z',
    panes: [
      { id: 'pane-main', openTabs: [tabId], pinnedTabIds: [], activeTabId: tabId, size: 100 },
    ],
    focusedPaneId: 'pane-main',
  };
  return JSON.stringify(state);
}

function brainTabs(brainId: string) {
  const item = editorTabSessionItem(localBrainScope(brainId));
  if (item === undefined) throw new Error('a brain page keeps a tab session');
  return item;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.location.hash = '';
  collabUrl = null;
});

test("waits for the brain before restoring tabs, and restores only that brain's tabs", async () => {
  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
  const shownTabs = brainTabs(brainId);
  const otherTabs = brainTabs(TEST_LOCAL_BRAIN_ID);
  const otherSession = session('Other');
  otherTabs.write(otherSession);
  shownTabs.write(session('Project'));
  const configuration = Promise.withResolvers<Response>();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) =>
      input === '/v1/brains/local/bootstrap'
        ? configuration.promise
        : new Promise<Response>(() => {}),
    ),
  );
  const loading = fetchApiConfig();
  const view = render(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  expect(screen.getByTestId('tabs').textContent).toBe('');

  await act(async () => {
    configuration.resolve(
      Response.json({
        projectId: brainId,
        runtimeProfile: 'store-backed',
        collabUrl: 'ws://localhost:1/collab',
        localIdentity: {
          id: 'local-person',
          displayName: 'A',
          displayEmail: '',
          source: 'synthesized',
        },
      }),
    );
    expect((await loading).status).toBe('ok');
    collabUrl = 'ws://localhost:1/collab';
  });
  view.rerender(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Project')));
  await waitFor(() => expect(shownTabs.read()).toContain(docTabId('Project')));
  expect(shownTabs.read()).not.toContain(docTabId('Other'));
  expect(otherTabs.read()).toBe(otherSession);
});

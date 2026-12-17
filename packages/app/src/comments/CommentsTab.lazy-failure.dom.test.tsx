import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ panelLoads: 'fail' as 'fail' | 'load' }));

vi.mock('./V1CommentsPanel', () => ({
  get V1CommentsPanel() {
    if (fixture.panelLoads === 'fail')
      throw new TypeError(
        'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/V1CommentsPanel-Bq1x2y3z.js',
      );
    return () => <p>Loaded comments panel</p>;
  },
}));
vi.mock('./provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./provider')>()),
  useCommentsAvailable: () => true,
  useCommentsServed: () => 'served',
}));
vi.mock('./document-id', () => ({ useCommentDocumentId: () => 'doc-id' }));
vi.mock('@/editor/active-editor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/active-editor')>()),
  useVisibleEditorForDoc: () => null,
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeProvider: { configuration: { name: 'doc.md' } },
    principal: null,
    principalState: { kind: 'resolving' },
    recycleDocument: () => {},
  }),
}));

import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { CommentsTab } from './CommentsTab';

function online(value: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);
}

function renderAppWithCommentsTab() {
  render(
    <AppErrorBoundary>
      <p>The rest of the app</p>
      <CommentsTab documentPath="doc.md" />
    </AppErrorBoundary>,
  );
}

beforeEach(() => {
  fixture.panelLoads = 'fail';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('a Comments panel whose chunk fails to load keeps the failure inside the panel, says offline when the device is offline instead of blaming a deploy, and loads on Try again once back online', async () => {
  online(true);

  renderAppWithCommentsTab();

  const onlineAlert = await screen.findByRole('alert');
  expect(onlineAlert.textContent).toBe(
    'Comments could not load. The connection may have dropped, or a newer version of OpenKnowledge may have been deployed since this tab opened.',
  );
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.getByText('The rest of the app')).toBeTruthy();
  expect(screen.queryByText("Couldn't load part of the app")).toBeNull();

  online(false);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe(
      'Comments could not load because this device is offline. Try again once it is back online.',
    ),
  );
  expect(screen.getByRole('alert').closest('section')?.textContent).toContain('Comments');
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  expect(screen.getByText('The rest of the app')).toBeTruthy();
  expect(screen.queryByText("Couldn't load part of the app")).toBeNull();

  online(true);
  fixture.panelLoads = 'load';
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('Loaded comments panel')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('The rest of the app')).toBeTruthy();
});

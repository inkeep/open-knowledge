import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window/desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('opening brain settings over the editor withdraws the editor menu and closing them restores it', async () => {
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('The fixture brain ID is invalid.');
  const brain = { host: 'device', brainId } as const;
  const socket = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(socket);
  const notify = vi.fn<OkDesktopBridge['editor']['notifyViewMenuStateChanged']>();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: (endpoint) => signedOutThisComputer(endpoint, socket),
    beforeStart: () => {
      const editor = window.okDesktop?.editor;
      if (editor === undefined) throw new Error('The desktop bridge was not installed.');
      Object.assign(editor, { notifyViewMenuStateChanged: notify });
    },
  });
  const lastEditorMenuReport = () =>
    notify.mock.calls.findLast(([state]) => state.editorMenuEnabled !== undefined)?.[0]
      .editorMenuEnabled;
  const brainPath = `/this-device/${brainId}/`;
  const shownEditor = async () => {
    await desktop.shownAt(brainPath);
    await waitFor(() => expect(document.querySelector('[data-app-shell]')).not.toBeNull());
  };

  await shownEditor();
  await waitFor(() =>
    expect(desktop.bridge.requests.reports.at(-1)?.view).toMatchObject({ kind: 'brain', brain }),
  );
  const editor = lastEditorMenuReport();
  await desktop.router.navigate({
    to: '/this-device/$brainId/',
    params: { brainId },
    search: { settings: 'preferences' },
  });
  expect(await screen.findByRole('dialog', { name: 'Files and links' })).toBeVisible();
  await waitFor(() => expect(lastEditorMenuReport()).toBe(false));
  expect(desktop.bridge.requests.reports.at(-1)?.view).toMatchObject({ kind: 'brain', brain });
  const settings = lastEditorMenuReport();
  desktop.router.history.back();

  await shownEditor();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect([editor, settings, lastEditorMenuReport()]).toEqual([true, false, true]);
});

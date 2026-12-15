import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneWindow } from '@/components/pane-window.test-helper';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  documentConnections,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window.test-helper';

beforeEach(serveBrainToThePage);

afterEach(() => {
  cleanup();
  queryClient.clear();
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
});

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const brainId = parseDeviceBrainId(BRAIN_ID);
if (brainId === undefined) throw new Error('the fixture brain id was refused');
const LOCAL_BRAIN = { host: 'device', brainId } as const;
const NOTE_DESTINATION = { kind: 'doc', path: storedDocumentPath('note.md') } as const;

test('a note window can switch to Markdown and reopen in the saved mode', async () => {
  serveBrainToThePage({ WebSocket: brainDocumentSocket('A note to reopen') });
  const openNote = () =>
    openDesktopWindow({
      windowKind: 'note',
      startTarget: { kind: 'brain', brain: LOCAL_BRAIN, destination: NOTE_DESTINATION },
      answers: {
        open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
        recentBrains: () => [],
      },
      prepare: signedOutThisComputer,
    });
  const toggle = page.getByRole('banner').getByRole('button', { name: 'Markdown editor' });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });

  await openNote();
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect.element(source).toHaveTextContent('A note to reopen');
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'true');

  cleanup();
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  await openNote();
  await expect.element(toggle).toBeVisible();
  expect(toggle.element()).toHaveAttribute('aria-pressed', 'true');
  await expect.element(source).toHaveTextContent('A note to reopen');
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(source).not.toBeInTheDocument();
  await expect
    .element(page.getByRole('main').getByRole('paragraph').filter({ hasText: 'A note to reopen' }))
    .toBeVisible();
});

test("with nobody signed in, a window on this computer's brain connects to the brain's documents", async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN, destination: NOTE_DESTINATION },
    answers: {
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    prepare: (endpoint) =>
      signedOutThisComputer(endpoint, {
        answer: (url) =>
          /^\/v1\/brains\/[^/]+$/.test(url.pathname)
            ? Response.json({
                kind: 'local',
                id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
                name: 'Notes',
                folder: '/fixture',
              })
            : undefined,
      }),
  });

  await expect.poll(hasAccountSessionEnded).toBe(true);
  await expect.poll(documentConnections).not.toEqual([]);

  act(() => opened.endpoint.setBackgroundHostStatus('could-not-start'));

  expect(
    await screen.findByText("OpenKnowledge can't open a brain on this computer right now."),
  ).toBeVisible();
  expect(opened.router.state.location.pathname).toBe(`/this-device/${BRAIN_ID}/`);
  expect(
    screen.queryByRole('heading', { name: "Can't open a brain on this computer right now" }),
  ).toBeNull();
});

test("with nobody signed in, a window on this computer's brain can still create a file", async () => {
  const documents = ['note'];
  await openPaneWindow({
    brainId: BRAIN_ID,
    documents,
    answerRequest(url, init) {
      if (!url.pathname.endsWith('/documents') || init.method !== 'POST') return undefined;
      const { path } = sentFileChange<{ path: string }>(init.body);
      const docName = path.replace(/\.md$/, '');
      documents.push(docName);
      return Response.json({ docName, path });
    },
  });

  await expect.poll(hasAccountSessionEnded).toBe(true);
  const newFile = await screen.findByRole<HTMLButtonElement>('button', { name: 'New file' });
  await expect.poll(() => newFile.disabled).toBe(false);
  await userEvent.click(newFile);
  await page.getByRole('textbox', { name: 'Rename Untitled.md' }).fill('Shopping');
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('treeitem', { name: 'Shopping.md', exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole('button', { name: 'Shopping.md', exact: true }))
    .toBeVisible();
  expect(documents).toEqual(['note', 'Shopping']);
});

test.each(['standard', 'cloud'] as const)(
  'a note window with the %s launcher asks a main window for Settings and keeps the note open',
  async (mcpLauncher) => {
    const dispatch = vi.fn(async () => undefined);
    const opened = await openDesktopWindow({
      windowKind: 'note',
      startTarget: { kind: 'brain', brain: LOCAL_BRAIN, destination: NOTE_DESTINATION },
      answers: {
        open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
        recentBrains: () => [],
      },
      members: { menu: { dispatch } },
      beforeStart: () => {
        Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: mcpLauncher });
      },
      prepare: signedOutThisComputer,
    });
    await expect.poll(documentConnections).not.toEqual([]);
    await userEvent.keyboard('{ControlOrMeta>},{/ControlOrMeta}');
    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'open-settings' });
    expect(opened.router.state.location.pathname).toBe(`/this-device/${BRAIN_ID}/`);
  },
);

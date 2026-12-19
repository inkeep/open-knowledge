import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE } from '@inkeep/openknowledge-core/local-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BRAIN_NOTE_TEXT, openBrainWindow } from '@/components/brain-window.test-helper';
import { openPaneDocument } from '@/components/pane-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';

const VIEWPORT = { width: 1280, height: 800 };
const SHARED_TEXT = 'Review the public launch checklist.';

const SHARED_PAGE = {
  ...documentItem('plans/launch.md'),
  ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
};

const RUNS_AGENTS: Pick<OkDesktopBridge, 'agents'> = {
  agents: {
    endpoint: async () => ({ brainId: null, endpoint: null }),
    catalog: async () => ({
      agents: [],
      stale: false,
      registryUnreachable: false,
      maxThreads: 1,
    }),
  },
};

const askAiBox = () => page.getByRole('textbox', { name: 'Ask AI', exact: true });
const agentsButton = () => page.getByRole('button', { name: 'Agents', exact: true });

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
});

test('a page of an open brain offers the Ask AI box and the Agents button', async () => {
  await openBrainWindow({ viewport: VIEWPORT, documents: ['note.md'], members: RUNS_AGENTS });
  await openPaneDocument();

  await expect.element(agentsButton()).toBeVisible();
  await expect.element(askAiBox()).toBeVisible();
});

test('a note window offers the Ask AI box without the Agents button', async () => {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable();
  await page.viewport(VIEWPORT.width, VIEWPORT.height);
  serveBrainToThePage({ WebSocket: brainDocumentSocket(BRAIN_NOTE_TEXT) });

  await openDesktopWindow({
    windowKind: 'note',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId },
      destination: { kind: 'doc', path: storedDocumentPath('note.md') },
    },
    answers: {
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    members: RUNS_AGENTS,
    prepare: signedOutThisComputer,
  });
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();

  await expect.element(askAiBox()).toBeVisible();
  await expect.element(agentsButton()).not.toBeInTheDocument();
});

test('a page shared with a guest offers neither the Ask AI box nor the Agents button', async () => {
  await page.viewport(VIEWPORT.width, VIEWPORT.height);
  vi.stubGlobal(
    'WebSocket',
    brainDocumentSocket(SHARED_TEXT, (socket) =>
      socket.receive(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE),
    ),
  );
  onTestFinished(() => vi.unstubAllGlobals());

  await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'cloud-page',
      server: DESKTOP_CLOUD_SERVER,
      path: `/acme/team-plans/~/${SHARED_PAGE.path}`,
    },
    members: RUNS_AGENTS,
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.brains.get', () => {
        const { body, headers, status } = publicApiErrorEnvelope('NOT_FOUND', 'Not found');
        return new Response(body, { status, headers });
      });
      endpoint.answerCloud('brains.documents.lookup', () => SHARED_PAGE);
    },
  });
  await expect.element(page.getByText(SHARED_TEXT, { exact: true })).toBeVisible();

  await expect.element(agentsButton()).not.toBeInTheDocument();
  await expect.element(askAiBox()).not.toBeInTheDocument();
});

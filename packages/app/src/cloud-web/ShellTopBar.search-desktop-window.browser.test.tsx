import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { editorWindowMinSize } from '../../../desktop/src/main/window-min-size.ts';

const BRAIN = {
  brainId: '0195ca00-0000-7000-8000-000000000001',
  name: 'Quarterly planning notes for the research and support teams',
  alias: 'plans',
};
const WORKSPACE = { workspaceId: 'wsp_acme', name: 'Acme', alias: 'acme' };

function visiblePart(box: DOMRect, element: Element): DOMRect {
  let left = box.left;
  let right = box.right;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (getComputedStyle(node).overflowX === 'visible') continue;
    const clip = node.getBoundingClientRect();
    left = Math.max(left, clip.left);
    right = Math.min(right, clip.right);
  }
  return new DOMRect(left, box.top, Math.max(0, right - left), box.height);
}

function target(rawBrainId: string) {
  const brainId = parseCloudBrainId(rawBrainId);
  if (brainId === undefined) throw new Error('The fixture Cloud brain ID must be valid');
  return {
    kind: 'brain',
    brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId },
  } as const;
}

test('at the smallest desktop window a long brain name truncates inside the search bar, clear of its shortcut and every other header control', async () => {
  const minimum = editorWindowMinSize('darwin');
  await page.viewport(minimum.width, minimum.height);
  const root = document.documentElement;
  root.classList.add('electron-mode', 'electron-platform-darwin');
  const socket = window.WebSocket;
  window.WebSocket = brainDocumentSocket('A note for the research and support team.');
  onTestFinished(() => {
    cleanup();
    root.classList.remove('electron-mode', 'electron-platform-darwin');
    window.WebSocket = socket;
    queryClient.clear();
  });
  installNotificationsApi();
  const browserFetch = window.fetch;
  window.fetch = (input, init) => {
    const address = new URL(input instanceof Request ? input.url : String(input), location.href);
    const brain = address.pathname.startsWith(`/v1/brains/${BRAIN.brainId}/`) ? BRAIN : undefined;
    if (brain === undefined) return browserFetch(input, init);
    if (address.pathname === `/v1/brains/${brain.brainId}/skills`) {
      return Promise.resolve(
        Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} }),
      );
    }
    if (address.pathname === `/v1/brains/${brain.brainId}/server`) {
      return Promise.resolve(
        Response.json({
          serverInstanceId: 'header-brain',
          runtimeVersion: '0.0.0-unknown',
          protocolVersion: 1,
          serves: {
            history: true,
            comments: true,
            search: true,
            uploads: true,
            trash: true,
            deleteUndo: true,
            linkGraph: true,
            agentThreads: false,
            skillMoves: false,
          },
          uploadLimits: null,
          trashRetentionDays: null,
          collaborationKeepAlive: null,
          editorOpenByteLimit: null,
        }),
      );
    }
    return browserFetch(input, init);
  };
  onTestFinished(() => {
    window.fetch = browserFetch;
  });
  const settings = installSettingsApi({
    workspaces: [WORKSPACE],
    brains: [{ ...BRAIN, workspaceId: WORKSPACE.workspaceId, role: 'editor' }],
  });
  onTestFinished(settings.uninstall);
  const answerSettings = (request: Request) =>
    window.fetch(request.url, { method: request.method, headers: request.headers });
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: target(BRAIN.brainId),
    beforeStart: () => {
      Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
    },
    terminal: terminalPaneAnswers(),
    cloudFolder: { getFolderState: async () => null, onFolderState: () => () => {} },
    answers: { recentBrains: () => [] },
    members: {
      menu: {
        dispatch: async (request) => {
          if (request.kind !== 'query') return undefined;
          return {
            spellCheckEnabled: true,
            showDevToolsMenu: false,
            canCheckForUpdates: false,
            canReconfigureMcpWiring: false,
            activeTarget: { kind: null },
            viewMenuState: {
              showHiddenFiles: false,
              canExpandAll: false,
              canCollapseAll: false,
              sidebarVisible: true,
            },
            localFs: false,
            terminalCapable: true,
          };
        },
      },
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_in',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
        accountId: SETTINGS_API_ACCOUNT.userId,
        email: null,
        saved: true,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      for (const operation of [
        'me.get',
        'me.settings.get',
        'me.settings.themes.list',
        'workspaces.list',
        'workspaces.brains.list',
        'workspaces.brains.get',
        'brains.get',
        'me.sharedDocuments.list',
        'me.invitations.list',
        'me.joinableWorkspaces.list',
        'me.notifications.list',
      ] as const)
        endpoint.answerCloud(operation, answerSettings);
    },
  });

  const header = page.getByRole('banner', { name: 'Application', exact: true });
  const search = header.getByRole('button', { name: `Search ${BRAIN.name}`, exact: true });
  await expect.element(search).toBeVisible();
  await document.fonts.ready;
  const pill = search.element();
  const label = search.getByText(`Search ${BRAIN.name}`, { exact: true }).element();
  const shortcut = pill.querySelector('kbd');
  if (shortcut === null) throw new Error('The search bar shows no shortcut');
  const layout = () =>
    JSON.stringify(
      header
        .getByRole('button')
        .elements()
        .map((control) => control.getBoundingClientRect()),
    );
  let previous = '';
  await expect
    .poll(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const current = layout();
      const settled = current === previous;
      previous = current;
      return settled;
    })
    .toBe(true);
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
  const bounds = pill.getBoundingClientRect();
  const text = document.createRange();
  text.selectNodeContents(label);
  const shown = visiblePart(text.getBoundingClientRect(), label);
  const keycap = shortcut.getBoundingClientRect();
  expect(shown.width).toBeGreaterThan(0);
  expect(shown.left).toBeGreaterThanOrEqual(bounds.left);
  expect(shown.right).toBeLessThanOrEqual(keycap.left);
  expect(keycap.right).toBeLessThanOrEqual(bounds.right);
  for (const part of [shown, keycap]) {
    expect(part.top).toBeGreaterThanOrEqual(bounds.top);
    expect(part.bottom).toBeLessThanOrEqual(bounds.bottom);
  }
  for (const control of header.getByRole('button').elements()) {
    if (control === pill || !control.checkVisibility()) continue;
    const other = control.getBoundingClientRect();
    expect(
      other.right <= bounds.left || other.left >= bounds.right,
      `${control.getAttribute('aria-label') ?? control.textContent} overlaps the search bar`,
    ).toBe(true);
  }
});

import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { takePlaceInNavigationOrder } from '@/cloud-web/brain-switch';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { openAcceptedFile } from '@/cloud-web/open-accepted-file';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';

beforeEach(startPageSessionAfresh);

const BRAIN_READ = '/v1/workspaces/acme/brains/handbook';
const SHARED_TEXT = 'Review the public launch checklist.';
const SHARED_PAGE = {
  kind: 'document',
  id: '22222222-2222-4333-8444-555555555555',
  brainId: '6f0c2a7e-2d5b-4f0e-9a51-2a1b3c4d5e6f',
  path: 'plans/Launch plan.md',
  createdAt: '2026-11-03T14:29:52.642Z',
  updatedAt: '2026-11-03T14:29:52.642Z',
  title: 'Launch plan',
  documentType: 'markdown',
  size: 12,
  version: '1.1',
  executable: false,
  ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
} as const;

test('a guest opening a shared page from its address asks for the brain and the page at the same time, and for the page only once, before the page shows', async () => {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal('WebSocket', brainDocumentSocket(SHARED_TEXT));
  onTestFinished(cleanupCloudWeb);
  let brainRead: ReturnType<SettingsApiFake['hold']> | undefined;
  const { fake } = renderCloudWebAt(
    '/acme/handbook/~/plans/Launch%20plan.md',
    {},
    undefined,
    (fake) => {
      brainRead = fake.hold('brains.get', {
        only: ({ url }) => new URL(url).pathname === BRAIN_READ,
      });
      fake.replaceEveryAnswer('brains.documents.lookup', SHARED_PAGE);
    },
  );
  const pageReads = () =>
    fake.requests
      .filter(
        ({ operation, url }) =>
          operation === 'brains.documents.lookup' ||
          operation === 'brains.documents.get' ||
          new URL(url).pathname === BRAIN_READ,
      )
      .map(({ method, url }) => `${method} ${new URL(url).pathname}${new URL(url).search}`)
      .toSorted();
  const askedTogether = [
    `GET ${BRAIN_READ}`,
    `GET ${BRAIN_READ}/documents/lookup?path=plans%2FLaunch+plan.md`,
  ];

  await brainRead?.reached;
  await expect.poll(pageReads).toEqual(askedTogether);
  brainRead?.release();
  await expect.element(page.getByText(SHARED_TEXT, { exact: true })).toBeVisible();

  expect(pageReads()).toEqual(askedTogether);
});

test('a first guest invitation opens the file while Shared with you is still refreshing', async () => {
  await page.viewport(1280, 800);
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal('WebSocket', brainDocumentSocket(SHARED_TEXT));
  onTestFinished(cleanupCloudWeb);
  const { router, fake, shownAt } = renderCloudWebAt('/globex', {
    workspaces: [{ workspaceId: 'ws_globex', alias: 'globex', name: 'Globex' }],
  });
  await shownAt('/globex');
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  fake.replaceEveryAnswer('brains.documents.lookup', SHARED_PAGE);
  const address = '/acme/handbook/~/plans/Launch%20plan.md';
  fake.sharedFilePages = [
    [
      {
        id: SHARED_PAGE.id,
        brainId: SHARED_PAGE.brainId,
        title: SHARED_PAGE.title,
        sharedBy: { id: 'user-owner', name: 'Ada', image: null, email: 'ada@example.test' },
        etag: '"grant_1"',
        sharedAt: SHARED_PAGE.createdAt,
        createdAt: SHARED_PAGE.createdAt,
        workspace: { workspaceId: 'ws_acme', alias: 'acme', name: 'Acme' },
        url: new URL(address, location.origin).href,
      },
    ],
  ];
  const refresh = fake.hold('me.sharedDocuments.list');
  const opening = openAcceptedFile(
    router,
    SETTINGS_API_ACCOUNT.id,
    address,
    SHARED_PAGE.title,
    takePlaceInNavigationOrder(router),
  );
  try {
    await refresh.reached;
    await expect.element(page.getByText(SHARED_TEXT, { exact: true })).toBeVisible();
  } finally {
    refresh.release();
    await opening;
  }
  await expect
    .element(page.getByRole('button', { name: /Workspace: Acme, as a guest/ }))
    .toBeVisible();
});

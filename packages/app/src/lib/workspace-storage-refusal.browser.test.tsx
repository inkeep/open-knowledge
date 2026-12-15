import { ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { readBrainCapabilities, whyNot } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { readShellQuery, shellQueries, showSignedInAccount } from '@/cloud-web/shell-data';
import { NewItemDialog } from '@/components/NewItemDialog';
import { PageCoverWidget } from '@/components/PageHeaderWidgets';
import { PageListProvider } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices, waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { assetBytes } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { uploadProblemCopy } from '@/editor/image-upload/upload-failure';
import { outOfStorageCopy, toastUploadFailure } from '@/editor/image-upload/upload-refusal-copy';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  type BrainAccess,
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  getBrowserBrainPrincipalReply,
  setBrowserBrainId,
  setControlPlaneLinks,
} from '@/lib/brain-capabilities';
import { refreshBrowserBrainAccess } from '@/lib/brain-principal';
import {
  brainAnswerFor,
  brainPrincipalFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  createPageFromSeedAndUpdate,
  showCreatePageError,
  showCreatePageFailure,
} from '@/lib/create-page';
import { createPageRequest } from '@/lib/create-page-request';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient, refreshReads } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { workspaceReads } from '@/lib/data/settings-keys';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { resetPageAccountForTests } from '@/lib/page-account';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability';
import { toast as okToast, toastId } from '@/lib/toast';
import {
  recheckStorageNoticeOnReturn,
  showWorkspaceStorageRefusal,
  storageLimitRefusing,
} from '@/lib/workspace-storage-refusal';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { expectNewPageAt } from '@/test-utils/opened-page.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const BRAIN_PATH = `/projects/${BRAIN_ID}/`;

function assetUploadRefusal() {
  return ProblemDetailsSchema.parse({
    type: 'urn:openknowledge:error:storage-limit-reached',
    title: STORAGE_LIMIT_REACHED_MESSAGES.assetStorage,
    status: 507,
  });
}

function rootBrainRead(input: RequestInfo | URL): string | undefined {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.origin !== location.origin) return undefined;
  return /^\/v1\/brains\/([^/]+)$/.exec(url.pathname)?.[1];
}

function answer(routes: {
  brain: () => Principal | Promise<Principal | Response>;
  documents?: () => Response;
}) {
  const asked = vi.fn((route: string | null) => route);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const brainId = rootBrainRead(input);
      const route = asked(brainId === undefined ? brainApiRoute(input) : 'brain');
      if (brainId !== undefined) {
        const reply = await routes.brain();
        return reply instanceof Response ? reply : Response.json(brainAnswerFor(brainId, reply));
      }
      if (route === 'documents' && routes.documents !== undefined) return routes.documents();
      throw new Error(`Unexpected request: ${String(input)}`);
    }),
  );
  return () => asked.mock.results.map(({ value }) => value);
}

function mount() {
  renderWithI18n(<BaseToaster />);
}

const ASSETS_REFUSED =
  "New assets can't be uploaded until there's room for them. Delete assets you no longer need, or upgrade the workspace plan.";
const FILES_REFUSED =
  "New documents can't be added until there's room for them. Delete documents you no longer need, or upgrade the workspace plan.";

const refusalCard = page
  .getByRole('region', { name: 'Notifications', exact: true })
  .getByRole('dialog', { name: 'This workspace is out of storage' });

let scopeBefore = getBrainScope();
let runnerUrl = location.href;

beforeEach(() => {
  scopeBefore = getBrainScope();
  runnerUrl = location.href;
  history.replaceState(history.state, '', BRAIN_PATH);
  setControlPlaneLinks({
    workspaceId: WORKSPACE_ID,
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });
});

afterEach(() => {
  act(() => switchBrainScope(scopeBefore));
  act(() => okToast.clearAll());
  cleanup();
  setControlPlaneLinks(null);
  history.replaceState(history.state, '', runnerUrl);
});

describe('an upload refused because the workspace is out of storage for assets', () => {
  test('shows an error notice that says to delete assets or upgrade, with See storage, and no dialog', async ({
    task,
  }) => {
    const deadline = performance.now() + task.timeout;
    mount();
    act(() => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));

    const card = refusalCard;
    await expect.element(card).toHaveAccessibleDescription(ASSETS_REFUSED);
    expect(card.element()).toHaveAttribute('data-type', 'error');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const link = card.getByRole('link', { name: 'See storage' });
    const href = `${location.origin}/~/workspaces/${WORKSPACE_ID}/settings/storage`;
    expect(link.element()).toHaveAttribute('href', href);
    expect(link.element()).toHaveAttribute('target', '_blank');
    expect(link.element()).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.element()).toHaveAccessibleDescription('Opens in a new tab');
    await expectNewPageAt(href, () => link.click(), deadline);
    await expect.element(card).not.toBeInTheDocument();
  });

  test('See storage releases the refusal before desktop opens the URL, even when the brain changes during handoff', async () => {
    const cleared = vi.spyOn(okToast, 'clear');
    onTestFinished(() => cleared.mockRestore());
    onTestFinished(() => dynamicActivate('en'));
    await dynamicActivate('es');
    const bridge = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        openExternal: () => switchBrainScope(getBrainScope()),
      },
    });
    enterBrain({
      name: 'Design',
      brain: {
        host: 'cloud',
        account: {
          server: parseCloudServer('https://cloud.example') ?? expect.unreachable(),
          accountId: 'reader',
        },
        workspaceId: WORKSPACE_ID,
        brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable(),
      },
    });
    mount();
    act(() => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));
    const link = page
      .getByRole('region', { name: 'Notificaciones', exact: true })
      .getByRole('link', { name: 'Ver almacenamiento' });
    await expect.element(link).toHaveAccessibleDescription('Se abre en tu navegador');
    const href = `https://cloud.example/~/workspaces/${WORKSPACE_ID}/settings/storage`;
    expect(link.element()).toHaveAttribute('href', href);
    await link.click();
    expect(bridge.requests.openExternal).toEqual([href]);
    expect(cleared).toHaveBeenCalledWith(toastId('workspace-storage-refusal'));
    await expect.element(link).not.toBeInTheDocument();
  });

  test('keeps its notice, with a close button, until it is closed', async () => {
    await commands.parkPointerOutsideViewport();
    window.focus();
    mount();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    await act(async () => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));
    expect(refusalCard.element()).toBeVisible();
    act(() => {
      okToast.show({ title: 'Reading time control' });
    });
    expect(shownNotices().map(({ title }) => title)).toContain('Reading time control');
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    const remaining = shownNotices().map(({ title }) => title);
    expect(remaining).not.toContain('Reading time control');
    expect(remaining).toContain('This workspace is out of storage');

    vi.useRealTimers();
    await refusalCard.getByRole('button', { name: 'Close toast' }).click();
    await waitFor(() => expect(refusalCard.elements()).toEqual([]));
  });

  test('a batch of refused uploads shows one notice', async () => {
    mount();

    act(() => {
      for (const name of ['a.png', 'b.png', 'c.png'])
        toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), name));
    });

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
  });
});

describe('the out-of-storage notice', () => {
  test('closes when another brain opens', async () => {
    mount();
    act(() => toastUploadFailure(outOfStorageCopy('assetStorage')));
    await waitFor(() => expect(refusalCard.elements()).toHaveLength(1));

    act(() => switchBrainScope({ brainPath: '/projects/0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d/' }));

    await waitFor(() => expect(refusalCard.elements()).toEqual([]));
  });
});

const ACCOUNT = 'principal-storage';
const OTHER_BRAIN_ID = '0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const OTHER_BRAIN_PATH = `/projects/${OTHER_BRAIN_ID}/`;

describe('what the app learns from an out-of-storage refusal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setBrowserBrainId(null);
    setBrainRuntime(false);
  });

  test('after Cloud refuses one new page for storage, the next one is refused without asking Cloud', async () => {
    mount();
    setBrainRuntime(true);
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT));
    const routesAsked = answer({
      brain: () => brainPrincipalOverStorageLimit('editor', 'documentStorage', ACCOUNT),
      documents: () =>
        publicApiError(
          507,
          'STORAGE_LIMIT_REACHED',
          STORAGE_LIMIT_REACHED_MESSAGES.documentStorage,
        ),
    });

    const first = await createPageRequest({ path: 'notes/plan.md' });
    if (first.ok) throw new Error('The page was created');
    act(() => showCreatePageError(first.error));
    await waitFor(() => expect(storageLimitRefusing('createDocument')).toBe('documentStorage'));
    expect(routesAsked()).toEqual(['documents', 'brain']);
    const learned = getBrowserBrainPrincipalReply();

    expect(await createPageRequest({ path: 'notes/plan-2.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 507, outOfStorage: true },
    });
    await waitFor(() => expect(getBrowserBrainPrincipalReply()).not.toBe(learned));
    expect(routesAsked()).toEqual(['documents', 'brain', 'brain']);
    expect(refusalCard.elements()).toHaveLength(1);
  });

  test('the notice closes once a re-read shows there is room again', async () => {
    mount();
    const { api, accountId } = openStorageMember({ text: 0, files: 0 });
    bindBrowserBrainPrincipal(brainPrincipalOverStorageLimit('editor', 'assetStorage', accountId));
    const read = api.hold('brains.get');
    onTestFinished(read.release);
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(BRAIN_ID, brainPrincipalFor('editor', accountId)),
      workspaceId: WORKSPACE_ID,
    });

    act(() => {
      refuseOverStorageLimit(['upload']);
    });

    await expect.element(refusalCard).toBeVisible();
    await read.reached;
    read.release();
    await waitFor(() => expect(refusalCard.elements()).toEqual([]));
    expect(api.requests.map(({ operation }) => operation)).toEqual([
      'brains.get',
      'workspaces.get',
    ]);
  });

  test('a batch of refusals re-reads the principal once', async () => {
    mount();
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT));
    const routesAsked = answer({
      brain: () => brainPrincipalOverStorageLimit('editor', 'assetStorage', ACCOUNT),
    });

    act(() => {
      for (const name of ['a.png', 'b.png', 'c.png'])
        toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), name));
    });

    await waitFor(() => expect(storageLimitRefusing('upload')).toBe('assetStorage'));
    expect(routesAsked()).toEqual(['brain']);
  });

  test('a re-read that fails leaves the notice Cloud just raised', async () => {
    mount();
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT));
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    const dismissed = vi.spyOn(okToast, 'clear');
    onTestFinished(() => dismissed.mockRestore());
    answer({ brain: () => Promise.reject(new TypeError('Failed to fetch')) });

    act(() => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));

    await waitFor(() =>
      expect(warned).toHaveBeenCalledWith(
        '[brain-access] could not re-read brain access',
        expect.anything(),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dismissed).not.toHaveBeenCalled();
    expect(refusalCard.elements()).toHaveLength(1);
  });

  test('a page refused from the cache re-reads access, so the next one is sent once there is room', async () => {
    setBrainRuntime(true);
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalOverStorageLimit('editor', 'documentStorage', ACCOUNT));
    const routesAsked = answer({
      brain: () => brainPrincipalFor('editor', ACCOUNT),
      documents: () => Response.json({ docName: 'notes/plan.md' }),
    });

    expect(await createPageRequest({ path: 'notes/plan.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 507, outOfStorage: true },
    });
    await waitFor(() => expect(storageLimitRefusing('createDocument')).toBeNull());

    expect(await createPageRequest({ path: 'notes/plan.md' })).toEqual({
      ok: true,
      path: 'notes/plan.md',
    });
    expect(routesAsked()).toEqual(['brain', 'documents']);
  });

  test('a re-read still waiting when another brain opens does not hold back that brain’s re-read', async () => {
    mount();
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT));
    const stalled = Promise.withResolvers<Response>();
    let principalReads = 0;
    const routesAsked = answer({
      brain: () => {
        principalReads += 1;
        return principalReads === 1
          ? stalled.promise
          : Promise.resolve(brainPrincipalOverStorageLimit('editor', 'assetStorage', ACCOUNT));
      },
    });
    onTestFinished(() => stalled.resolve(Response.json({})));

    act(() => toastUploadFailure(outOfStorageCopy('assetStorage')));
    await waitFor(() => expect(routesAsked()).toEqual(['brain']));
    act(() => switchBrainScope({ brainPath: OTHER_BRAIN_PATH }));
    setBrowserBrainId(OTHER_BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT));

    act(() => toastUploadFailure(outOfStorageCopy('assetStorage')));

    await waitFor(() => expect(storageLimitRefusing('upload')).toBe('assetStorage'));
    expect(routesAsked()).toEqual(['brain', 'brain']);
  });
});

describe('a page made from a link that Cloud refuses', () => {
  function createRefused(answer: () => Response) {
    setBrainRuntime(true);
    setBrowserBrainId(BRAIN_ID);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (brainApiRoute(input) !== 'documents')
          throw new Error(`Unexpected request: ${String(input)}`);
        return answer();
      }),
    );
    return createPageFromSeedAndUpdate(
      { initialDir: 'notes', suggestedName: 'plan' },
      { addPage: () => {}, onCreated: () => {} },
    ).then(
      () => {
        throw new Error('The page was created');
      },
      (err: unknown) => err,
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    setBrowserBrainId(null);
    setBrainRuntime(false);
  });

  test('because the workspace is out of storage for documents shows the notice that names documents, with no dialog', async () => {
    mount();
    const failure = await createRefused(() =>
      publicApiError(507, 'STORAGE_LIMIT_REACHED', STORAGE_LIMIT_REACHED_MESSAGES.documentStorage),
    );

    act(() => showCreatePageFailure(failure));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: 'This workspace is out of storage', description: FILES_REFUSED },
      ]),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('for another reason shows the refusal in a toast that does not say the workspace is out of storage', async () => {
    mount();
    const failure = await createRefused(() =>
      publicApiError(409, 'CONFLICT', 'A page with that name already exists.', {
        reason: 'conflict',
      }),
    );

    act(() => showCreatePageFailure(failure));

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()[0]?.title).not.toBe('This workspace is out of storage');
  });
});

describe('the out-of-storage notice for an upload when the person returns to the tab', () => {
  const reader = SETTINGS_API_ACCOUNT.userId;

  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
  });

  async function showUploadRefusal(storedBytes = { text: 0, files: 0 }) {
    const { api } = openStorageMember(storedBytes);
    const blocked = brainPrincipalOverStorageLimit('editor', 'assetStorage', reader);
    bindBrowserBrainPrincipal(blocked);
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(BRAIN_ID, blocked),
      workspaceId: WORKSPACE_ID,
    });
    await act(async () => {
      mount();
      showWorkspaceStorageRefusal('assetStorage');
    });
    await waitFor(() => {
      expect(getBrowserBrainPrincipalReply()).toEqual(blocked);
      expect(getBrowserBrainPrincipalReply()).not.toBe(blocked);
    });
    expect(refusalCard.element()).toBeVisible();
  }

  async function returnWithReply(reply: Principal) {
    const read = Promise.withResolvers<BrainAccess>();
    const completed = recheckStorageNoticeOnReturn(read.promise);
    expect(bindBrowserBrainPrincipal(reply)).toBe(true);
    expect(getBrowserBrainPrincipalReply()).toBe(reply);
    await act(async () => {
      read.resolve(getBrowserBrainAccess());
      await completed;
    });
  }

  test('clears when the returned reply has room for the upload', async () => {
    await showUploadRefusal();

    await returnWithReply(brainPrincipalFor('editor', reader));

    await expect.element(refusalCard).not.toBeInTheDocument();
  });

  test('stays when storage alone still blocks the upload', async () => {
    await showUploadRefusal();
    const stillOver = brainPrincipalOverStorageLimit('editor', 'assetStorage', reader);
    expect(whyNot(readBrainCapabilities(stillOver.capabilities), 'upload')).toEqual([
      'storage_limit_reached',
    ]);

    await returnWithReply(stillOver);

    expect(refusalCard.element()).toBeVisible();
  });

  test('clears when a role change and storage both block the upload, leaving the role refusal', async () => {
    await showUploadRefusal({ text: 0, files: 110 });
    const viewer = brainPrincipalOverStorageLimit('viewer', 'assetStorage', reader);
    expect(whyNot(readBrainCapabilities(viewer.capabilities), 'upload')).toEqual([
      'insufficient_role',
      'storage_limit_reached',
    ]);

    await returnWithReply(viewer);

    await expect.element(refusalCard).not.toBeInTheDocument();
  });
});

function openStorageMember(storedBytes = { text: 110, files: 110 }) {
  setBrowserBrainId(BRAIN_ID);
  setBrainRuntime(true);
  resetPageAccountForTests();
  queryClient.clear();
  onTestFinished(() => {
    queryClient.clear();
    resetPageAccountForTests();
    setBrowserBrainId(null);
    setBrainRuntime(false);
  });

  const api = installSettingsApi({
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        name: 'Team',
        alias: 'team',
        role: 'member',
        usageLimits: { documentStorage: 100, assetStorage: 100 },
      },
    ],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Project',
        alias: 'project',
        role: 'editor',
        storedBytes,
      },
    ],
  });
  onTestFinished(() => api.uninstall());
  const accountId = SETTINGS_API_ACCOUNT.userId;
  showSignedInAccount(SETTINGS_API_ACCOUNT);
  enterBrain({
    name: 'Project',
    brain: {
      host: 'cloud',
      brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable(),
      workspaceId: WORKSPACE_ID,
      account: { server: pageCloudServer(), accountId },
    },
  });
  return { accountId, api };
}

describe('after a storage refusal', () => {
  async function tryAction(action: 'page creation' | 'upload') {
    if (action === 'page creation') {
      const dialog = renderWithI18n(
        <PageListProvider enabled={false}>
          <NewItemDialog
            open
            onOpenChange={() => dialog.unmount()}
            kind="file"
            initialDir="notes"
          />
        </PageListProvider>,
      );
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      return;
    }

    history.replaceState(history.state, '', `${BRAIN_PATH}#/notes/plan.md`);
    setPageListCache({
      pages: new Set(['notes/plan.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(
        new Map([['notes/plan.md', storedDocumentPath('notes/plan.md')]]),
        true,
      ),
    });
    onTestFinished(__resetPageListCacheForTests);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
    onTestFinished(__resetFileOpsCapabilityStoreForTests);
    const { container } = renderWithI18n(
      <PageCoverWidget keyName="cover" value="" onCommit={() => {}} />,
    );
    const picker = container.querySelector('input[type="file"]');
    if (!(picker instanceof HTMLInputElement)) throw new Error('Cover picker is missing');
    await userEvent.upload(
      picker,
      new File([assetBytes('png')], 'cover.png', { type: 'image/png' }),
    );
  }

  describe.each([
    ['page creation', 'documentStorage', 'documents', FILES_REFUSED],
    ['upload', 'assetStorage', 'uploads', ASSETS_REFUSED],
  ] as const)('%s', (action, limit, endpoint, description) => {
    async function returnAfterRefusal(hasRoom: boolean) {
      onTestFinished(() => vi.unstubAllGlobals());
      const refused = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (
          request.method !== 'POST' ||
          url.pathname !== `/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/${endpoint}`
        )
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        return publicApiError(507, 'STORAGE_LIMIT_REACHED', STORAGE_LIMIT_REACHED_MESSAGES[limit]);
      });
      vi.stubGlobal('fetch', refused);
      const { api, accountId } = openStorageMember({
        text: limit === 'documentStorage' ? 110 : 0,
        files: limit === 'assetStorage' ? 110 : 0,
      });
      const member = brainPrincipalFor('editor', accountId);
      bindBrowserBrainPrincipal(member);
      const blocked = brainPrincipalOverStorageLimit('editor', limit, member.id);
      const brain = { ...brainAnswerFor(BRAIN_ID, member), workspaceId: WORKSPACE_ID };
      api.replaceEveryAnswer('brains.get', { ...brain, capabilities: blocked.capabilities });
      mount();
      await tryAction(action);
      await expect.element(refusalCard).toHaveAccessibleDescription(description);
      const link = refusalCard.getByRole('link', { name: 'See storage' });
      await expect.element(link).toBeVisible();
      expect(refused).toHaveBeenCalled();
      await waitFor(() =>
        expect(getBrowserBrainPrincipalReply()?.capabilities).toEqual(blocked.capabilities),
      );

      if (hasRoom) api.setUsageLimits(WORKSPACE_ID, { [limit]: 200 });
      api.replaceEveryAnswer('brains.get', brain);
      await act(async () => {
        const read = refreshBrowserBrainAccess();
        await Promise.all([read, recheckStorageNoticeOnReturn(read)]);
      });
      expect(getBrowserBrainPrincipalReply()?.capabilities).toEqual(member.capabilities);
      await waitForToastRemovals();
      return link;
    }

    test('keeps its notice when storage is still full', async () => {
      const link = await returnAfterRefusal(false);
      expect.soft(shownNotices().map((card) => card.description)).toContain(description);
      expect.soft(link.query()).toBeVisible();
    });

    test('clears its notice when there is room', async () => {
      const link = await returnAfterRefusal(true);
      await waitFor(() => expect(shownNotices()).toEqual([]));
      await expect.element(link).not.toBeInTheDocument();
    });
  });
});

describe('after a storage refusal, the initial recheck', () => {
  async function checkDocumentRefusal(storage: 'over' | 'unavailable' | 'assets only') {
    const { accountId, api } = openStorageMember();
    if (storage === 'over') {
      api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200 });
      const prior = await readShellQuery(shellQueries(accountId).workspaceUsage(WORKSPACE_ID));
      expect(prior.usage?.documentStorage.status).toBe('within');
      api.setUsageLimits(WORKSPACE_ID, { documentStorage: 100 });
    }
    const before = brainPrincipalOverStorageLimit('editor', 'documentStorage', accountId);
    bindBrowserBrainPrincipal(before);
    const after =
      storage === 'assets only'
        ? brainPrincipalOverStorageLimit('editor', 'assetStorage', accountId)
        : brainPrincipalFor('editor', accountId);
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(BRAIN_ID, after),
      workspaceId: WORKSPACE_ID,
    });
    const first = api.hold('brains.get');
    onTestFinished(first.release);
    mount();
    const completion = Promise.withResolvers<void>();
    act(() => {
      completion.resolve(showWorkspaceStorageRefusal('documentStorage'));
    });

    await first.reached;
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(refusalCard).toHaveAccessibleDescription(FILES_REFUSED);
    await expect.element(link).toBeVisible();
    if (storage === 'assets only') api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200 });
    if (storage === 'unavailable') api.setUsageUnavailable(WORKSPACE_ID, true);
    await act(async () => {
      first.release();
      await completion.promise;
    });
    await waitFor(() =>
      expect(getBrowserBrainPrincipalReply()?.capabilities).toEqual(after.capabilities),
    );
    await waitForToastRemovals();
    return link;
  }

  test('keeps the document notice when the first recheck is affirmative but documents are still over', async () => {
    const link = await checkDocumentRefusal('over');
    expect.soft(shownNotices().map((card) => card.description)).toContain(FILES_REFUSED);
    expect.soft(link.query()).toBeVisible();
  });

  test('keeps the document notice when the workspace usage cannot be read', async () => {
    const link = await checkDocumentRefusal('unavailable');
    expect.soft(shownNotices().map((card) => card.description)).toContain(FILES_REFUSED);
    expect.soft(link.query()).toBeVisible();
  });

  test('clears the document notice when only assets are still over', async () => {
    const link = await checkDocumentRefusal('assets only');
    await waitFor(() => expect(shownNotices()).toEqual([]));
    await expect.element(link).not.toBeInTheDocument();
  });
  test('an older room reply leaves a newer asset refusal on screen', async () => {
    const { accountId, api } = openStorageMember();
    const documentsOver = brainPrincipalOverStorageLimit('editor', 'documentStorage', accountId);
    const assetsOver = brainPrincipalOverStorageLimit('editor', 'assetStorage', accountId);
    bindBrowserBrainPrincipal(documentsOver);
    const setBrain = (reply: Principal) =>
      api.replaceEveryAnswer('brains.get', {
        ...brainAnswerFor(BRAIN_ID, reply),
        workspaceId: WORKSPACE_ID,
      });
    setBrain(documentsOver);
    mount();
    act(() => {
      showWorkspaceStorageRefusal('documentStorage');
    });
    await expect.element(refusalCard).toHaveAccessibleDescription(FILES_REFUSED);
    await waitFor(() => expect(getBrowserBrainPrincipalReply()).not.toBe(documentsOver));

    api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200, assetStorage: 200 });
    setBrain(brainPrincipalFor('editor', accountId));
    const older = api.hold('brains.get');
    onTestFinished(older.release);
    const returning = recheckStorageNoticeOnReturn(refreshBrowserBrainAccess());
    await older.reached;
    api.setUsageLimits(WORKSPACE_ID, { assetStorage: 100 });
    setBrain(assetsOver);
    const next = api.hold('brains.get');
    onTestFinished(next.release);
    act(() => {
      showWorkspaceStorageRefusal('assetStorage');
    });
    await expect.element(refusalCard).toHaveAccessibleDescription(ASSETS_REFUSED);
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    older.release();
    await next.reached;
    await act(async () => {
      next.release();
      await returning;
    });
    await waitFor(() =>
      expect(getBrowserBrainPrincipalReply()?.capabilities).toEqual(assetsOver.capabilities),
    );
    await waitForToastRemovals();
    expect.soft(shownNotices().map((card) => card.description)).toContain(ASSETS_REFUSED);
    expect.soft(link.query()).toBeVisible();
  });
});

describe('checking workspace usage for a storage notice', () => {
  function startDocumentCheck(storedBytes: { text: number; files: number }) {
    const { api, accountId } = openStorageMember(storedBytes);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', accountId));
    const held = api.hold('workspaces.get', { phase: 'answer' });
    onTestFinished(held.release);
    mount();
    const done = Promise.withResolvers<void>();
    act(() => {
      done.resolve(showWorkspaceStorageRefusal('documentStorage'));
    });
    return { api, held, completed: done.promise, accountId };
  }

  test('keeps the notice if a workspace reply omits usage', async () => {
    const { api, held, completed } = startDocumentCheck({ text: 0, files: 0 });
    const workspace = api.workspaces.find((entry) => entry.id === WORKSPACE_ID);
    if (workspace === undefined) throw new Error('Missing fixture workspace');
    expect(workspace.usage).toBeUndefined();
    api.replaceEveryAnswer('workspaces.get', workspace);
    const request = await held.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    await act(async () => {
      held.release();
      await completed;
    });
    expect(shownNotices().map(({ description }) => description)).toEqual([FILES_REFUSED]);
    expect(link.element()).toBeVisible();
  });

  test('a newer upload refusal finishes its own check while the document measurement is pending', async () => {
    const { held, completed, api, accountId } = startDocumentCheck({ text: 0, files: 110 });
    await held.reached;
    await expect.element(refusalCard).toHaveAccessibleDescription(FILES_REFUSED);
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(
        BRAIN_ID,
        brainPrincipalOverStorageLimit('editor', 'assetStorage', accountId),
      ),
      workspaceId: WORKSPACE_ID,
    });
    await act(() => showWorkspaceStorageRefusal('assetStorage'));
    expect(storageLimitRefusing('upload')).toBe('assetStorage');
    await expect.element(refusalCard).toHaveAccessibleDescription(ASSETS_REFUSED);
    await act(async () => {
      held.release();
      await completed;
    });
    expect(shownNotices().map(({ description }) => description)).toEqual([ASSETS_REFUSED]);
    expect(refusalCard.getByRole('link', { name: 'See storage' }).element()).toBeVisible();
  });

  test('room confirmed during a tab return whose access read fails clears the notice', async () => {
    const { api, held, completed } = startDocumentCheck({ text: 0, files: 0 });
    const request = await held.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    const confirming = getBrowserBrainPrincipalReply() ?? expect.unreachable();
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    api.failNext('brains.get', { answer: 'none', applied: false });

    const returned = recheckStorageNoticeOnReturn();
    await waitFor(() =>
      expect(warned).toHaveBeenCalledWith(
        '[brain-access] could not re-read brain access',
        expect.anything(),
      ),
    );
    expect(getBrowserBrainPrincipalReply()).toBe(confirming);
    await act(async () => {
      held.release();
      await Promise.all([completed, returned]);
    });

    await waitFor(() => expect(shownNotices()).toEqual([]));
    await expect.element(link).not.toBeInTheDocument();
  });

  test('room confirmed during a re-read of unchanged access clears the notice when the next usage read fails', async () => {
    const { api, held, completed } = startDocumentCheck({ text: 0, files: 0 });
    const request = await held.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    const confirming = getBrowserBrainPrincipalReply() ?? expect.unreachable();

    await act(() => refreshBrowserBrainAccess());
    const reread = getBrowserBrainPrincipalReply();
    expect(reread).not.toBe(confirming);
    expect(reread?.capabilities).toEqual(confirming.capabilities);
    expect(whyNot(readBrainCapabilities(confirming.capabilities), 'createDocument')).toEqual([]);
    const transportFailure = { answer: 'none', applied: false } as const;
    api.failNext('workspaces.get', transportFailure);
    api.failNext('workspaces.get', transportFailure);
    await act(async () => {
      held.release();
      await completed;
    });

    await waitFor(() => expect(shownNotices()).toEqual([]));
    await expect.element(link).not.toBeInTheDocument();
  });

  test('room confirmed while the newest access reply still refuses only for storage keeps the notice', async () => {
    const { api, held, completed, accountId } = startDocumentCheck({ text: 0, files: 0 });
    const request = await held.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(
        BRAIN_ID,
        brainPrincipalOverStorageLimit('editor', 'documentStorage', accountId),
      ),
      workspaceId: WORKSPACE_ID,
    });

    await act(() => recheckStorageNoticeOnReturn());
    expect(storageLimitRefusing('createDocument')).toBe('documentStorage');
    await act(async () => {
      held.release();
      await completed;
    });

    await waitForToastRemovals();
    expect(shownNotices().map(({ description }) => description)).toEqual([FILES_REFUSED]);
    expect(link.element()).toBeVisible();
  });

  test('the storage banner’s usage read shows the fresh room that cleared the notice', async () => {
    const { api, accountId } = openStorageMember({ text: 110, files: 0 });
    const usageRead = shellQueries(accountId).workspaceUsage(WORKSPACE_ID);
    const before = await readShellQuery(usageRead);
    expect(before.usage?.documentStorage).toMatchObject({ limit: 100, status: 'over' });
    const banner = new QueryObserver(queryClient, usageRead);
    onTestFinished(banner.subscribe(() => {}));
    expect(banner.getCurrentResult().data?.usage?.documentStorage.status).toBe('over');
    api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200 });
    const member = brainPrincipalFor('editor', accountId);
    bindBrowserBrainPrincipal(member);
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(BRAIN_ID, member),
      workspaceId: WORKSPACE_ID,
    });
    const held = api.hold('workspaces.get', { phase: 'answer' });
    onTestFinished(held.release);
    mount();
    const done = Promise.withResolvers<void>();
    act(() => {
      done.resolve(showWorkspaceStorageRefusal('documentStorage'));
    });

    const request = await held.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    await act(async () => {
      held.release();
      await done.promise;
    });

    await waitFor(() => expect(shownNotices()).toEqual([]));
    await expect
      .poll(() => banner.getCurrentResult().data?.usage?.documentStorage)
      .toMatchObject({ limit: 200, status: 'within' });
  });

  test('a usage read that fails in passing is tried again, and the notice clears when there is room', async () => {
    const { api, held, completed } = startDocumentCheck({ text: 0, files: 0 });
    api.failNext('workspaces.get', { answer: 'none', applied: false });
    const request = await held.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();

    await act(async () => {
      held.release();
      await completed;
    });

    await waitFor(() => expect(shownNotices()).toEqual([]));
    await expect.element(link).not.toBeInTheDocument();
    expect(api.requests.filter(({ operation }) => operation === 'workspaces.get')).toHaveLength(2);
  });

  function answerAccessWithRoom(
    api: ReturnType<typeof openStorageMember>['api'],
    accountId: string,
  ) {
    const member = brainPrincipalFor('editor', accountId);
    bindBrowserBrainPrincipal(member);
    api.replaceEveryAnswer('brains.get', {
      ...brainAnswerFor(BRAIN_ID, member),
      workspaceId: WORKSPACE_ID,
    });
    return member;
  }

  async function measureRoomBeforeRefusal() {
    const { api, accountId } = openStorageMember();
    api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200 });
    const usageRead = shellQueries(accountId).workspaceUsage(WORKSPACE_ID);
    const prior = await readShellQuery(usageRead);
    expect(prior.usage?.documentStorage.status).toBe('within');
    return { api, accountId, usageRead };
  }

  test('keeps the notice when a workspace refresh restores usage measured before the refusal', async () => {
    const { api, accountId, usageRead } = await measureRoomBeforeRefusal();
    api.setUsageLimits(WORKSPACE_ID, { documentStorage: 100 });
    answerAccessWithRoom(api, accountId);
    const confirming = api.hold('workspaces.get', { phase: 'answer' });
    onTestFinished(confirming.release);
    mount();
    const done = Promise.withResolvers<void>();
    act(() => {
      done.resolve(showWorkspaceStorageRefusal('documentStorage'));
    });

    const request = await confirming.reached;
    expect(request.params.includeUsage).toBe('true');
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toBeVisible();
    refreshReads(queryClient, workspaceReads(accountId));
    const restored = queryClient.getQueryState(usageRead.queryKey);
    expect(restored?.fetchStatus).toBe('idle');
    expect(restored?.data?.usage?.documentStorage.status).toBe('within');
    await act(async () => {
      confirming.release();
      await done.promise;
    });
    await waitForToastRemovals();

    const now = await readShellQuery({ ...usageRead, staleTime: 0 });
    expect(now.usage?.documentStorage.status).toBe('over');
    expect(shownNotices().map(({ description }) => description)).toEqual([FILES_REFUSED]);
    expect(link.element()).toBeVisible();
  });
});

import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useAssetUploadViewForPath } from '@/editor/components/asset-upload-view';
import {
  assetBytes,
  lifecycleCloud,
  TEST_UPLOADS,
  testUploadClient,
  uploadRefusal,
  uploadRoute,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { applyTheme, withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { startCloudSidebarUpload } from './file-tree-cloud-upload';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

withAppStylesheet();

const MODIFIED = '2026-11-24T00:00:00.000Z';
const UNLINKED = { isSymlink: false, targetPath: null } as const;
const LISTING: readonly DocumentListEntry[] = [
  { kind: 'folder', path: 'docs', docExt: '', size: 0, modified: MODIFIED, ...UNLINKED },
  {
    kind: 'document',
    documentPath: 'docs/guide.md',
    docExt: '.md',
    size: 1,
    modified: MODIFIED,
    ...UNLINKED,
  },
];

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: null,
    activeTarget: null,
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: () => {},
    prewarm: () => {},
    reconcileLocalRemoval: async () => {},
    reconcileLocalRename: async () => {},
  }),
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({
  cancelHoverPrewarm: () => {},
  scheduleHoverPrewarm: () => {},
}));

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');

function answerListing(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const namespaceRequest = parseNamespaceRequest(request.url, init);
  if (namespaceRequest)
    return Promise.resolve(namespaceListingResponse(namespaceRequest, LISTING, { revision: 1 }));
  return Promise.resolve(Response.json({}));
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(answerListing));
});

afterEach(() => {
  cleanup();
  __resetCloudUploadQueueForTests();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

function treeRoot(): ShadowRoot {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('the file tree has not rendered');
  return root;
}

function sidebarRow(path: string): HTMLElement | null {
  return treeRoot().querySelector<HTMLElement>(`[role="treeitem"][data-item-path="${path}"]`);
}

function folderCaret(path: string): HTMLElement {
  const caret = sidebarRow(path)?.querySelector<HTMLElement>('[data-item-section="icon"]');
  if (!caret) throw new Error(`${path} has no caret`);
  return caret;
}

function sidebarMark(path: string): string | null {
  const row = sidebarRow(path);
  if (!row) return null;
  return row.querySelector('[data-ok-status-mark]')?.getAttribute('data-ok-status-mark') ?? '';
}

function OpenFileUploadView({ path }: { path: string }) {
  return <output data-testid="open-file">{useAssetUploadViewForPath(path).kind}</output>;
}

const openFileReads = () => screen.getByTestId('open-file').textContent;

interface HeldCloud {
  readonly fetch: typeof fetch;
  createsSent(): number;
  acceptResentCreate(): void;
}

function cloudRefusingTheFirstCreateAndHoldingTheNext(): HeldCloud {
  let creates = 0;
  let accept = () => {};
  const cloud = lifecycleCloud({
    refuseCreate: () =>
      creates === 1
        ? uploadRefusal('urn:openknowledge:error:rate-limited', {
            retryAfterSeconds: 8,
          })
        : undefined,
  });
  return {
    createsSent: () => creates,
    acceptResentCreate: () => accept(),
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (uploadRoute(input, init) === `POST ${TEST_UPLOADS}`) {
        creates++;
        if (creates === 2) {
          await new Promise<void>((resolve, reject) => {
            accept = resolve;
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
      }
      return cloud.fetch(input, init);
    }) as typeof fetch,
  };
}

test('a sidebar upload whose create the cloud refused keeps its retry state in the open file and a working mark on its sidebar row while the create is sent again, until the cloud accepts it', async () => {
  const cloud = cloudRefusingTheFirstCreateAndHoldingTheNext();
  const retryWaits: number[] = [];
  let endRetryWait = () => {};
  const queue = createCloudUploadQueue({
    client: testUploadClient(cloud.fetch),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        retryWaits.push(ms);
        endRetryWait = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => {
    queue.stopAll();
  });
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  const path = 'docs/shot.png';
  renderWithPersonalSettings(
    <TooltipProvider>
      <div className="flex h-96 w-72 flex-col">
        <FileTree />
      </div>
      <OpenFileUploadView path={path} />
    </TooltipProvider>,
  );
  await waitFor(() => expect(sidebarRow('docs/')).not.toBeNull());
  await userEvent.click(folderCaret('docs/'));
  await waitFor(() => expect(sidebarRow('docs/guide.md')).not.toBeNull());
  const handed = await startCloudSidebarUpload(
    new File([assetBytes('png')], 'shot.png', { type: 'image/png' }),
    'docs',
    getBrainScopeSignal(),
  );

  await waitFor(() => expect(sidebarMark(path)).toBe('spinner'));
  expect(openFileReads()).toBe('retrying');
  expect(cloud.createsSent()).toBe(1);
  expect(retryWaits).toHaveLength(1);
  for (const kind of ['light', 'dark'] as const) {
    applyTheme({ id: 'default', kind });
    const ring = sidebarRow(path)?.querySelector('[data-ok-status-mark="spinner"] > span');
    expect(ring).toBeVisible();
  }

  await act(async () => {
    endRetryWait();
    await vi.waitFor(() => expect(cloud.createsSent()).toBe(2));
  });

  expect(sidebarMark(path)).toBe('spinner');
  expect(openFileReads()).toBe('retrying');

  await act(async () => {
    cloud.acceptResentCreate();
    expect(await handed.settled).toEqual({ kind: 'uploaded' });
  });

  expect(openFileReads()).not.toBe('retrying');
  expect(sidebarRow(path)?.getAttribute('data-ok-upload-state')).not.toBe('retrying');
  expect(sidebarRow(path)?.getAttribute('aria-description')).not.toBe(
    "It's trying again on its own.",
  );
});

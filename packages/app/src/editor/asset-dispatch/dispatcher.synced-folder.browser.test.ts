import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type DesktopCloudHost,
  type DesktopCloudHostOptions,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { subscribeSyncedFolderActive, syncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { activateAssetLink, openAssetLinkInNewTab } from '../internal-link-helpers.ts';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache.ts';
import { dispatchAssetClick } from './dispatcher.ts';
import { assetViewerRegistry } from './registry.ts';
import type { AssetClickContext } from './types.ts';

const REPORT: AssetClickContext = {
  url: '/v1/brains/local/assets/download?path=reports%2FQ3.docx',
  brainRelPath: 'reports/Q3.docx',
  ext: 'docx',
  title: 'Q3.docx',
  forceOsDelegation: false,
};

const MISSING_COPY_REFUSALS = [
  'not-in-folder',
  'not-found',
  'folder-missing',
  'not-bound',
  'not-running',
] as const;

const SYNC_STOPS = [
  { change: 'the folder is unlinked', apply: (host: DesktopCloudHost) => host.setBound(false) },
  { change: 'the sync agent stops', apply: (host: DesktopCloudHost) => host.setAgent('stopped') },
] as const;

type Notice = readonly ['info' | 'error', string];

function recordNotices(): Notice[] {
  const notices: Notice[] = [];
  const publish = toast.show;
  vi.spyOn(toast, 'show').mockImplementation((notice) => {
    if (notice.tone === 'info' || notice.tone === 'error') {
      notices.push([notice.tone, String(notice.title)]);
    }
    return publish(notice);
  });
  return notices;
}

interface ClickOutcomes {
  readonly downloaded: (readonly [string, string])[];
  readonly openedInApp: string[];
}

async function syncedCloudWindow(
  options: Partial<DesktopCloudHostOptions> = {},
): Promise<DesktopCloudHost> {
  const host = installDesktopCloudHost({ bound: true, agent: 'running', ...options });
  const stop = subscribeSyncedFolderActive(() => {});
  onTestFinished(() => {
    stop();
    host.uninstall();
  });
  await vi.waitFor(() => expect(syncedFolderActive()).toBe(true));
  return host;
}

async function click(context: AssetClickContext): Promise<ClickOutcomes> {
  const outcomes: ClickOutcomes = { downloaded: [], openedInApp: [] };
  await dispatchAssetClick(context, {
    download: (url, fileName) => outcomes.downloaded.push([url, fileName]),
    openUrl: (url) => outcomes.openedInApp.push(url),
  });
  return outcomes;
}

beforeEach(() => {
  assetViewerRegistry.clearForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function listTextDocument(documentPath: string): void {
  setPageListCache({
    pages: new Set([documentPath]),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pagesByBasename: new Map(),
    pageExtensions: new Map([[documentPath, '']]),
  });
  onTestFinished(__resetPageListCacheForTests);
}

describe('a non-viewer asset click in a cloud window whose folder sync runs', () => {
  test('a click on a code, config or data file that is a document opens the synced copy of that document', async () => {
    const host = await syncedCloudWindow();
    listTextDocument('reports/data.csv');

    const outcomes = await click({
      url: '/v1/brains/local/assets/download?path=reports%2Fdata.csv',
      brainRelPath: 'reports/data.csv',
      ext: 'csv',
      title: 'data.csv',
      forceOsDelegation: false,
    });

    expect({ opened: host.syncedOpens, ...outcomes }).toEqual({
      opened: [{ kind: 'document', documentPath: 'reports/data.csv' }],
      downloaded: [],
      openedInApp: [],
    });
  });

  test('opens the synced copy in its default app and downloads nothing', async () => {
    const host = await syncedCloudWindow();

    const outcomes = await click(REPORT);

    expect({ outcomes, opened: host.syncedOpens, revealed: host.syncedReveals }).toEqual({
      outcomes: { downloaded: [], openedInApp: [] },
      opened: [{ kind: 'asset', relPath: 'reports/Q3.docx' }],
      revealed: [],
    });
  });

  test.each(MISSING_COPY_REFUSALS)(
    'refused as %s, it downloads as today and shows no message of its own',
    async (reason) => {
      const notices = recordNotices();
      const host = await syncedCloudWindow();
      host.answerSyncedOpen({ ok: false, reason });

      const outcomes = await click(REPORT);

      expect({ outcomes, revealed: host.syncedReveals, notices }).toEqual({
        outcomes: { downloaded: [[REPORT.url, 'Q3.docx']], openedInApp: [] },
        revealed: [],
        notices: [],
      });
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'reports/Q3.docx' }]);
    },
  );

  test.each(['extension-blocked', 'not-a-file'] as const)(
    'refused as %s, it reveals the synced copy instead, as the local dispatcher does',
    async (reason) => {
      const host = await syncedCloudWindow();
      host.answerSyncedOpen({ ok: false, reason });

      const outcomes = await click({ ...REPORT, brainRelPath: 'art/logo.svg', ext: 'svg' });

      expect({ outcomes, revealed: host.syncedReveals }).toEqual({
        outcomes: { downloaded: [], openedInApp: [] },
        revealed: [{ kind: 'asset', relPath: 'art/logo.svg' }],
      });
    },
  );

  test.each([
    ['path-escape', "This path points outside the folder, so it's left alone"],
    ['disk', 'Could not open Q3.docx. Try opening it manually.'],
    ['busy', 'Folder sync is busy. Try again in a moment.'],
    ['error', "Folder sync couldn't do that. Try again."],
  ] as const)(
    'refused as %s, it says what failed and downloads nothing',
    async (reason, notice) => {
      const notices = recordNotices();
      const host = await syncedCloudWindow();
      host.answerSyncedOpen({ ok: false, reason });

      const outcomes = await click(REPORT);

      expect({ outcomes, revealed: host.syncedReveals, notices }).toEqual({
        outcomes: { downloaded: [], openedInApp: [] },
        revealed: [],
        notices: [['error', notice]],
      });
    },
  );

  test.each(SYNC_STOPS)(
    'once $change, it downloads as today without asking for the synced copy',
    async ({ apply }) => {
      const host = await syncedCloudWindow();
      apply(host);
      expect(syncedFolderActive()).toBe(false);

      const outcomes = await click(REPORT);

      expect({ outcomes, opened: host.syncedOpens }).toEqual({
        outcomes: { downloaded: [[REPORT.url, 'Q3.docx']], openedInApp: [] },
        opened: [],
      });
    },
  );
});

const MANUAL = {
  url: '/v1/brains/local/assets/download?path=docs%2Fmanual.pdf',
  brainRelPath: 'docs/manual.pdf',
  ext: 'pdf',
  title: 'manual.pdf',
};

function recordTabs(): string[] {
  const tabs: string[] = [];
  vi.spyOn(window, 'open').mockImplementation((url) => {
    tabs.push(String(url));
    return null;
  });
  return tabs;
}

describe('Cmd/Ctrl-click and middle-click on an asset link in a cloud window whose folder sync runs', () => {
  test('opens the synced copy in its default app and opens no tab', async () => {
    const tabs = recordTabs();
    const host = await syncedCloudWindow();

    activateAssetLink({ ...MANUAL, newTab: true });

    await vi.waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'docs/manual.pdf' }]),
    );
    expect(tabs).toEqual([]);
  });

  test("an asset the sync agent has not put on disk keeps today's in-app route", async () => {
    const tabs = recordTabs();
    const host = await syncedCloudWindow();
    host.answerSyncedOpen({ ok: false, reason: 'not-in-folder' });

    activateAssetLink({ ...MANUAL, newTab: true });

    await vi.waitFor(() => expect(tabs).toEqual(['#/__asset__/docs/manual.pdf']));
    expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'docs/manual.pdf' }]);
  });

  test('an Excalidraw board keeps opening in the app, as in local windows', async () => {
    const tabs = recordTabs();
    const host = await syncedCloudWindow();

    activateAssetLink({
      url: '/v1/brains/local/assets/download?path=docs%2Fboard.excalidraw',
      brainRelPath: 'docs/board.excalidraw',
      ext: 'excalidraw',
      title: 'board.excalidraw',
      newTab: true,
    });

    await vi.waitFor(() => expect(tabs).toEqual(['#/__asset__/docs/board.excalidraw']));
    expect(host.syncedOpens).toEqual([]);
  });

  test.each(SYNC_STOPS)("once $change, it keeps today's in-app route", async ({ apply }) => {
    const tabs = recordTabs();
    const host = await syncedCloudWindow();
    apply(host);

    activateAssetLink({ ...MANUAL, newTab: true });

    await vi.waitFor(() => expect(tabs).toEqual(['#/__asset__/docs/manual.pdf']));
    expect(host.syncedOpens).toEqual([]);
  });

  test('Open in new tab keeps the asset in the app and asks for no synced copy', async () => {
    const tabs = recordTabs();
    const host = await syncedCloudWindow();

    openAssetLinkInNewTab(MANUAL);

    await vi.waitFor(() => expect(tabs).toEqual(['#/__asset__/docs/manual.pdf']));
    expect(host.syncedOpens).toEqual([]);
  });
});

import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useEffect, useEffectEvent } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent as browserUser, page } from 'vitest/browser';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { invalidateResource, loadResource } from '@/lib/data/resource';
import type { SiteFailureReason, SitePage, SiteResult, SiteSnapshot } from '@/lib/publish/site-api';
import { shareBrain } from '@/lib/share/share-reads';
import { type Notice, type NoticeTone, type ToastId, toast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { clickAndFlush } from '../../../tests/foundation/controlled-time.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { DocumentPageActions } from '../DocumentPageActions';
import { DocumentShare } from '../share/DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  type FakeRole,
  fakeShareApi,
  SARAH,
} from '../share/share-api.test-helper';
import { PublishSiteProvider, usePublishDocument } from './PublishSite';

const PUBLISHED_AT = Date.parse('2026-10-20T09:00:00.000Z');
const MINUTE = 60_000;
const PAGE_ID = '9d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88';

const LIVE_PAGE: SitePage = {
  id: PAGE_ID,
  documentId: DOCUMENT_ID,
  documentPath: null,
  url: `https://handbook-calm-river.openknowledge.page/${PAGE_ID}`,
  title: 'Roadmap',
  status: 'published',
  liveSnapshotId: 'n1',
  liveSourceHash: null,
  lastSnapshotId: 'n1',
  publishedAt: new Date(PUBLISHED_AT).toISOString(),
  unpublishedAt: null,
  publishedBy: { userId: 'user-dima', name: 'Dima', image: null, email: 'dima@example.test' },
  createdAt: new Date(PUBLISHED_AT).toISOString(),
};

function pageWith(change: Partial<SitePage>): SitePage {
  return { ...LIVE_PAGE, ...change };
}

const UNPUBLISHED_PAGE = pageWith({
  status: 'unpublished',
  liveSnapshotId: null,
  publishedBy: null,
  unpublishedAt: new Date(PUBLISHED_AT + MINUTE).toISOString(),
});
const REPUBLISHING_PAGE = pageWith({ status: 'publishing', lastSnapshotId: 'n2' });
const REPUBLISHED_PAGE = pageWith({ liveSnapshotId: 'n2', lastSnapshotId: 'n2' });
const LIVE_SNAPSHOT: SiteSnapshot = {
  id: 'n2',
  siteId: 'site-handbook',
  pageId: PAGE_ID,
  status: 'ready',
  url: LIVE_PAGE.url,
  errorCode: null,
  startedAt: new Date(PUBLISHED_AT).toISOString(),
  endedAt: new Date(PUBLISHED_AT + MINUTE).toISOString(),
};
const ACCEPTED: SiteSnapshot = {
  ...LIVE_SNAPSHOT,
  status: 'queued',
  url: null,
  endedAt: null,
};
const GAVE_UP: SiteResult<SiteSnapshot> = { ok: false, reason: 'unreachable', status: null };
const UNCONFIRMED =
  "Could not confirm the change. Check the page's publish status before trying again.";
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;
const EMPTY_SOURCE_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const LINK_WARNING =
  'Some links are shown as plain text on the published page. Review the page before sharing.';
const LINK_ENTRY = { code: 'site_link_unavailable', detail: LINK_WARNING } as const;

function useFakeClock() {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(PUBLISHED_AT + MINUTE);
}

const reads = vi.hoisted(() => ({
  failures: 0,
  failureReason: 'unavailable' as SiteFailureReason,
  page: null as SitePage | null,
  hold: undefined as Promise<void> | undefined,
  started: 0,
  answered: 0,
}));

const snapshots = vi.hoisted(() => ({
  wait: vi.fn(),
  read: vi.fn(),
}));

const writes = vi.hoisted(() => ({
  publishPage: vi.fn(),
  unpublishPage: vi.fn(),
}));

const published = vi.hoisted(() => vi.fn<(notice: Notice, id: ToastId) => void>());

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        const id = actual.toast.show(notice);
        published(notice, id);
        return id;
      },
    },
  };
});

function receipts(tone: NoticeTone) {
  return published.mock.calls.flatMap(([notice]) => {
    if (notice.tone !== tone) return [];
    return [
      notice.description === undefined
        ? notice
        : {
            ...notice,
            description: renderedMessageText(notice.description),
          },
    ];
  });
}

function renderNotices() {
  return render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
    </I18nProvider>,
  );
}

vi.mock('@/lib/publish/site-api', () => ({
  readPageForDocument: async () => {
    reads.started += 1;
    await reads.hold;
    reads.answered += 1;
    if (reads.failures === 0) return { ok: true, value: reads.page };
    reads.failures -= 1;
    return { ok: false, reason: reads.failureReason, status: null };
  },
  waitForSnapshot: snapshots.wait,
  readSnapshot: snapshots.read,
  publishPage: writes.publishPage,
  unpublishPage: writes.unpublishPage,
}));

const summary = vi.hoisted(() => ({
  title: 'Roadmap',
  description: 'The plan for the quarter.',
  failures: 0,
}));

vi.mock('@/lib/publish/page-summary', () => ({
  pageSummaryOf: async () => {
    if (summary.failures > 0) {
      summary.failures -= 1;
      throw new Error('summary unavailable');
    }
    return { title: summary.title, description: summary.description };
  },
}));

vi.mock('@/lib/publish/card', () => ({
  drawCard: async () => 'data:image/png;base64,AAAA',
}));

vi.mock('@/hooks/use-mention-name', () => ({
  useMentionName: () => () => 'Unknown',
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ principal: { id: SARAH.userId } }),
}));

let provider: HocuspocusProvider;

beforeAll(() => {
  installShellClients();
});

beforeAll(async () => {
  await Promise.all([import('@/lib/publish/page-summary'), import('@/lib/publish/card')]);
});

beforeEach(() => {
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  setBrowserBrainId(BRAIN_ID);
  initializeBrainScope({ brainPath: BRAIN_PATH });
  window.history.pushState(null, '', `${BRAIN_PATH}/roadmap`);
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  provider = { document } as unknown as HocuspocusProvider;
  reads.failures = 0;
  reads.failureReason = 'unavailable';
  reads.page = LIVE_PAGE;
  reads.hold = undefined;
  reads.started = 0;
  reads.answered = 0;
  summary.title = 'Roadmap';
  summary.description = 'The plan for the quarter.';
  summary.failures = 0;
  snapshots.wait.mockReset();
  snapshots.wait.mockImplementation(() => new Promise(() => {}));
  snapshots.read.mockReset();
  snapshots.read.mockResolvedValue({ ok: true, value: LIVE_SNAPSHOT });
  writes.publishPage.mockReset();
  writes.unpublishPage.mockReset();
  published.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(PUBLISHED_AT + MINUTE);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

function Wrap({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <PublishSiteProvider>{children}</PublishSiteProvider>
      </TooltipProvider>
    </I18nProvider>
  );
}

function shareDialog(docName: string | null) {
  return (
    <Wrap>{docName === null ? null : <DocumentShare docName={docName} provider={provider} />}</Wrap>
  );
}

function renderShare(role: FakeRole = 'owner', docName = 'roadmap') {
  vi.stubGlobal('fetch', vi.fn(fakeShareApi({ role, audience: 'restricted', access: [] }).fetch));
  return render(shareDialog(docName));
}

function Probe({
  docName,
  docId = DOCUMENT_ID,
  shown = false,
}: {
  docName: string;
  docId?: string | null;
  shown?: boolean;
}) {
  const publish = usePublishDocument(docName, docId, provider, true);
  const showTab = useEffectEvent(() => publish.showTab());
  useEffect(() => {
    if (shown) showTab();
  }, [shown]);
  return (
    <span
      data-testid="publish-probe"
      data-attempt={publish.attempt.kind}
      data-indicator={publish.indicator ?? 'none'}
      data-live-snapshot={publish.page?.liveSnapshotId}
    />
  );
}

function probe(docName: string | null, shown = false) {
  return <Wrap>{docName === null ? null : <Probe docName={docName} shown={shown} />}</Wrap>;
}

function renderProbe() {
  return render(probe('roadmap'));
}

async function openPublishTab(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByTestId('share-control'));
  const dialog = await screen.findByTestId('share-dialog');
  await userEvent.click(within(dialog).getByRole('tab', { name: 'Publish' }));
  return within(dialog).findByTestId('publish-tab');
}

async function closeDialog() {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
}

async function liveStatus(): Promise<string> {
  await openPublishTab();
  return (await screen.findByTestId('publish-status')).textContent ?? '';
}

describe('the Share button of a published page', () => {
  test('names the live publication in the Share control', async () => {
    renderShare();

    const published = await screen.findByTestId('share-control-published');
    expect(published).toHaveAttribute('data-state', 'live');
    expect(published.querySelector('svg')).toBeVisible();
    expect(screen.getByTestId('share-control').querySelector('svg[data-audience]')).toBeNull();
    expect(screen.getByTestId('share-control')).toHaveAccessibleName('Share. Published to the web');
  });

  test('names the failure in the Share control while the last published version remains live', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValueOnce({
      ok: true,
      value: { ...LIVE_SNAPSHOT, status: 'failed', url: null, errorCode: 'page_refused' },
    });
    renderShare();

    await waitFor(() =>
      expect(screen.getByTestId('share-control-published')).toHaveAttribute('data-state', 'failed'),
    );
    expect(screen.getByTestId('share-control')).toHaveAccessibleName(
      'Share. Published to the web · Publish failed',
    );
  });

  test.for([
    { status: 'live', name: 'Share. Published to the web' },
    { status: 'failed', name: 'Share. Published to the web · Publish failed' },
  ])('folded Share names the $status publication', async ({ status, name }) => {
    if (status === 'failed') {
      reads.page = REPUBLISHING_PAGE;
      snapshots.wait.mockResolvedValueOnce({
        ok: true,
        value: { ...LIVE_SNAPSHOT, status: 'failed', url: null, errorCode: 'page_refused' },
      });
    }
    vi.stubGlobal(
      'fetch',
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }).fetch,
    );
    render(
      <Wrap>
        <QueryClientProvider client={queryClient}>
          <div style={{ width: 48 }}>
            <DocumentShare docName="roadmap" provider={provider}>
              {(sharing) => (
                <DocumentPageActions
                  activeDocName="roadmap.md"
                  isSourceMode={false}
                  sourceDisabled={false}
                  onModeChange={() => {}}
                  showAddPropertyButton
                  onAddProperty={() => {}}
                  sharing={sharing}
                />
              )}
            </DocumentShare>
          </div>
        </QueryClientProvider>
      </Wrap>,
    );
    const more = page.getByRole('button', { name: 'More actions', exact: true });
    await browserUser.click(more);
    await expect.element(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
  });

  test.each([
    ['was never published', null],
    ['was unpublished', UNPUBLISHED_PAGE],
    ['failed its first publish', pageWith({ status: 'failed', liveSnapshotId: null })],
  ])('keeps the audience in the Share name when the page %s', async (_name, publication) => {
    reads.page = publication;
    renderShare();

    const button = await screen.findByTestId('share-control');
    await vi.waitFor(() => expect(reads.answered).toBeGreaterThan(0));
    await waitFor(() => expect(button).toHaveAccessibleName('Share. Only people with access'));
    expect(screen.queryByTestId('share-control-published')).toBeNull();
  });

  test('opens on the Share tab even when the page is live', async () => {
    renderShare();
    await screen.findByTestId('share-control-published');

    await userEvent.click(screen.getByTestId('share-control'));

    const dialog = await screen.findByTestId('share-dialog');
    expect(within(dialog).getByRole('tab', { name: 'Share' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});

describe('the Publish tab of a live page', () => {
  test('keeps the known publication time when confirmation refresh fails', async ({
    onTestFinished,
  }) => {
    reads.page = REPUBLISHING_PAGE;
    const live = Promise.withResolvers<void>();
    onTestFinished(() => live.resolve());
    snapshots.wait.mockImplementationOnce(async () => {
      await live.promise;
      return { ok: true, value: LIVE_SNAPSHOT };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }).fetch),
    );
    render(
      <Wrap>
        <DocumentShare docName="roadmap" provider={provider} />
        <Probe docName="roadmap" />
      </Wrap>,
    );
    const observation = screen.getByTestId('publish-probe');
    await waitFor(() => expect(observation).toHaveAttribute('data-live-snapshot', 'n1'));
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(1));
    reads.page = REPUBLISHED_PAGE;
    const tab = await openPublishTab();
    await waitFor(() => expect(observation).toHaveAttribute('data-live-snapshot', 'n2'));
    const status = within(tab).getByTestId('publish-status');
    expect(status.textContent).toBe('Live · Published 1 minute ago');

    reads.failures = 1;
    live.resolve();

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: 'Roadmap',
      }),
    );
    expect(reads.failures).toBe(0);
    expect(status.textContent).toBe('Live · Published 1 minute ago');
    expect(screen.getByRole('button', { name: 'Publish changes' })).toBeEnabled();
  });

  test('says how long ago the page was published each time it opens', async () => {
    renderShare();

    expect(await liveStatus()).toBe('Live · Published 1 minute ago');

    await closeDialog();
    vi.setSystemTime(PUBLISHED_AT + 120 * MINUTE);

    expect(await liveStatus()).toBe('Live · Published 2 hours ago');
  });

  test('offers the address to copy and open', async () => {
    renderShare();
    const tab = await openPublishTab();

    expect(await within(tab).findByRole('textbox', { name: 'Page address' })).toHaveValue(
      LIVE_PAGE.url,
    );
    expect(within(tab).getByRole('link', { name: 'Open page' })).toHaveAttribute(
      'href',
      LIVE_PAGE.url,
    );
    expect(within(tab).getByRole('button', { name: 'Copy link' })).toBeVisible();
  });

  test('copying the address says "Copied" at its button and shows no toast', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    renderShare();
    const tab = await openPublishTab();
    await within(tab).findByRole('textbox', { name: 'Page address' });
    const button = within(tab).getByRole('button', { name: 'Copy link' });
    useFakeClock();

    await clickAndFlush(button);

    expect(
      within(tab)
        .getAllByRole('status')
        .map((status) => status.textContent),
    ).toContain('Copied');
    expect(written.mock.calls).toEqual([[LIVE_PAGE.url]]);
    expect(within(tab).getByRole('button', { name: 'Copy link' })).toBeVisible();
    expect(receipts('success')).toEqual([]);
  });

  test('a refused copy selects the address and says how to copy it by hand', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    renderShare();
    const tab = await openPublishTab();
    const address = await within(tab).findByRole('textbox', { name: 'Page address' });
    const url = LIVE_PAGE.url;

    await userEvent.click(within(tab).getByRole('button', { name: 'Copy link' }));

    await waitFor(() => expect(document.activeElement).toBe(address));
    expect(address).toHaveProperty('selectionStart', 0);
    expect(address).toHaveProperty('selectionEnd', url.length);
    const lines = within(tab).getAllByText(
      (_content, element) =>
        element?.tagName === 'P' && MANUAL_COPY_INSTRUCTION.test(element.textContent ?? ''),
    );
    expect(lines.filter((line) => line.checkVisibility())).toHaveLength(1);
    expect(within(tab).getByRole('button', { name: 'Copy link' })).toHaveAttribute(
      'data-copy-state',
      'failed',
    );
    expect(receipts('error')).toEqual([]);
  });

  test('publishes changes and keeps focus on Publish changes', async () => {
    writes.publishPage.mockImplementation(async () => {
      reads.page = REPUBLISHING_PAGE;
      return { ok: true, value: ACCEPTED };
    });
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: LIVE_SNAPSHOT };
    });
    renderShare();
    await openPublishTab();

    const publishChanges = await screen.findByRole('button', { name: 'Publish changes' });
    await userEvent.click(publishChanges);

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: 'Roadmap',
      }),
    );
    expect(writes.publishPage).toHaveBeenCalledWith(
      expect.objectContaining({
        brainId: BRAIN_ID,
        documentId: DOCUMENT_ID,
        idempotencyKey: expect.any(String),
      }),
      expect.any(AbortSignal),
    );
    await waitFor(() => expect(publishChanges).toHaveTextContent('Publish changes'));
    expect(publishChanges).toHaveFocus();
  });

  test('unpublishes after the confirmation and offers to publish again', async () => {
    writes.unpublishPage.mockResolvedValue({ ok: true, value: UNPUBLISHED_PAGE });
    renderShare();
    await openPublishTab();

    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    const dialog = screen.getByTestId('share-dialog');
    expect(within(dialog).getByRole('heading', { name: 'Unpublish roadmap?' })).toBeVisible();
    expect(within(dialog).getByTestId('unpublish-description').textContent).toBe(
      'Visitors will see a not-found page within a few minutes. The address stays reserved for this page.',
    );
    expect(within(dialog).queryByRole('tab')).toBeNull();
    const keep = within(dialog).getByRole('button', { name: 'Keep published' });
    expect(keep).toHaveFocus();
    expect(keep).toHaveAccessibleDescription(
      'Visitors will see a not-found page within a few minutes. The address stays reserved for this page.',
    );
    const before = reads.started;
    await userEvent.click(within(dialog).getByTestId('unpublish-confirm'));

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({ title: 'Page unpublished', tone: 'success' }),
    );
    expect(writes.unpublishPage).toHaveBeenCalledWith({ brainId: BRAIN_ID, pageId: PAGE_ID });
    expect(within(dialog).getByRole('tab', { name: 'Publish' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const publishPage = await screen.findByRole('button', { name: 'Publish page' });
    await waitFor(() => expect(publishPage).toHaveFocus());
    expect(screen.queryByTestId('share-control-published')).toBeNull();
    expect(reads.started).toBe(before);
  });

  test('returns focus to Unpublish when the page was published again before the unpublish landed', async () => {
    reads.page = pageWith({ liveSourceHash: EMPTY_SOURCE_HASH });
    writes.unpublishPage.mockResolvedValue({ ok: true, value: REPUBLISHED_PAGE });
    renderShare();
    const tab = await openPublishTab();
    await waitFor(() => expect(tab).toHaveAttribute('data-edits', 'current'));

    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    const before = reads.started;
    await userEvent.click(screen.getByTestId('unpublish-confirm'));

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: 'The page was published again in the meantime, so it stays live.',
        tone: 'warning',
      }),
    );
    await waitFor(() => expect(screen.getByTestId('publish-unpublish')).toHaveFocus());
    expect(screen.getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(screen.getByTestId('publish-tab')).toHaveAttribute('data-edits', 'unknown');
    expect(reads.started).toBe(before);
    expect(receipts('success')).toEqual([]);
  });

  test.for(['read first', 'unpublish first', 'refresh failed'])(
    'reconciles a newer publication with an overlapping unpublish answer: %s',
    async (order, { onTestFinished }) => {
      const tabRead = Promise.withResolvers<void>();
      const unpublish = Promise.withResolvers<SiteResult<SitePage>>();
      onTestFinished(() => tabRead.resolve());
      writes.unpublishPage.mockReturnValue(unpublish.promise);
      renderShare();
      await screen.findByTestId('share-control-published');
      reads.hold = tabRead.promise;
      await openPublishTab();
      await vi.waitFor(() => expect(reads.started).toBe(2));
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));
      expect(writes.unpublishPage).toHaveBeenCalledTimes(1);

      reads.hold = undefined;
      reads.page = { ...REPUBLISHED_PAGE, liveSourceHash: EMPTY_SOURCE_HASH };
      if (order !== 'unpublish first') {
        tabRead.resolve();
        await vi.waitFor(() => expect(reads.answered).toBe(2));
        reads.page = { ...UNPUBLISHED_PAGE, lastSnapshotId: 'n2' };
        if (order === 'refresh failed') reads.failures = 1;
        unpublish.resolve({ ok: true, value: reads.page });
        if (order === 'refresh failed') {
          await waitFor(() => expect(screen.queryByTestId('unpublish-confirm')).toBeNull());
          await waitFor(() => expect(screen.getByTestId('publish-unpublish')).toHaveFocus());
          expect(receipts('warning')).toContainEqual({ title: UNCONFIRMED, tone: 'warning' });
          expect(receipts('success')).toEqual([]);
          return;
        }
        await screen.findByRole('button', { name: 'Publish page' });
        expect(receipts('success')).toContainEqual({ title: 'Page unpublished', tone: 'success' });
        expect(receipts('warning')).toEqual([]);
      } else {
        unpublish.resolve({ ok: true, value: UNPUBLISHED_PAGE });
        await vi.waitFor(() => expect(reads.started).toBe(3));
        tabRead.resolve();
        await vi.waitFor(() => expect(reads.answered).toBe(3));
        await screen.findByRole('button', { name: 'Unpublish' });
        expect(receipts('warning')).toContainEqual({
          title: 'The page was published again in the meantime, so it stays live.',
          tone: 'warning',
        });
        expect(receipts('success')).toEqual([]);
      }
    },
  );

  test.for([
    { reply: 'received', state: 'pending' },
    { reply: 'received', state: 'failed' },
    { reply: 'received', state: 'unpublished' },
    { reply: 'lost', state: 'unpublished' },
  ])(
    'uses the newer read when it supersedes the unpublish follow-up ($reply reply, $state)',
    async ({ reply, state }, { onTestFinished }) => {
      const followUp = Promise.withResolvers<void>();
      const newer = Promise.withResolvers<void>();
      onTestFinished(() => {
        followUp.resolve();
        newer.resolve();
      });
      writes.unpublishPage.mockResolvedValue(
        reply === 'lost'
          ? { ok: false, reason: 'unconfirmed', status: null }
          : { ok: true, value: UNPUBLISHED_PAGE },
      );
      const view = renderShare();
      await screen.findByTestId('share-control-published');
      reads.hold = followUp.promise;
      await openPublishTab();
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));
      await vi.waitFor(() => expect(reads.started).toBe(3));

      reads.hold = newer.promise;
      view.rerender(
        <Wrap>
          <DocumentShare docName="roadmap" provider={provider} />
          <Probe docName="roadmap" shown />
        </Wrap>,
      );
      await vi.waitFor(() => expect(reads.started).toBe(4));
      if (state !== 'pending') {
        if (state === 'failed') reads.failures = 1;
        reads.page = UNPUBLISHED_PAGE;
        newer.resolve();
        await vi.waitFor(() => expect(reads.answered).toBe(2));
      }
      reads.page = REPUBLISHED_PAGE;
      followUp.resolve();
      await waitFor(() => expect(screen.queryByTestId('unpublish-confirm')).toBeNull());
      expect(writes.unpublishPage).toHaveBeenCalledTimes(1);
      if (state === 'unpublished') {
        expect(receipts('success')).toContainEqual({ title: 'Page unpublished', tone: 'success' });
        expect(receipts('warning')).toEqual([]);
        expect(screen.getByRole('button', { name: 'Publish page' })).toBeVisible();
      } else {
        expect(receipts('warning')).toContainEqual({ title: UNCONFIRMED, tone: 'warning' });
        expect(receipts('success')).toEqual([]);
      }
    },
  );

  test.each([
    { status: 'publishing', liveSnapshotId: null },
    { status: 'publishing', liveSnapshotId: 'n2' },
    { status: 'failed', liveSnapshotId: null },
  ])(
    'closes the confirmation when a new build is $status with live snapshot $liveSnapshotId',
    async ({ status, liveSnapshotId }) => {
      writes.unpublishPage.mockResolvedValue({
        ok: true,
        value: pageWith({ status, liveSnapshotId, lastSnapshotId: 'n3' }),
      });
      renderShare();
      await openPublishTab();
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));

      await waitFor(() => expect(screen.queryByTestId('unpublish-confirm')).toBeNull());
      expect(receipts(liveSnapshotId === null ? 'success' : 'warning')).toContainEqual(
        liveSnapshotId === null
          ? { title: 'Page unpublished', tone: 'success' }
          : {
              title: 'The page was published again in the meantime, so it stays live.',
              tone: 'warning',
            },
      );
    },
  );

  test('a 503 on unpublish checks the page before reporting the result', async () => {
    writes.unpublishPage.mockImplementation(async () => {
      reads.page = UNPUBLISHED_PAGE;
      return { ok: false, reason: 'unavailable', status: 503 };
    });
    renderShare();
    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    await userEvent.click(screen.getByTestId('unpublish-confirm'));
    await screen.findByRole('button', { name: 'Publish page' });
    expect(receipts('success')).toContainEqual({ title: 'Page unpublished', tone: 'success' });
    expect(writes.unpublishPage).toHaveBeenCalledTimes(1);
  });

  test('keeps the confirmation open when unpublish answers an unknown status and the page still reads live', async () => {
    reads.page = pageWith({ liveSourceHash: EMPTY_SOURCE_HASH });
    writes.unpublishPage.mockResolvedValue({
      ok: true,
      value: pageWith({ status: 'unpublishing', lastSnapshotId: 'n2' }),
    });
    renderShare();
    const tab = await openPublishTab();
    await waitFor(() => expect(tab).toHaveAttribute('data-edits', 'current'));

    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    await userEvent.click(screen.getByTestId('unpublish-confirm'));

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({ title: UNCONFIRMED, tone: 'warning' }),
    );
    expect(receipts('success')).toEqual([]);
    expect(screen.getByTestId('unpublish-confirm')).toBeVisible();
  });

  test('a different live version cannot confirm what happened to an unanswered unpublish', async () => {
    writes.unpublishPage.mockImplementation(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: false, reason: 'unconfirmed', status: null };
    });
    renderShare();
    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    await userEvent.click(screen.getByTestId('unpublish-confirm'));

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({ title: UNCONFIRMED, tone: 'warning' }),
    );
    expect(screen.getByTestId('unpublish-confirm')).toBeVisible();
    expect(receipts('success')).toEqual([]);
  });

  test.each(['unpublished', 'taken_down', 'failed'])(
    'confirms an unknown unpublish response when the page now reads %s',
    async (status) => {
      writes.unpublishPage.mockImplementation(async () => {
        reads.page = { ...UNPUBLISHED_PAGE, status };
        return { ok: true, value: pageWith({ status: 'unpublishing' }) };
      });
      renderShare();
      await openPublishTab();

      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));

      await vi.waitFor(() =>
        expect(receipts('success')).toContainEqual({ title: 'Page unpublished', tone: 'success' }),
      );
      expect(receipts('warning')).toEqual([]);
    },
  );

  test('offers Unpublish for a page whose status the app does not know while a snapshot of it is live', async () => {
    reads.page = pageWith({ status: 'archived' });
    renderShare();
    await openPublishTab();

    expect(await screen.findByRole('button', { name: 'Unpublish' })).toBeVisible();
    expect(screen.getByTestId('publish-status').textContent).toMatch(/^Live/);
  });

  test('Keep published returns to the Publish tab with nothing sent', async () => {
    renderShare();
    await openPublishTab();

    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    await userEvent.click(screen.getByRole('button', { name: 'Keep published' }));

    const unpublish = await screen.findByRole('button', { name: 'Unpublish' });
    await waitFor(() => expect(unpublish).toHaveFocus());
    expect(screen.getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(writes.unpublishPage).not.toHaveBeenCalled();
  });

  test('shows no page preview', async () => {
    renderShare();
    const tab = await openPublishTab();

    await within(tab).findByTestId('publish-status');
    expect(within(tab).queryByTestId('publish-preview')).toBeNull();
  });

  test('keeps a no-retry failure until the dialog closes', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValueOnce({
      ok: true,
      value: { ...LIVE_SNAPSHOT, status: 'failed', url: null, errorCode: 'render_failed' },
    });
    renderShare();

    await vi.waitFor(() => expect(receipts('error').length).toBeGreaterThan(0));
    const failedTab = await openPublishTab();
    expect((await within(failedTab).findByRole('alert')).textContent).toContain(
      'could not be rendered',
    );
    expect(screen.queryByTestId('publish-changes')).toBeNull();

    await closeDialog();
    await userEvent.click(await screen.findByTestId('share-control'));
    const reopenedDialog = await screen.findByTestId('share-dialog');
    const sharePanel = within(reopenedDialog).getByRole('tabpanel');
    vi.spyOn(sharePanel, 'getAnimations').mockReturnValue([
      { pending: true, playState: 'running', finished: new Promise(() => {}) } as Animation,
    ]);
    await userEvent.click(within(reopenedDialog).getByRole('tab', { name: 'Publish' }));
    const publishTab = await within(reopenedDialog).findByTestId('publish-tab');
    expect(sharePanel).toHaveAttribute('inert', '');
    expect(sharePanel).toBeVisible();
    expect(publishTab).toBeVisible();
    expect((await within(publishTab).findByTestId('publish-status')).textContent).toMatch(/^Live/);
    expect(within(publishTab).queryByRole('alert')).toBeNull();
    expect(await screen.findByTestId('publish-changes')).toBeVisible();
  });

  test('shows the page unpublished when a read finds it is no longer live', async () => {
    renderShare();
    await screen.findByTestId('share-control-published');
    reads.page = UNPUBLISHED_PAGE;

    await openPublishTab();

    expect(await screen.findByRole('button', { name: 'Publish page' })).toBeVisible();
    expect(screen.queryByTestId('publish-status')).toBeNull();
  });
});

describe('the Publish tab of a page that is not live', () => {
  test('previews an empty page with placeholder lines', async () => {
    reads.page = null;
    summary.description = '';
    renderShare();
    const tab = await openPublishTab();

    const preview = await within(tab).findByTestId('publish-preview');
    await waitFor(() => expect(within(preview).getAllByText('Roadmap')).toHaveLength(2));
    expect(within(preview).queryByText('The plan for the quarter.')).toBeNull();
    expect(preview).toHaveAttribute('aria-hidden', 'true');
  });

  test('publishes the page and shows it live with what changed in it', async () => {
    reads.page = null;
    writes.publishPage.mockImplementation(async () => {
      reads.page = REPUBLISHING_PAGE;
      return { ok: true, value: ACCEPTED };
    });
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: { ...LIVE_SNAPSHOT, warnings: [LINK_ENTRY] } };
    });
    renderShare();
    const tab = await openPublishTab();
    expect(within(tab).getByText('Publish to web')).toBeVisible();
    expect(within(tab).getByText('Anyone with the link can view this page.')).toBeVisible();
    const preview = await within(tab).findByTestId('publish-preview');
    await waitFor(() =>
      expect(within(preview).getByText('The plan for the quarter.')).toBeInTheDocument(),
    );
    expect(within(preview).getAllByText('Roadmap')).toHaveLength(2);

    const publishedTitle = `Roadmap <br/> “${'roadmapمحلي'.repeat(14)}”`;
    summary.title = publishedTitle;
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    renderNotices();
    await userEvent.click(screen.getByRole('button', { name: 'Publish page' }));

    expect(await within(tab).findByTestId('publish-warnings')).toHaveTextContent(LINK_WARNING);
    expect(within(tab).getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(writes.publishPage).toHaveBeenCalledWith(
      expect.objectContaining({
        brainId: BRAIN_ID,
        documentId: DOCUMENT_ID,
        idempotencyKey: expect.any(String),
      }),
      expect.any(AbortSignal),
    );
    expect(receipts('success')).toContainEqual({
      title: 'Page published',
      tone: 'success',
      description: publishedTitle,
    });
    expect(await screen.findByTestId('share-control-published')).toHaveAttribute(
      'data-state',
      'live',
    );

    await closeDialog();
    const notice = page.getByRole('dialog', { name: 'Page published' });
    await expect.element(notice).toHaveAccessibleDescription(publishedTitle);
    await document.fonts.ready;
    await settleAnimations();
    const name = notice.getByText(publishedTitle, { exact: true }).element();
    expect(name.localName).toBe('bdi');
    const description = name.parentElement;
    if (description === null) throw new Error('Expected a notice description');
    expect(name.getClientRects().length).toBeGreaterThan(1);
    expect(description.scrollWidth).toBeLessThanOrEqual(description.clientWidth);
    expect(getComputedStyle(name).color).toBe(
      getComputedStyle(notice.getByRole('heading').element()).color,
    );
  });

  test('settles the preview on placeholder lines when the page summary cannot be drawn', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = null;
    summary.failures = 1;
    renderShare('owner', 'roadmap.md');
    const tab = await openPublishTab();

    const preview = await within(tab).findByTestId('publish-preview');
    await waitFor(() => expect(within(preview).getAllByText('roadmap')).toHaveLength(2));
    expect(within(preview).queryByText('The plan for the quarter.')).toBeNull();
  });

  test('says why a publish failed and publishes again from Try again', async () => {
    reads.page = pageWith({
      status: 'unpublished',
      liveSnapshotId: null,
      unpublishedAt: new Date(PUBLISHED_AT).toISOString(),
    });
    writes.publishPage
      .mockResolvedValueOnce({ ok: false, reason: 'publish-in-progress', status: 409 })
      .mockImplementationOnce(async () => {
        reads.page = REPUBLISHING_PAGE;
        return { ok: true, value: ACCEPTED };
      });
    renderShare();
    const tab = await openPublishTab();
    await within(tab).findByTestId('publish-preview');

    await userEvent.click(screen.getByRole('button', { name: 'Publish page' }));

    expect(await within(tab).findByRole('alert')).toHaveTextContent(
      'Another publish of this brain is still running. Try again in a moment.',
    );
    expect(screen.queryByTestId('share-control-published')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(writes.publishPage).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: 'Publishing' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(tab).queryByRole('alert')).toBeNull();
  });
});

describe('a member who is not a brain Owner', () => {
  test('disables publish actions when an Owner becomes an Editor while Publish stays open', async () => {
    renderShare();
    await openPublishTab();
    expect(await screen.findByRole('button', { name: 'Publish changes' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Unpublish' })).toBeVisible();
    expect(await loadResource(shareBrain, {})).toMatchObject({
      capabilities: expect.objectContaining({ delete: { allowed: true, reasons: [] } }),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'editor', audience: 'restricted', access: [] }).fetch),
    );
    await invalidateResource(shareBrain);
    expect(await loadResource(shareBrain, {})).toMatchObject({
      capabilities: expect.objectContaining({
        delete: { allowed: false, reasons: ['insufficient_role'] },
      }),
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Publish changes' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    });

    await closeDialog();
    await openPublishTab();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    expect(screen.getByRole('button', { name: 'Publish changes' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('dismisses an open Unpublish confirmation after demotion and keeps it closed after promotion', async () => {
    renderShare();
    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    expect(await screen.findByTestId('unpublish-confirm')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep published' })).toHaveFocus();

    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'editor', audience: 'restricted', access: [] }).fetch),
    );
    await invalidateResource(shareBrain);
    expect(await loadResource(shareBrain, {})).toMatchObject({
      capabilities: expect.objectContaining({
        delete: { allowed: false, reasons: ['insufficient_role'] },
      }),
    });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    expect(screen.queryByTestId('unpublish-confirm')).toBeNull();
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveFocus();
    expect(writes.unpublishPage).not.toHaveBeenCalled();

    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }).fetch),
    );
    await invalidateResource(shareBrain);
    expect(await screen.findByRole('button', { name: 'Publish changes' })).toBeVisible();
    expect(screen.queryByTestId('unpublish-confirm')).toBeNull();
    expect(writes.unpublishPage).not.toHaveBeenCalled();
  });

  test('keeps an Unpublish request visible through demotion until it settles', async () => {
    const pending = Promise.withResolvers<void>();
    writes.unpublishPage.mockImplementation(async () => {
      await pending.promise;
      reads.page = UNPUBLISHED_PAGE;
      return { ok: true, value: UNPUBLISHED_PAGE };
    });
    renderShare();
    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    await userEvent.click(await screen.findByTestId('unpublish-confirm'));

    try {
      notifyManager.setScheduler((notify) => notify());
      vi.stubGlobal(
        'fetch',
        vi.fn(fakeShareApi({ role: 'editor', audience: 'restricted', access: [] }).fetch),
      );
      await act(async () => {
        await invalidateResource(shareBrain);
      });
      expect(await loadResource(shareBrain, {})).toMatchObject({
        capabilities: expect.objectContaining({
          delete: { allowed: false, reasons: ['insufficient_role'] },
        }),
      });
      await waitFor(() =>
        expect(screen.getByTestId('unpublish-confirm')).toHaveTextContent('Unpublishing'),
      );
      expect(screen.getByTestId('unpublish-progress-status')).toHaveTextContent('Unpublishing');
    } finally {
      notifyManager.setScheduler(defaultScheduler);
      pending.resolve();
    }

    await waitFor(() => expect(screen.queryByTestId('unpublish-confirm')).toBeNull());
    const publish = await screen.findByRole('button', { name: 'Publish page' });
    expect(publish).toHaveAttribute('aria-disabled', 'true');
    expect(publish).toHaveFocus();
    expect(receipts('success')).toContainEqual({ title: 'Page unpublished', tone: 'success' });
  });

  test('gains publish actions when an Editor becomes an Owner while Publish stays open', async () => {
    renderShare('editor');
    await openPublishTab();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }).fetch),
    );
    await invalidateResource(shareBrain);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Publish changes' })).toHaveAttribute(
        'aria-disabled',
        'false',
      ),
    );
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'false',
    );
  });

  test('keeps the live address and explains inactive publish actions on hover and keyboard focus', async () => {
    renderShare('editor');
    expect(await screen.findByTestId('share-control-published')).toHaveAttribute(
      'data-state',
      'live',
    );

    const tab = await openPublishTab();

    const publish = await screen.findByRole('button', { name: 'Publish changes' });
    const unpublish = screen.getByRole('button', { name: 'Unpublish' });
    expect(publish).toHaveAttribute('aria-disabled', 'true');
    expect(unpublish).toHaveAttribute('aria-disabled', 'true');
    expect(within(tab).queryByText('Only brain owners can publish this page.')).toBeNull();

    await userEvent.hover(publish);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can publish this page.',
    );
    await userEvent.click(publish);
    expect(writes.publishPage).not.toHaveBeenCalled();
    await userEvent.unhover(publish);
    await userEvent.click(screen.getByRole('tab', { name: 'Publish' }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    screen.getByRole('link', { name: 'Open page' }).focus();
    await browserUser.tab();
    expect(unpublish).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can unpublish this page.',
    );
    await userEvent.keyboard('{Enter} ');
    await userEvent.click(unpublish);
    expect(screen.queryByTestId('unpublish-confirm')).toBeNull();
    expect(writes.unpublishPage).not.toHaveBeenCalled();
    expect(await within(tab).findByRole('textbox', { name: 'Page address' })).toHaveValue(
      LIVE_PAGE.url,
    );
    expect(within(tab).getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(screen.getByRole('button', { name: 'Publish changes' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByTestId('share-control-published')).toHaveAttribute('data-state', 'live');
  });

  test('waits for the live site before showing an editor the available actions', async () => {
    const pending = Promise.withResolvers<void>();
    reads.hold = pending.promise;
    renderShare('editor');

    try {
      const tab = await openPublishTab();
      expect(within(tab).getByRole('status')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByRole('button', { name: 'Publish page' })).toBeNull();
    } finally {
      pending.resolve();
    }

    expect(await screen.findByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('textbox', { name: 'Page address' })).toHaveValue(LIVE_PAGE.url);
  });

  test('can preview an unpublished page but cannot publish it', async () => {
    reads.page = null;
    renderShare('editor');

    const tab = await openPublishTab();

    expect(await within(tab).findByText('Publish to web')).toBeVisible();
    expect(within(tab).queryByRole('textbox', { name: 'Page address' })).toBeNull();
    const publish = screen.getByRole('button', { name: 'Publish page' });
    expect(publish).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(publish);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can publish this page.',
    );
    await userEvent.click(publish);
    expect(writes.publishPage).not.toHaveBeenCalled();
  });
});

describe('the page the tab reads', () => {
  test('waits for the document ID before reading the page', async () => {
    const view = render(
      <Wrap>
        <Probe docName="roadmap" docId={null} />
      </Wrap>,
    );
    expect(reads.started).toBe(0);

    view.rerender(probe('roadmap'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-live-snapshot', 'n1'),
    );
    expect(reads.started).toBe(1);
  });

  test('is read again when the tab opens after a read failed', async () => {
    reads.failures = 1;
    renderShare();
    await vi.waitFor(() => expect(reads.answered).toBe(1));

    await openPublishTab();

    expect((await screen.findByTestId('publish-status')).textContent).toMatch(/^Live/);
  });

  test.each([
    ['unavailable', 'Publishing is unavailable right now. Try again in a moment.'],
    ['forbidden', 'Publishing is unavailable right now. Try again in a moment.'],
    ['unauthenticated', 'Sign in again to publish this page.'],
  ] as const)(
    'says the site could not be read when the read fails with %s, and reads it again from Try again',
    async (reason, message) => {
      reads.failures = 2;
      reads.failureReason = reason;
      renderShare();
      await vi.waitFor(() => expect(reads.answered).toBe(1));

      const tab = await openPublishTab();

      expect((await within(tab).findByTestId('publish-read-failure')).textContent).toContain(
        message,
      );
      await userEvent.click(within(tab).getByRole('button', { name: 'Try again' }));
      expect((await within(tab).findByTestId('publish-status')).textContent).toMatch(/^Live/);
      expect(reads.answered).toBe(3);
    },
  );

  test.each(['owner', 'editor'] as const)(
    'keeps Try again focused during a site retry, then focuses the page action for an %s',
    async (role) => {
      reads.failures = 2;
      renderShare(role);
      await vi.waitFor(() => expect(reads.answered).toBe(1));
      const tab = await openPublishTab();
      await within(tab).findByTestId('publish-read-failure');
      const held = Promise.withResolvers<void>();
      reads.hold = held.promise;
      const tryAgain = within(tab).getByRole('button', { name: 'Try again' });

      await userEvent.click(tryAgain);

      await waitFor(() => expect(tryAgain).toHaveAttribute('aria-disabled', 'true'));
      expect(tryAgain).toHaveFocus();
      expect(within(tab).getByRole('status')).toHaveTextContent('Loading');
      held.resolve();
      expect((await within(tab).findByTestId('publish-status')).textContent).toMatch(/^Live/);
      await waitFor(() => expect(screen.getByTestId('publish-changes')).toHaveFocus());
    },
  );

  test('says so in the status region when Try again fails again', async () => {
    reads.failures = 3;
    renderShare();
    await vi.waitFor(() => expect(reads.answered).toBe(1));
    const tab = await openPublishTab();
    await within(tab).findByTestId('publish-read-failure');
    const held = Promise.withResolvers<void>();
    reads.hold = held.promise;

    await userEvent.click(within(tab).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(within(tab).getByRole('status')).toHaveTextContent('Loading'));
    held.resolve();

    await waitFor(() =>
      expect(within(tab).getByRole('status')).toHaveTextContent(
        'Publishing is unavailable right now. Try again in a moment.',
      ),
    );
    expect(within(tab).getByRole('button', { name: 'Try again' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  test('waits for shared permissions before offering Share or Publish', async () => {
    const pending = Promise.withResolvers<void>();
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      await pending.promise;
      return fake.fetch(input, init);
    });
    vi.stubGlobal('fetch', fetch);
    render(shareDialog('roadmap'));

    try {
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      expect(screen.queryByTestId('share-control')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Publish changes' })).toBeNull();
    } finally {
      pending.resolve();
    }

    await openPublishTab();
    expect(await screen.findByRole('button', { name: 'Publish changes' })).toBeVisible();
  });

  test.each(['owner', 'editor'] as const)(
    'offers Copy link after shared permissions fail and applies the recovered %s permission',
    async (role) => {
      const fake = fakeShareApi({ role, audience: 'restricted', access: [] });
      fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
      vi.stubGlobal('fetch', vi.fn(fake.fetch));
      render(shareDialog('roadmap'));

      expect(await screen.findByRole('button', { name: 'Copy link' })).toBeVisible();
      expect(screen.queryByTestId('share-control')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Publish changes' })).toBeNull();
      await invalidateResource(shareBrain);
      await openPublishTab();

      if (role === 'owner') {
        expect(await screen.findByRole('button', { name: 'Publish changes' })).toBeVisible();
        expect(screen.getByRole('button', { name: 'Unpublish' })).toBeVisible();
      } else {
        expect(await screen.findByRole('button', { name: 'Publish changes' })).toHaveAttribute(
          'aria-disabled',
          'true',
        );
        expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
          'aria-disabled',
          'true',
        );
      }
    },
  );

  test('is read again when the document changes', async () => {
    const view = renderProbe();
    await waitFor(() =>
      expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-indicator', 'live'),
    );

    reads.page = UNPUBLISHED_PAGE;
    view.rerender(probe('notes'));
    view.rerender(probe('roadmap'));

    await waitFor(() =>
      expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-indicator', 'none'),
    );
  });
});

describe('a build the app waits for', () => {
  test('keeps the first failed build off the live indicator when the site read fails', async () => {
    reads.page = pageWith({
      status: 'publishing',
      lastSnapshotId: LIVE_SNAPSHOT.id,
      liveSnapshotId: null,
      publishedAt: null,
      publishedBy: null,
    });
    snapshots.wait.mockImplementationOnce(async () => {
      reads.failures = 1;
      return { ok: true, value: { ...LIVE_SNAPSHOT, status: 'failed', url: null } };
    });
    renderProbe();
    const panel = screen.getByTestId('publish-probe');
    await waitFor(() => expect(panel).toHaveAttribute('data-attempt', 'failed'));
    expect(reads.failures).toBe(0);
    expect(panel).toHaveAttribute('data-indicator', 'none');
  });

  test('is followed by a later build of the same page started elsewhere', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: LIVE_SNAPSHOT };
    });
    const view = renderProbe();
    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: 'Roadmap',
      }),
    );
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-attempt', 'live');

    reads.page = pageWith({ status: 'publishing', liveSnapshotId: 'n2', lastSnapshotId: 'n3' });
    view.rerender(probe('notes'));
    view.rerender(probe('roadmap'));

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    expect(snapshots.wait.mock.calls[1]?.[1]).toBe('n3');
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-attempt', 'building');
  });

  test('reports a closed document’s build without using it as the live status on reopen', async () => {
    reads.page = REPUBLISHING_PAGE;
    const settle = Promise.withResolvers<SiteResult<SiteSnapshot>>();
    snapshots.wait.mockImplementationOnce(() => settle.promise);
    const view = renderProbe();
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(1));

    view.rerender(probe(null));
    reads.page = UNPUBLISHED_PAGE;
    reads.failures = 2;
    settle.resolve({ ok: true, value: LIVE_SNAPSHOT });

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: 'Roadmap',
      }),
    );
    expect(receipts('success')).toHaveLength(1);
    view.rerender(probe('roadmap'));
    await vi.waitFor(() => expect(reads.failures).toBe(0));
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-indicator', 'none');
  });

  test('is waited for again without reopening while the page still reads publishing', async () => {
    useFakeClock();
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValueOnce(GAVE_UP).mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: LIVE_SNAPSHOT };
    });
    renderProbe();
    await vi.waitFor(() => expect(reads.answered).toBe(2));
    expect(receipts('warning')).toEqual([]);
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-attempt', 'building');

    await vi.advanceTimersByTimeAsync(30_000);

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: 'Roadmap',
      }),
    );
    expect(snapshots.wait).toHaveBeenCalledTimes(2);
    expect(receipts('warning')).toEqual([]);
  });

  test('offers its changes in a toast that opens the Publish tab', async () => {
    renderNotices();
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: { ...LIVE_SNAPSHOT, warnings: [LINK_ENTRY] } };
    });
    renderShare();
    const notice = page.getByRole('dialog', { name: 'Page updated' });
    await notice.getByRole('button', { name: 'Show details' }).click();

    const dialog = await screen.findByTestId('share-dialog');
    expect(within(dialog).getByRole('tab', { name: 'Publish' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await within(dialog).findByTestId('publish-warnings')).toHaveTextContent(LINK_WARNING);

    await closeDialog();
    await waitFor(() => expect(screen.getByTestId('share-control')).toHaveFocus());
  });

  test('keeps the newer publish warning when an earlier dismissal arrives late', async ({
    onTestFinished,
  }) => {
    const clear = toast.clear;
    const dismissals: Array<() => void> = [];
    const heldClear = vi.spyOn(toast, 'clear').mockImplementationOnce((id) => {
      dismissals.push(() => clear(id));
    });
    onTestFinished(() => {
      heldClear.mockRestore();
      switchBrainScope(getBrainScope());
    });

    const warnings: SiteSnapshot['warnings'] = [LINK_ENTRY];
    const updated: SiteResult<SiteSnapshot> = { ok: true, value: { ...LIVE_SNAPSHOT, warnings } };
    const update = Promise.withResolvers<SiteResult<SiteSnapshot>>();
    onTestFinished(() => update.resolve(updated));
    reads.page = pageWith({ status: 'publishing', liveSnapshotId: null, lastSnapshotId: 'n1' });
    snapshots.wait
      .mockImplementationOnce(async () => {
        reads.page = LIVE_PAGE;
        return { ok: true, value: { ...LIVE_SNAPSHOT, id: 'n1', warnings } };
      })
      .mockReturnValueOnce(update.promise);
    writes.publishPage.mockImplementation(async () => {
      reads.page = REPUBLISHING_PAGE;
      return { ok: true, value: ACCEPTED };
    });

    renderNotices();
    renderShare();
    await screen.findByText('Page published');
    await openPublishTab();
    await closeDialog();
    expect(dismissals.length).toBeGreaterThan(0);

    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Publish changes' }));
    await screen.findByRole('button', { name: 'Publishing' });
    await closeDialog();
    reads.page = REPUBLISHED_PAGE;
    update.resolve(updated);
    await screen.findByText('Page updated');

    act(() => {
      for (const deliver of dismissals.splice(0)) deliver();
    });
    await expect
      .element(page.getByRole('dialog', { name: 'Page published' }))
      .not.toBeInTheDocument();
    const notices = screen.getByRole('region', { name: /^Notifications/ });
    const warningsWithDetails = within(notices)
      .queryAllByRole('dialog')
      .filter((notice) => within(notice).queryByRole('button', { name: 'Show details' }) !== null);
    expect(warningsWithDetails.map((notice) => notice.textContent)).toEqual([
      expect.stringContaining('Page updated'),
    ]);

    vi.useRealTimers();
    await userEvent.click(within(notices).getByRole('button', { name: 'Show details' }));
    const dialog = await screen.findByTestId('share-dialog');
    expect(within(dialog).getByRole('tab', { name: 'Publish' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await within(dialog).findByTestId('publish-warnings')).toHaveTextContent(LINK_WARNING);
  });

  test('offers its changes in a toast that closes when another project opens', async () => {
    renderNotices();
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: { ...LIVE_SNAPSHOT, warnings: [LINK_ENTRY] } };
    });
    renderProbe();
    const notice = page.getByRole('dialog', { name: 'Page updated' });
    await expect.element(notice.getByRole('button', { name: 'Show details' })).toBeVisible();
    const scope = getBrainScope();
    try {
      switchBrainScope({ brainPath: '/other-project' });
      await expect.element(notice).not.toBeInTheDocument();
    } finally {
      switchBrainScope(scope);
    }
  });

  test('logs a live build whose warnings could not be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return GAVE_UP;
    });
    snapshots.read.mockResolvedValue({ ok: false, reason: 'unavailable', status: 503 });
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: 'Roadmap',
      }),
    );
    expect(warn).toHaveBeenCalledWith(
      '[publish] the warnings of a live build could not be read',
      'unavailable',
      503,
    );
  });
});

describe('a build whose wait gave up', () => {
  test('keeps watching when opening the tab supersedes the build status read', async ({
    onTestFinished,
  }) => {
    useFakeClock();
    reads.page = REPUBLISHING_PAGE;
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    snapshots.wait.mockImplementationOnce(async () => {
      reads.hold = held.promise;
      return GAVE_UP;
    });
    const view = renderProbe();
    await vi.waitFor(() => expect(reads.started).toBe(2));
    reads.hold = undefined;
    view.rerender(probe('roadmap', true));
    await vi.waitFor(() => expect(reads.answered).toBe(2));
    held.resolve();

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    expect(receipts('warning')).toEqual([]);
  });

  test('is waited for again when the Publish tab opens again after the dialog closed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = pageWith({ status: 'publishing', liveSnapshotId: null, lastSnapshotId: 'n2' });
    const firstWait = Promise.withResolvers<SiteResult<SiteSnapshot>>();
    snapshots.wait.mockImplementationOnce(() => firstWait.promise);
    renderShare();
    await openPublishTab();
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(1));

    reads.failures = 1;
    firstWait.resolve(GAVE_UP);
    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: 'Roadmap',
      }),
    );
    await closeDialog();
    await openPublishTab();

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    expect(snapshots.wait.mock.calls[1]?.[1]).toBe('n2');
    expect(await screen.findByRole('button', { name: 'Publishing' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('ends unconfirmed once it has run past the allowance, without the server ending it', async () => {
    useFakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementation(
      async (_siteId: string, _snapshotId: string, _signal: AbortSignal, onRead) => {
        onRead?.({
          ...LIVE_SNAPSHOT,
          status: 'building',
          startedAt: new Date(Date.now() - 80 * MINUTE).toISOString(),
        });
        return GAVE_UP;
      },
    );
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: 'Roadmap',
      }),
    );
    expect(snapshots.wait).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[publish] the wait for a build ended unconfirmed: the build ran past the wait allowance',
      { brainId: BRAIN_ID, snapshotId: 'n2', minutesElapsed: 80 },
    );
  });

  test('waits again after a pause that doubles each round', async () => {
    useFakeClock();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValue(GAVE_UP);
    renderProbe();
    await vi.waitFor(() => expect(reads.answered).toBe(2));

    await vi.advanceTimersByTimeAsync(25_000);
    expect(snapshots.wait).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(reads.answered).toBe(3));

    await vi.advanceTimersByTimeAsync(50_000);
    expect(snapshots.wait).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(11_000);
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(3));
  });

  test('waits again at once when the Publish tab shows during a pause', async () => {
    useFakeClock();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValue(GAVE_UP);
    const view = renderProbe();
    await vi.waitFor(() => expect(reads.answered).toBe(2));
    expect(snapshots.wait).toHaveBeenCalledTimes(1);

    view.rerender(probe('roadmap', true));

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
  });

  test('waits again sooner than the full pause when the jitter is low', async () => {
    useFakeClock();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValue(GAVE_UP);
    renderProbe();
    await vi.waitFor(() => expect(reads.answered).toBe(2));

    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
  });

  test.each([
    [
      'the site read fails',
      { failures: 1, page: REPUBLISHING_PAGE },
      ['the site could not be read', { reason: 'unavailable', status: null }],
    ],
    [
      'the site shows the build no longer running',
      { failures: 0, page: pageWith({ status: 'published', lastSnapshotId: 'n2' }) },
      [
        'the page no longer shows the build running',
        { pageStatus: 'published', pageLastSnapshotId: 'n2' },
      ],
    ],
  ] as const)('ends unconfirmed when %s', async (_name, next, [cause, evidence]) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.failures = next.failures;
      reads.page = next.page;
      return GAVE_UP;
    });
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: 'Roadmap',
      }),
    );
    expect(snapshots.wait).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `[publish] the wait for a build ended unconfirmed: ${cause}`,
      {
        brainId: BRAIN_ID,
        snapshotId: 'n2',
        ...evidence,
      },
    );
  });

  test('shows a build whose expiry left the site unreconciled as unconfirmed, not failed', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValueOnce({
      ok: true,
      value: { ...LIVE_SNAPSHOT, status: 'failed', url: null, errorCode: 'expiry_unreconciled' },
    });
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: 'Roadmap',
      }),
    );
    expect(receipts('error')).toEqual([]);
  });
});

import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { ProviderPool } from '@/editor/provider-pool';
import { offerRecoveryCopy, retireRecoveryCopy } from '@/editor/recovery-copy-offers';
import { clearRecoveryFailure, reportRecoveryFailure } from '@/editor/recovery-failure';
import { dynamicActivate } from '@/lib/activate-locale';
import { registerBrainAccessRecheck } from '@/lib/brain-admission';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { getBrainScope, getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { noteDeviceSaveFailed, noteDeviceSaveSucceeded } from '@/lib/device-save-failure';
import { fakeCollabSockets } from '@/lib/fake-collab-socket.test-helper';
import { notePageCreateRefused, notePageCreateSettled } from '@/lib/page-create-refusals';
import { noteStuckSaveEnded, type StuckSaveRetryPool } from '@/lib/stuck-save-retry';
import {
  initialSyncStatus,
  type ShownSyncStatus,
  type SyncAccountProblem,
  type SyncDotStatus,
  type SyncProblem,
} from '@/lib/sync-status';
import { toast as noticeToast } from '@/lib/toast';
import { BrainSettingsOpenerContext } from '@/settings/open-brain-settings';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppUpdateRequiredBanner } from './AppUpdateRequiredBanner';
import { requiredUpdateDesktop } from './required-update-desktop.test-helper';
import { SyncStatusIndicator } from './SyncStatusDot';
import { BaseToaster } from './ui/base-toast';
import { shownNoticeCards, shownNotices } from './ui/base-toast.test-helper';

function fakeSyncPool() {
  let waiting: readonly string[] = [];
  const listeners = new Set<() => void>();
  const listen = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    isDisposed: false,
    resyncUnsavedWork: vi.fn(),
    documentPathsUncommitted: () => [...waiting],
    addCommitListener: listen,
    addUnsyncedWorkListener: listen,
    wait(...documentPaths: string[]) {
      waiting = documentPaths;
    },
    save(documentPath: string) {
      waiting = waiting.filter((name) => name !== documentPath);
      for (const listener of listeners) listener();
    },
    dispose() {
      this.isDisposed = true;
      listeners.clear();
    },
  } satisfies StuckSaveRetryPool & Record<string, unknown>;
}

function shortenRetry(ms: number) {
  window.__okPerfOverrides = { ...window.__okPerfOverrides, SYNC_TIMEOUT_MS: ms };
  onTestFinished(() => {
    delete window.__okPerfOverrides?.SYNC_TIMEOUT_MS;
  });
}

const pool = fakeSyncPool();

const STUCK = {
  kind: 'stuck',
  pages: ['roadmap'],
  unreadable: false,
} as const satisfies ShownSyncStatus;

let stylesheet: HTMLStyleElement | undefined;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet?.remove());

beforeEach(() => {
  pool.resyncUnsavedWork.mockClear();
  pool.wait();
});

afterEach(async () => {
  noteStuckSaveEnded();
  noticeToast.clearAll();
  cleanup();
  await Promise.resolve();
});

function listed(status: SyncDotStatus): readonly ShownSyncStatus[] {
  return status.kind === 'hidden' ? [] : [status];
}

function modelIssues(
  problems: readonly SyncProblem[],
  connection: 'synced' | 'slow' | 'offline' = 'synced',
): readonly ShownSyncStatus[] {
  return initialSyncStatus(
    {
      brain: 'cloud',
      connection,
      pending: [],
      unreadable: [],
      creating: [],
      created: [],
      settingUp: false,
      setupFailed: false,
      movingToCloud: false,
      keptPages: [],
      recoveryFailed: false,
      problems,
      account: null,
      accessPaused: false,
    },
    Date.now(),
  ).issues;
}

function show(
  status: SyncDotStatus,
  brain: 'cloud' | 'local' = 'cloud',
  account: SyncAccountProblem | null = null,
) {
  const page = (next: SyncDotStatus, nextAccount: SyncAccountProblem | null) => (
    <>
      <BaseToaster />
      <SyncStatusIndicator issues={listed(next)} brain={brain} account={nextAccount} pool={pool} />
    </>
  );
  const view = renderWithI18n(page(status, account));
  return (next: SyncDotStatus, nextAccount: SyncAccountProblem | null = account) =>
    view.rerender(page(next, nextAccount));
}

function toastTitled(title: string): HTMLElement | undefined {
  return shownNoticeCards().find(
    (notice) => notice.querySelector('[data-slot="notice-title"]')?.textContent === title,
  );
}

function baseToast(title: string) {
  return page
    .getByRole('region', { name: 'Notifications', exact: true })
    .getByRole('dialog', { name: title, exact: true });
}

async function findToast(title: string): Promise<HTMLElement> {
  const card = baseToast(title);
  await expect.element(card).toBeVisible();
  const element = card.element();
  if (!(element instanceof HTMLElement)) throw new Error('Expected an HTML toast card');
  return element;
}

function buttonsIn(element: HTMLElement): string[] {
  return within(element)
    .queryAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? button.textContent ?? '');
}

function dot(): HTMLElement {
  return screen.getByTestId('sync-status-dot');
}

function announcer(): HTMLElement {
  return screen.getByTestId('sync-status-announcer');
}

async function openPopover(): Promise<HTMLElement> {
  await userEvent.click(dot());
  return screen.findByTestId('sync-status-popover');
}

test('nothing shows and nothing is announced when every edit is saved', () => {
  show({ kind: 'hidden' });
  expect(screen.queryByTestId('sync-status-dot')).toBeNull();
  expect(announcer().textContent).toBe('');
  expect(announcer().getAttribute('role')).toBe('status');
});

test.each([
  {
    status: {
      kind: 'offline',
      pages: ['roadmap', 'launch'],
      creating: [],
      lastSyncedAt: null,
    } as const,
    tone: 'gray',
    name: 'Working offline · 2 pages waiting',
  },
  {
    status: { kind: 'back-online', pages: 2 } as const,
    tone: 'green',
    name: 'Back online · 2 pages saved',
  },
  {
    status: STUCK,
    tone: 'red',
    name: 'Edits not saved yet',
  },
])('a $tone dot names its state in words', ({ status, tone, name }) => {
  show(status);
  const button = screen.getByRole('button', { name });
  expect(button.dataset.tone).toBe(tone);
});

test.each([
  { status: { kind: 'saving-slow' } as const, ringed: false },
  { status: { kind: 'back-online', pages: 1 } as const, ringed: false },
  { status: STUCK, ringed: true },
])('only a red dot carries a ring besides its colour ($status.kind)', ({ status, ringed }) => {
  show(status);
  const mark = dot().firstElementChild;
  if (!(mark instanceof HTMLElement)) throw new Error('the dot has no mark');
  const style = getComputedStyle(mark);
  expect(style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0).toBe(ringed);
});

function showsCloudOff(): boolean {
  return dot().querySelector('svg.lucide-cloud-off') !== null;
}

test('offline with every edit saved shows a crossed-out cloud that says it is working offline', async () => {
  const today = new Date();
  today.setHours(10, 42, 0, 0);
  show({ kind: 'offline', pages: [], creating: [], lastSyncedAt: today.getTime() });
  const button = screen.getByRole('button', { name: 'Working offline' });
  expect(button.dataset.tone).toBe('gray');
  expect(showsCloudOff()).toBe(true);
  const popover = await openPopover();
  expect(within(popover).getByText('Working offline')).toBeTruthy();
  expect(
    within(popover).getByText(
      'Your edits are saved on this device and sync when the connection is back.',
    ),
  ).toBeTruthy();
  expect(within(popover).getByText(/^Last synced at 10:42\sAM$/)).toBeTruthy();
  expect(
    within(within(popover).getByTestId('sync-status-issue')).queryByRole('listitem'),
  ).toBeNull();
  expect(buttonsIn(popover)).toEqual([]);
});

test('only offline swaps the dot for the crossed-out cloud', () => {
  const change = show({ kind: 'offline', pages: ['roadmap'], creating: [], lastSyncedAt: null });
  expect(showsCloudOff()).toBe(true);
  change({ kind: 'reconnecting', pages: ['roadmap'], creating: [], lastSyncedAt: null });
  expect(showsCloudOff()).toBe(false);
});

const PAGES_BEING_CREATED =
  "These new pages aren't created yet. Their text is kept on this device as you type:";

test('offline with only a new page still being created says where its text is kept, not that it is saved', async () => {
  show({ kind: 'offline', pages: [], creating: ['untitled'], lastSyncedAt: null });
  expect(showsCloudOff()).toBe(true);
  const popover = await openPopover();
  expect(within(popover).getByText('Working offline · 1 page waiting')).toBeTruthy();
  expect(within(popover).getByText(PAGES_BEING_CREATED)).toBeTruthy();
  expect(
    within(within(popover).getByTestId('sync-status-issue'))
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['untitled']);
  expect(within(popover).queryByText(/saved on this device/)).toBeNull();
});

test('a new page whose create is still out names the page and where its text is kept', async () => {
  show({ kind: 'creating', documentPaths: ['untitled'] });
  const button = screen.getByRole('button', { name: 'Creating untitled' });
  expect(button.dataset.tone).toBe('gray');
  const popover = await openPopover();
  expect(within(popover).getByText(PAGES_BEING_CREATED)).toBeTruthy();
  expect(buttonsIn(popover)).toEqual([]);
});

test('a new page whose copy on this device could not be kept does not claim its text is kept there', async () => {
  reportRecoveryFailure('held-page', getBrainScopeSignal());
  onTestFinished(() => clearRecoveryFailure('held-page', getBrainScopeSignal()));
  show({ kind: 'creating', documentPaths: ['untitled'] });
  const popover = await openPopover();
  expect(within(popover).getByText("These new pages aren't created yet:")).toBeTruthy();
  expect(within(popover).queryByText(PAGES_BEING_CREATED)).toBeNull();
});

test('a refused new page says its text is kept in this window', async () => {
  show({
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: null,
    keptIn: 'window',
    attempt: 'refused',
  });
  const popover = await openPopover();
  expect(
    within(popover).getByText(
      'Its text is kept on this device as you type, and offered as a recovery copy if you close the window or leave the brain.',
    ),
  ).toBeTruthy();
  expect(
    within(popover).getByText(
      'Closing its tab keeps its text as a recovery copy you can save as a new document.',
    ),
  ).toBeTruthy();
  expect(within(popover).queryByText('It exists only on this device so far.')).toBeNull();
});

test('a refused new page whose copy on this device could not be kept does not claim its text is kept there', async () => {
  reportRecoveryFailure('held-page', getBrainScopeSignal());
  onTestFinished(() => clearRecoveryFailure('held-page', getBrainScopeSignal()));
  show({
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: 'No new pages here.',
    keptIn: 'window',
    attempt: 'refused',
  });
  const popover = await openPopover();
  expect(within(popover).getByText('No new pages here.')).toBeTruthy();
  expect(within(popover).queryByText(/kept on this device as you type/)).toBeNull();
  expect(within(popover).queryByText(/Closing its tab keeps its text/)).toBeNull();
});

test('failed-create titles keep the display-safe page name in the toast, popover and dot label in Korean', async () => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await dynamicActivate('ko');
  const documentPath = 'notes/<br> handling مراجعة\u202e';
  const name = '<br> handling مراجعة\\u202e';
  const detail = 'No new pages here. <br/> handling';
  const refused = {
    kind: 'create-failed',
    documentPath,
    detail,
    keptIn: 'device',
    attempt: 'refused',
  } as const;
  const change = show(refused);
  const tray = page.getByRole('region', { name: '알림', exact: true });
  const toastHeading = tray.getByRole('heading');
  await expect.element(toastHeading).toBeVisible();
  const popover = await openPopover();
  const popoverHeading = within(popover).getByRole('heading');
  await expect.element(tray.getByText(detail, { exact: true })).toBeVisible();
  expect(within(popover).getByText(detail, { exact: true })).toBeTruthy();
  const titles = [
    ['refused', `${name}을(를) 만들 수 없음`],
    ['retrying', `${name}을(를) 만들 수 없음`],
    ['refused-again', `여전히 ${name}을(를) 만들 수 없음`],
    ['retrying-again', `여전히 ${name}을(를) 만들 수 없음`],
  ] as const;
  const toastElement = within(screen.getByRole('region', { name: '알림' })).getByRole('heading');
  for (const [attempt, title] of titles) {
    change({ ...refused, attempt });
    expect(dot()).toHaveAccessibleName(title);
    expect(dot().getAttribute('aria-label')).toBe(title);
    await expect.element(toastHeading).toHaveTextContent(title);
    expect(popoverHeading.textContent).toBe(title);
    expect(toastHeading.element()).toBe(toastElement);
    for (const heading of [toastElement, popoverHeading]) {
      expect(heading).toHaveAccessibleName(title);
      const entity = within(heading).getByText(name, { exact: true });
      expect(entity.tagName).toBe('BDI');
      expect(getComputedStyle(heading).fontWeight).toBe('500');
      expect(getComputedStyle(entity).fontWeight).toBe('600');
    }
  }
});

test('a Try again that is refused once more says so in its notice', async () => {
  const refused = {
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: 'No new pages here.',
    keptIn: 'window',
  } as const;
  const change = show({ ...refused, attempt: 'retrying' });
  await findToast("Couldn't create untitled");

  change({ ...refused, attempt: 'refused-again' });

  await waitFor(() =>
    expect(shownNotices().map((notice) => notice.title)).toEqual([
      "Still couldn't create untitled",
    ]),
  );
});

test('after its notice is closed, a retry is announced as trying again and a second refusal as still failing', async () => {
  const refused = {
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: 'No new pages here.',
    keptIn: 'window',
  } as const;
  const change = show({ ...refused, attempt: 'refused' });
  const notice = await findToast("Couldn't create untitled");
  await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
  await waitFor(() => expect(shownNotices()).toEqual([]));
  expect(announcer().textContent).toBe('');

  change({ ...refused, attempt: 'retrying' });
  expect(announcer().textContent).toBe('Trying again to create untitled');

  change({ ...refused, attempt: 'refused-again' });
  expect(announcer().textContent).toBe("Still couldn't create untitled");
  expect(shownNotices()).toEqual([]);
});

test('after its notice is closed at a second refusal, the next retry and the refusal after it are both announced', async () => {
  const refused = {
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: 'No new pages here.',
    keptIn: 'window',
  } as const;
  const change = show({ ...refused, attempt: 'refused-again' });
  const notice = await findToast("Still couldn't create untitled");
  await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
  await waitFor(() => expect(shownNotices()).toEqual([]));
  expect(announcer().textContent).toBe('');

  change({ ...refused, attempt: 'retrying-again' });
  expect(announcer().textContent).toBe('Trying again to create untitled');

  change({ ...refused, attempt: 'refused-again' });
  await waitFor(() => expect(announcer().textContent).toBe("Still couldn't create untitled"));
  expect(shownNotices()).toEqual([]);
});

test('reconnecting with only a new page still being created says where its text is kept, not that it is saved', async () => {
  show({ kind: 'reconnecting', pages: [], creating: ['untitled'], lastSyncedAt: null });
  const popover = await openPopover();
  expect(within(popover).getByText('Reconnecting · 1 page waiting')).toBeTruthy();
  expect(within(popover).getByText(PAGES_BEING_CREATED)).toBeTruthy();
  expect(within(popover).queryByText(/saved on this device/)).toBeNull();
});

test('offline with edits waiting and a new page still being created lists each under what is true of it', async () => {
  show({ kind: 'offline', pages: ['roadmap'], creating: ['untitled'], lastSyncedAt: null });
  const popover = await openPopover();
  expect(within(popover).getByText('Working offline · 2 pages waiting')).toBeTruthy();
  expect(
    within(popover).getByText('These edits are saved on this device and sync when you reconnect:'),
  ).toBeTruthy();
  expect(within(popover).getByText(PAGES_BEING_CREATED)).toBeTruthy();
  expect(
    within(within(popover).getByTestId('sync-status-issue'))
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['roadmap', 'untitled']);
});

test('offline with edits waiting lists the waiting pages in its popover', async () => {
  show({
    kind: 'offline',
    pages: ['notes/roadmap', 'launch plan'],
    creating: [],
    lastSyncedAt: null,
  });
  expect(showsCloudOff()).toBe(true);
  const popover = await openPopover();
  expect(within(popover).getByText('Working offline · 2 pages waiting')).toBeTruthy();
  expect(
    within(popover).getByText('These edits are saved on this device and sync when you reconnect:'),
  ).toBeTruthy();
  expect(
    within(within(popover).getByTestId('sync-status-issue'))
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['notes/roadmap', 'launch plan']);
  expect(buttonsIn(popover)).toEqual([]);
});

test.each([
  {
    status: 'offline',
    title: 'Working offline · 1 page waiting',
    body: 'These edits are saved on this device and sync when you reconnect:',
  },
  {
    status: 'reconnecting',
    title: 'Reconnecting · 1 page waiting',
    body: 'Your edits are saved on this device and sync when the connection is back.',
  },
] as const)('$status says when the brain last synced', async ({ status, title, body }) => {
  const today = new Date();
  today.setHours(10, 42, 0, 0);
  const change = show({
    kind: status,
    pages: ['roadmap'],
    creating: [],
    lastSyncedAt: today.getTime(),
  });
  const popover = await openPopover();
  expect(within(popover).getByText(title)).toBeTruthy();
  expect(within(popover).getByText(body)).toBeTruthy();
  expect(within(popover).getByText(/^Last synced at 10:42\sAM$/)).toBeTruthy();

  change({
    kind: status,
    pages: ['roadmap'],
    creating: [],
    lastSyncedAt: new Date(2026, 4, 28, 13, 2).getTime(),
  });
  expect(within(popover).getByText(/^Last synced on May 28, 2026 at 1:02\sPM$/)).toBeTruthy();

  change({ kind: status, pages: ['roadmap'], creating: [], lastSyncedAt: null });
  expect(within(popover).getByText(body)).toBeTruthy();
  expect(within(popover).queryByText(/Last synced/)).toBeNull();
});

test('edits not saved offers Try again, which resends what this device holds, and Reload', async () => {
  pool.wait('roadmap');
  show(STUCK);
  const popover = await openPopover();
  expect(
    within(popover).getByText('They are kept on this device. Trying again usually fixes this.'),
  ).toBeTruthy();
  const reload = within(popover).getByRole('button', { name: 'Reload' });
  const retry = within(popover).getByRole('button', { name: 'Try again' });
  reload.focus();
  await userEvent.tab();
  expect(retry).toHaveFocus();
  await userEvent.click(retry);
  expect(pool.resyncUnsavedWork).toHaveBeenCalledOnce();
  pool.save('roadmap');
});

test('sync paused for an access check says so in gray and its Try again rechecks access, not the save', async () => {
  const recheck = vi.fn(async () => {});
  const stop = registerBrainAccessRecheck(recheck);
  try {
    show({ kind: 'access-paused', pages: [] });
    expect(shownNoticeCards()).toHaveLength(0);
    const popover = await openPopover();
    expect(within(popover).getByText(/Couldn't check your access to this brain/)).toBeTruthy();
    await userEvent.click(within(popover).getByRole('button', { name: 'Try again' }));
    expect(recheck).toHaveBeenCalledOnce();
    expect(pool.resyncUnsavedWork).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

test('edits held past the stuck limit while access is unchecked raise a toast whose Try again rechecks access', async () => {
  const recheck = vi.fn(async () => {});
  const stop = registerBrainAccessRecheck(recheck);
  try {
    show({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
    const toast = await findToast('Edits not saved yet');
    await userEvent.click(within(toast).getByRole('button', { name: 'Try again' }));
    expect(recheck).toHaveBeenCalledOnce();
    expect(pool.resyncUnsavedWork).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

function resyncLine(spy: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const line = spy.mock.calls
    .map(([first]) => String(first))
    .find((text) => text.includes('ok-sync-resync'));
  return JSON.parse(line ?? '{}');
}

async function settleRender() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

test('Try again shows the retry running, then that the edits are saved once the brain confirms them', async () => {
  const logged = vi.spyOn(console, 'info');
  onTestFinished(() => logged.mockRestore());
  pool.wait('roadmap', 'pricing');
  show({ ...STUCK, pages: ['roadmap', 'pricing'] });
  const notice = await findToast('Edits not saved yet');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  expect(within(notice).getByRole('button', { name: 'Trying again' })).toBeTruthy();
  act(() => pool.save('roadmap'));
  await settleRender();
  expect(within(notice).getByRole('button', { name: 'Trying again' })).toBeTruthy();
  expect(toastTitled('Your edits are saved')).toBeUndefined();
  expect(resyncLine(logged)).toEqual({});
  act(() => pool.save('pricing'));
  await findToast('Your edits are saved');
  expect(within(notice).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(resyncLine(logged)).toMatchObject({
    event: 'ok-sync-resync',
    outcome: 'saved',
    pageCount: 2,
    stillWaiting: 0,
  });
});

test('Try again that ends with the edits still waiting says so in the notice and logs it', async () => {
  shortenRetry(1500);
  const warned = vi.spyOn(console, 'warn');
  onTestFinished(() => warned.mockRestore());
  pool.wait('roadmap');
  show(STUCK);
  const notice = await findToast('Edits not saved yet');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  expect(within(notice).getByRole('button', { name: 'Trying again' })).toBeTruthy();
  await expect
    .element(
      page
        .elementLocator(notice)
        .getByText('Still not saved after trying again. They are kept on this device.'),
      { timeout: 5000 },
    )
    .toBeVisible();
  expect(within(notice).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(toastTitled('Your edits are saved')).toBeUndefined();
  expect(resyncLine(warned)).toMatchObject({
    event: 'ok-sync-resync',
    outcome: 'still-waiting',
    pageCount: 1,
    stillWaiting: 1,
  });
  pool.save('roadmap');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  await findToast('Your edits are saved');
});

test('Try again whose pool closes before the brain confirms the edits never says they are saved', async () => {
  shortenRetry(1500);
  const warned = vi.spyOn(console, 'warn');
  onTestFinished(() => warned.mockRestore());
  const closing = fakeSyncPool();
  closing.wait('roadmap');
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator issues={[STUCK]} brain="local" pool={closing} />
    </>,
  );
  const notice = await findToast('Edits not saved yet');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  closing.dispose();
  closing.wait();
  await expect
    .poll(() => resyncLine(warned), { timeout: 5000 })
    .toMatchObject({
      outcome: 'pool-closed',
      stillWaiting: 1,
    });
  await settleRender();
  expect(toastTitled('Your edits are saved')).toBeUndefined();
  expect(within(notice).queryByText(/Still not saved after trying again/)).toBeNull();
  expect(within(notice).getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test('a retry outcome does not carry into a later edits-not-saved notice', async () => {
  shortenRetry(1500);
  const warned = vi.spyOn(console, 'warn');
  onTestFinished(() => warned.mockRestore());
  pool.wait('roadmap');
  const change = show(STUCK);
  const notice = await findToast('Edits not saved yet');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  change({ kind: 'offline', pages: ['roadmap'], creating: [], lastSyncedAt: null });
  noteStuckSaveEnded();
  await expect
    .poll(() => resyncLine(warned), { timeout: 5000 })
    .toMatchObject({
      outcome: 'still-waiting',
    });
  change(STUCK);
  const popover = await openPopover();
  expect(
    within(popover).getByText('They are kept on this device. Trying again usually fixes this.'),
  ).toBeTruthy();
});

test('Try again in a window whose pool was replaced retries on the new pool', async () => {
  const replaced = fakeSyncPool();
  replaced.wait('roadmap');
  pool.wait('roadmap');
  const renderDot = (shown: StuckSaveRetryPool) => (
    <>
      <BaseToaster />
      <SyncStatusIndicator issues={[STUCK]} brain="cloud" pool={shown} />
    </>
  );
  const view = renderWithI18n(renderDot(replaced));
  const notice = await findToast('Edits not saved yet');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  expect(within(notice).getByRole('button', { name: 'Trying again' })).toBeTruthy();
  view.rerender(renderDot(pool));
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  expect(pool.resyncUnsavedWork).toHaveBeenCalledOnce();
  act(() => replaced.save('roadmap'));
  await settleRender();
  expect(toastTitled('Your edits are saved')).toBeUndefined();
  act(() => pool.save('roadmap'));
  await findToast('Your edits are saved');
});

test('Try again still running when the brain changes reports nothing', async () => {
  pool.wait('roadmap');
  show(STUCK);
  const notice = await findToast('Edits not saved yet');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  act(() => switchBrainScope(getBrainScope()));
  act(() => pool.save('roadmap'));
  await settleRender();
  expect(toastTitled('Your edits are saved')).toBeUndefined();
});

test('edits not saved that this window cannot check, while it cannot read their record, say that waiting is enough', async () => {
  show({ ...STUCK, unreadable: true });
  const popover = await openPopover();
  expect(
    within(popover).getByText(
      "This window can't check right now whether these edits are saved. It keeps checking, so you can wait.",
    ),
  ).toBeTruthy();
  expect(
    within(popover).queryByText('They are kept on this device. Trying again usually fixes this.'),
  ).toBeNull();
});

function waitingPages(popover: HTMLElement): (string | null)[] {
  const list = within(popover).getByText('Waiting to be saved to the brain:').nextElementSibling;
  return [...(list?.children ?? [])].map((item) => item.textContent);
}

test('edits not saved name the pages waiting by their place in the brain, five at most', async () => {
  const change = show({
    kind: 'stuck',
    pages: ['sales/roadmap', 'engineering/roadmap', 'pricing', 'hiring', 'q4-goals', 'standups'],
    unreadable: false,
  });
  const notice = await findToast('Edits not saved yet');
  expect(notice.querySelector('[data-slot="notice-description"]')?.textContent).toBe(
    'Waiting to be saved to the brain:sales/roadmapengineering/roadmappricinghiringq4-goalsand 1 moreThey are kept on this device. Trying again usually fixes this.',
  );
  expect(buttonsIn(notice)).toEqual(['Copy message', 'Close toast', 'Reload', 'Try again']);

  const popover = await openPopover();
  expect(waitingPages(popover)).toEqual([
    'sales/roadmap',
    'engineering/roadmap',
    'pricing',
    'hiring',
    'q4-goals',
  ]);
  expect(within(popover).getByText('and 1 more')).toBeTruthy();

  change(STUCK);
  expect(waitingPages(popover)).toEqual(['roadmap']);
  expect(within(popover).queryByText(/more$/)).toBeNull();
});

test.each([
  { kind: 'stuck', pages: [], unreadable: false },
  { kind: 'offline', pages: [], creating: [], lastSyncedAt: null },
] as const)(
  'pages waiting while $kind show their whole path even when it is longer than the popover is wide',
  async (status) => {
    const pages = [
      'engineering/q4-planning/launch-review/quarterly-goals/roadmap',
      'engineering/q4-planning/launch-review/quarterly-goals/launch',
    ];
    show({ ...status, pages });
    const popover = await openPopover();
    const rows = within(within(popover).getByTestId('sync-status-issue')).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual(pages);
    for (const row of rows) expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  },
);

test('a full local disk says so without offering a storage page the brain does not have', async () => {
  show({ kind: 'storage-full', documentPath: 'plan' }, 'local');
  const popover = await openPopover();
  expect(within(popover).getByText("This computer's disk is full")).toBeTruthy();
  expect(buttonsIn(popover)).toEqual(['Copy message']);
});

function offerRecovery(id: string, documentPath: string, withSave: boolean) {
  const handlers = { onSave: vi.fn(), onDownload: vi.fn(), onDiscard: vi.fn(async () => true) };
  offerRecoveryCopy({
    id,
    documentPath,
    namespace: resolveStorageNamespace(),
    refused: true,
    onSave: withSave ? handlers.onSave : undefined,
    onDownload: handlers.onDownload,
    onDiscard: handlers.onDiscard,
    detail: undefined,
  });
  onTestFinished(() => retireRecoveryCopy(id));
  return handlers;
}

test('pages the database refused are named in the popover, each with its recovered-copy actions', async () => {
  const roadmap = offerRecovery('r1', 'notes/roadmap.md', true);
  const pricing = offerRecovery('r2', 'pricing.md', true);
  show({ kind: 'save-refused', documentPaths: ['notes/roadmap.md', 'pricing.md'] });
  expect(screen.getByRole('button', { name: "Couldn't save 2 pages" })).toBeTruthy();
  const popover = await openPopover();
  expect(
    within(popover).getByText('Your text is kept in a recovery copy on this device.'),
  ).toBeTruthy();

  await userEvent.click(
    within(popover).getByRole('button', { name: 'Save as new document from roadmap' }),
  );
  expect(roadmap.onSave).toHaveBeenCalledOnce();
  await userEvent.click(
    within(popover).getByRole('button', { name: 'Download recovery copy of pricing' }),
  );
  expect(pricing.onDownload).toHaveBeenCalledOnce();
  await userEvent.click(
    within(popover).getByRole('button', { name: 'Discard recovery copy of pricing' }),
  );
  await page
    .getByRole('alertdialog', { name: 'Discard the recovery copy of pricing?' })
    .getByRole('button', { name: 'Discard copy' })
    .click();
  expect(pricing.onDiscard).toHaveBeenCalledOnce();
});

test.each([
  { lead: { kind: 'update-required' }, title: 'Reload to keep saving', action: 'Reload' },
  {
    lead: { kind: 'storage-full', documentPath: 'plan' },
    title: 'This brain is full',
    action: 'Manage storage',
  },
] as const)(
  'a recovery copy stays reachable under its refused card while $lead.kind leads',
  async ({ lead, title, action }) => {
    const roadmap = offerRecovery('r5', 'roadmap.md', true);
    renderWithI18n(
      <BrainSettingsOpenerContext value={vi.fn()}>
        <SyncStatusIndicator
          issues={modelIssues([{ kind: 'save-refused', documentPaths: ['roadmap.md'] }, lead])}
          brain="cloud"
        />
      </BrainSettingsOpenerContext>,
    );
    const popover = await openPopover();
    const cards = within(popover).getAllByTestId('sync-status-issue');
    expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual([
      title,
      "Couldn't save roadmap",
    ]);
    expect(
      within(cards[1] as HTMLElement).getByText(
        'Your text is kept in a recovery copy on this device.',
      ),
    ).toBeTruthy();
    expect(
      within(popover)
        .getAllByRole('button')
        .map((button) => button.textContent || button.getAttribute('aria-label')),
    ).toEqual([
      'Copy message',
      action,
      'Copy message',
      'Discard recovery copy',
      'Download recovery copy',
      'Save as new document',
    ]);
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Download recovery copy of roadmap' }),
    );
    expect(roadmap.onDownload).toHaveBeenCalledOnce();
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Discard recovery copy of roadmap' }),
    );
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard copy' }).click();
    expect(roadmap.onDiscard).toHaveBeenCalledOnce();
  },
);

test('a recovery copy from another brain is not offered in this one', async () => {
  offerRecoveryCopy({
    id: 'r6',
    documentPath: 'elsewhere',
    namespace: 'another-brain',
    refused: true,
    onSave: undefined,
    onDownload: vi.fn(),
    onDiscard: vi.fn(async () => true),
    detail: undefined,
  });
  onTestFinished(() => retireRecoveryCopy('r6'));
  show({ kind: 'update-required' });
  const popover = await openPopover();
  expect(within(popover).queryByTestId('sync-status-recovery-copies')).toBeNull();
  expect(
    within(popover)
      .getAllByRole('button')
      .map((button) => button.textContent || button.getAttribute('aria-label')),
  ).toEqual(['Copy message', 'Reload']);
});

test('one refused page is named in the title', () => {
  offerRecovery('r3', 'notes/roadmap.md', true);
  show({ kind: 'save-refused', documentPaths: ['notes/roadmap.md'] });
  expect(screen.getByRole('button', { name: "Couldn't save roadmap" })).toBeTruthy();
});

test('edits refused for lack of edit access offer the edits as a download and no way to request access', async () => {
  const roadmap = offerRecovery('r4', 'roadmap.md', false);
  show({ kind: 'no-edit-access', documentPaths: ['roadmap.md'] });
  const notice = await findToast("Can't save to this brain");
  await userEvent.click(within(notice).getByRole('button', { name: 'Show' }));
  const popover = await screen.findByTestId('sync-status-popover');
  expect(within(popover).getByText("Can't save to this brain")).toBeTruthy();
  expect(
    within(popover).getByText(
      'You no longer have edit access. Your unsaved text is kept on this device.',
    ),
  ).toBeTruthy();
  expect(
    within(popover)
      .getAllByRole('button')
      .map((button) => button.textContent || button.getAttribute('aria-label')),
  ).toEqual(['Copy message', 'Discard recovery copy', 'Download recovery copy']);
  await userEvent.click(
    within(popover).getByRole('button', { name: 'Download recovery copy of roadmap' }),
  );
  expect(roadmap.onDownload).toHaveBeenCalledOnce();
});

test.each([
  { status: { kind: 'update-required' } as const, project: 'cloud', actions: ['Reload'] },
  {
    status: {
      kind: 'create-failed',
      documentPath: 'Untitled 3',
      detail: null,
      keptIn: 'device',
      attempt: 'refused',
    } as const,
    project: 'cloud',
    actions: ['Try again'],
  },
  { status: { kind: 'server-stopped' } as const, project: 'local', actions: [] },
] as const)(
  'the $status.kind popover offers $actions in a browser',
  async ({ status, project: brain, actions }) => {
    show(status, brain);
    const popover = await openPopover();
    expect(
      within(popover)
        .queryAllByRole('button')
        .map((button) => button.textContent || button.getAttribute('aria-label')),
    ).toEqual(['Copy message', ...actions]);
  },
);

test('a stopped server on this computer offers Restart server in the desktop app', async () => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: { projectKind: 'local', projectPath: '/Users/me/Notes', singleFile: false } },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'okDesktop');
  });
  show({ kind: 'server-stopped' }, 'local');
  const popover = await openPopover();
  expect(within(popover).getByText("This brain's server stopped")).toBeTruthy();
  expect(within(popover).getByRole('button', { name: 'Restart server' })).toBeTruthy();
});

test('an update required in the desktop app says what stopped and offers only Update', async () => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { projectKind: 'cloud' },
      state: {
        query: async () => ({
          channel: 'cloud',
          schemaIncompatibility: null,
          about: { updateChecks: 'available' },
        }),
      },
      onUpdateManualCheck: () => () => {},
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'okDesktop');
  });
  show({ kind: 'update-required' }, 'cloud');
  const popover = await openPopover();
  expect(within(popover).getByText("This version can't save to the cloud anymore")).toBeTruthy();
  expect(within(popover).getByText('Update to keep working.')).toBeTruthy();
  expect(await within(popover).findByRole('button', { name: 'Update' })).toBeVisible();
  expect(
    within(popover)
      .queryAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? button.textContent),
  ).toEqual(['Copy message', 'Update']);
});

test('a brain moving to the cloud is a gray dot that says editing is paused without offering a recovery action or raising a toast', async () => {
  noticeToast.show({ title: 'Earlier notice', lifetime: { kind: 'until-closed' } });
  show({ kind: 'moving-to-cloud' }, 'local');
  await waitFor(() => expect(shownNotices().map(({ title }) => title)).toContain('Earlier notice'));
  expect(dot().dataset.tone).toBe('gray');
  const popover = await openPopover();
  expect(within(popover).getByText('Moving this brain to the cloud')).toBeTruthy();
  expect(
    within(popover).getByText('Editing is paused while this brain moves to the cloud.'),
  ).toBeTruthy();
  expect(buttonsIn(popover)).toEqual([]);
  expect(shownNotices().map(({ title }) => title)).toEqual(['Earlier notice']);
});

test('edits not saved on this device stay red without an announcement, and Try again in the popover retries the save', async () => {
  const retry = vi.fn();
  noteDeviceSaveFailed(retry);
  onTestFinished(noteDeviceSaveSucceeded);
  show({ kind: 'device-save-failed' });
  expect(dot().dataset.tone).toBe('red');
  expect(announcer().textContent).toBe('');
  const popover = await openPopover();
  expect(
    within(popover).getByText(
      'Your edits could not be saved on this device. Keep this tab open and try again.',
    ),
  ).toBeTruthy();
  await userEvent.click(within(popover).getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
});

test('unsent edits a closed page could not keep offer Try again in the popover and the toast, which tries to keep them again', async () => {
  const keepAgain = vi.fn();
  reportRecoveryFailure('closed-page', getBrainScopeSignal(), keepAgain);
  onTestFinished(() => clearRecoveryFailure('closed-page', getBrainScopeSignal()));
  show({ kind: 'recovery-failed' });
  const notice = await findToast("Couldn't save a recovery copy");
  expect(buttonsIn(notice)).toEqual(['Copy message', 'Close toast', 'Try again']);

  const popover = await openPopover();
  await userEvent.click(within(popover).getByRole('button', { name: 'Try again' }));

  expect(keepAgain).toHaveBeenCalledOnce();
});

test('Try again on unsent edits a closed page could not keep shows it is trying, then that it still could not keep them, in the popover and the toast', async () => {
  const { promise: attempt, resolve: settle } = Promise.withResolvers<void>();
  const keepAgain = vi.fn(() => attempt);
  reportRecoveryFailure('closed-page', getBrainScopeSignal(), keepAgain);
  onTestFinished(() => clearRecoveryFailure('closed-page', getBrainScopeSignal()));
  show({ kind: 'recovery-failed' });
  const notice = await findToast("Couldn't save a recovery copy");
  const popover = await openPopover();

  await userEvent.click(within(popover).getByRole('button', { name: 'Try again' }));

  expect(within(popover).getByRole('button', { name: 'Trying again' })).toBeTruthy();
  expect(within(notice).getByRole('button', { name: 'Trying again' })).toBeTruthy();
  const busy = within(popover).getByRole('button', { name: 'Trying again' });
  expect(busy.ariaDisabled).toBe('true');
  expect(getComputedStyle(busy)).toMatchObject({ opacity: '0.5', pointerEvents: 'none' });
  busy.focus();
  expect(document.activeElement).toBe(busy);
  expect(keepAgain).toHaveBeenCalledOnce();

  await act(async () => settle());

  expect(within(popover).getByText("Still couldn't keep a copy.")).toBeTruthy();
  expect(within(notice).getByText("Still couldn't keep a copy.")).toBeTruthy();
  expect(within(popover).getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test('a dot with several issues from the model lists each as a card with its own actions, most urgent first, and toasts each red one by its own decision', async () => {
  const issues = modelIssues(
    [
      {
        kind: 'create-failed',
        documentPath: 'Untitled 3',
        detail: null,
        keptIn: 'device',
        attempt: 'refused',
      },
      { kind: 'storage-full', documentPath: null },
      { kind: 'update-required' },
    ],
    'slow',
  );
  renderWithI18n(
    <BrainSettingsOpenerContext value={vi.fn()}>
      <BaseToaster />
      <SyncStatusIndicator issues={issues} brain="cloud" pool={pool} />
    </BrainSettingsOpenerContext>,
  );
  expect(dot().getAttribute('aria-label')).toBe('Reload to keep saving');
  expect(dot().dataset.tone).toBe('red');

  const popover = await openPopover();
  const cards = within(popover).getAllByTestId('sync-status-issue');
  expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual([
    'Reload to keep saving',
    'This brain is full',
    "Couldn't create Untitled 3",
    'Connecting…',
  ]);
  expect(
    cards.map((card) =>
      within(popover).getByRole('region', { name: card.querySelector('h2')?.textContent ?? '' }),
    ),
  ).toEqual(cards);
  expect(cards.map((card) => within(card).getByRole('heading', { level: 2 }))).toHaveLength(4);
  expect(cards.map((card) => buttonsIn(card))).toEqual([
    ['Copy message', 'Reload'],
    ['Copy message', 'Manage storage'],
    ['Copy message', 'Try again'],
    [],
  ]);
  within(cards[0] as HTMLElement)
    .getByRole('button', { name: 'Reload' })
    .focus();
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(
    within(cards[1] as HTMLElement).getByRole('button', { name: 'Copy message' }),
  );
  await userEvent.tab();
  expect(document.activeElement).toBe(
    within(cards[1] as HTMLElement).getByRole('button', { name: 'Manage storage' }),
  );
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(
    within(cards[2] as HTMLElement).getByRole('button', { name: 'Copy message' }),
  );
  await userEvent.tab();
  expect(document.activeElement).toBe(
    within(cards[2] as HTMLElement).getByRole('button', { name: 'Try again' }),
  );

  await waitFor(() =>
    expect(
      shownNoticeCards()
        .map((shown) => shown.querySelector('[data-slot="notice-title"]')?.textContent)
        .toSorted(),
    ).toEqual(["Couldn't create Untitled 3", 'Reload to keep saving']),
  );
  await expect.element(baseToast("Couldn't create Untitled 3")).toBeVisible();
});

test("focus stays on a card's action when a more urgent issue arrives above it", async () => {
  const indicator = (issues: readonly ShownSyncStatus[]) => (
    <SyncStatusIndicator issues={issues} brain="cloud" pool={pool} />
  );
  const createFailed = {
    kind: 'create-failed',
    documentPath: 'Untitled 3',
    detail: null,
    keptIn: 'device',
    attempt: 'refused',
  } as const;
  const view = renderWithI18n(indicator(modelIssues([createFailed])));
  const popover = await openPopover();
  const tryAgain = within(popover).getByRole('button', { name: 'Try again' });
  tryAgain.focus();

  view.rerender(indicator(modelIssues([createFailed, { kind: 'update-required' }])));

  await waitFor(() =>
    expect(
      within(popover)
        .getAllByTestId('sync-status-issue')
        .map((card) => within(card).getByRole('heading').textContent),
    ).toEqual(['Reload to keep saving', "Couldn't create Untitled 3"]),
  );
  expect(tryAgain.isConnected).toBe(true);
  expect(document.activeElement).toBe(tryAgain);
});

const RECOVERED_PAGES = ['pricing', 'roadmap', 'plan', 'notes', 'launch', 'hiring'];

test.each([
  {
    count: 'one issue',
    issues: [{ kind: 'save-refused', documentPaths: RECOVERED_PAGES }],
  },
  {
    count: 'several issues',
    issues: [
      { kind: 'update-required' },
      {
        kind: 'create-failed',
        documentPath: 'Untitled 3',
        detail: null,
        keptIn: 'device',
        attempt: 'refused',
      },
      { kind: 'save-refused', documentPaths: RECOVERED_PAGES },
      { kind: 'storage-full', documentPath: null },
      { kind: 'recovery-failed' },
    ],
  },
] as const)(
  'with $count, the cards and many recovery copies scroll as one region within the popover, without squeezing the cards or chaining to the page',
  async ({ issues }) => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1200, 360);
    for (const [index, documentPath] of RECOVERED_PAGES.entries())
      offerRecovery(`long-${index}`, documentPath, true);
    renderWithI18n(
      <BrainSettingsOpenerContext value={vi.fn()}>
        <SyncStatusIndicator issues={issues} brain="cloud" />
      </BrainSettingsOpenerContext>,
    );
    const popover = await openPopover();
    const region = within(popover).getByTestId('sync-status-scroll');
    const list = within(popover).getByRole('list', { name: 'Sync status' });
    const copies = within(popover).getByTestId('sync-status-recovery-copies');

    expect(popover.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(region.contains(list) && region.contains(copies)).toBe(true);
    expect(region.scrollHeight).toBeGreaterThan(region.clientHeight);
    expect(list.offsetHeight).toBe(list.scrollHeight);
    expect(getComputedStyle(region).overscrollBehaviorY).toBe('contain');

    await waitFor(() => expect(popover.contains(document.activeElement)).toBe(true));
    region.scrollTop = region.scrollHeight;
    const lastDiscard = within(popover).getByRole('button', {
      name: `Discard recovery copy of ${RECOVERED_PAGES.at(-1)}`,
    });
    const shownBounds = popover.getBoundingClientRect();
    const discardBounds = lastDiscard.getBoundingClientRect();
    expect(discardBounds.top).toBeGreaterThanOrEqual(shownBounds.top);
    expect(discardBounds.bottom).toBeLessThanOrEqual(shownBounds.bottom);
  },
);

const WAITING_PAGES = Array.from({ length: 30 }, (_, index) => `field-notes-${index + 1}`);

test('a keyboard user can scroll a long list of pages waiting offline as soon as the popover opens', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(480, 300);
  await commands.parkPointerOutsideViewport();
  show({ kind: 'offline', pages: WAITING_PAGES, creating: [], lastSyncedAt: null });
  dot().focus();
  await userEvent.keyboard('{Enter}');
  const popover = await screen.findByTestId('sync-status-popover');
  const region = within(popover).getByTestId('sync-status-scroll');
  expect(region.scrollHeight).toBeGreaterThan(region.clientHeight);
  await expect.poll(() => popover.contains(document.activeElement)).toBe(true);

  await userEvent.keyboard('{ArrowDown}');

  await expect.poll(() => region.scrollTop).toBeGreaterThan(0);
});

test('in forced colors, the sync status list shows a focus mark only while it holds keyboard focus', async () => {
  await emulateForcedColors('light');
  await commands.parkPointerOutsideViewport();
  renderWithI18n(<SyncStatusIndicator issues={[STUCK]} brain="cloud" pool={pool} />);
  dot().focus();
  await userEvent.keyboard('{Enter}');
  const list = page.getByRole('group', { name: 'Sync status' });
  await expect.element(list).toHaveFocus();
  const outline = () => {
    const style = getComputedStyle(list.element());
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  };
  expect(outline().style).not.toBe('none');
  expect(outline().width).toBeGreaterThan(0);

  await userEvent.tab();

  await expect.element(page.getByRole('button', { name: 'Copy message' })).toHaveFocus();
  expect(outline().style).toBe('none');
});

function focusRingBox(button: HTMLElement): DOMRect {
  const spreads = [
    ...getComputedStyle(button).boxShadow.matchAll(
      /(-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px/g,
    ),
  ].map((shadow) => Number(shadow[4]));
  const ring = Math.max(0, ...spreads);
  expect(ring).toBeGreaterThan(0);
  const box = button.getBoundingClientRect();
  return new DOMRect(box.x - ring, box.y - ring, box.width + 2 * ring, box.height + 2 * ring);
}

function clipBox(region: HTMLElement): DOMRect {
  const box = region.getBoundingClientRect();
  return new DOMRect(
    box.x + region.clientLeft,
    box.y + region.clientTop,
    region.clientWidth,
    region.clientHeight,
  );
}

test.each([
  {
    count: 'one issue',
    problems: [
      {
        kind: 'create-failed',
        documentPath: 'Untitled 3',
        detail: null,
        keptIn: 'device',
        attempt: 'refused',
      },
    ],
  },
  {
    count: 'several issues',
    problems: [
      {
        kind: 'create-failed',
        documentPath: 'Untitled 3',
        detail: null,
        keptIn: 'device',
        attempt: 'refused',
      },
      { kind: 'storage-full', documentPath: null },
      { kind: 'update-required' },
    ],
  },
] as const)(
  "with $count, every action's focus ring shows in full inside the popover's scroll region",
  async ({ problems }) => {
    renderWithI18n(
      <BrainSettingsOpenerContext value={vi.fn()}>
        <SyncStatusIndicator issues={modelIssues(problems)} brain="cloud" pool={pool} />
      </BrainSettingsOpenerContext>,
    );
    const popover = await openPopover();
    await waitFor(() => expect(popover.getAnimations({ subtree: true })).toEqual([]));
    const region = within(popover).getByTestId('sync-status-scroll');
    const actions = within(region).getAllByRole('button');
    expect(actions).toHaveLength(2 * problems.length);

    for (const action of actions) {
      await userEvent.keyboard('{Shift}');
      action.focus();
      const ring = focusRingBox(action);
      const clip = clipBox(region);
      expect({
        left: ring.left >= clip.left,
        top: ring.top >= clip.top,
        right: ring.right <= clip.right,
        bottom: ring.bottom <= clip.bottom,
      }).toEqual({ left: true, top: true, right: true, bottom: true });
    }
  },
);

test('a full cloud brain offers Manage storage, which opens the trash', async () => {
  const openSettings = vi.fn();
  renderWithI18n(
    <BrainSettingsOpenerContext value={openSettings}>
      <SyncStatusIndicator
        issues={[{ kind: 'storage-full', documentPath: 'plan' }]}
        brain="cloud"
      />
    </BrainSettingsOpenerContext>,
  );
  const popover = await openPopover();
  await userEvent.click(within(popover).getByRole('button', { name: 'Manage storage' }));
  expect(openSettings).toHaveBeenCalledWith('trash');
});

test('a page refused during setup is tried again from the popover', async () => {
  const retry = vi.fn(async () => true);
  notePageCreateRefused('Untitled 3', retry);
  onTestFinished(() => notePageCreateSettled('Untitled 3'));
  show({
    kind: 'create-failed',
    documentPath: 'Untitled 3',
    detail: null,
    keptIn: 'device',
    attempt: 'refused',
  });
  const popover = await openPopover();
  await userEvent.click(within(popover).getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
});

test('focus inside the dot moves to the page when the dot goes away', async () => {
  const view = renderWithI18n(
    <>
      <div data-slot="shell-content" tabIndex={-1} data-testid="content" />
      <SyncStatusIndicator issues={[STUCK]} brain="local" />
    </>,
  );
  const popover = await openPopover();
  within(popover).getByRole('button', { name: 'Reload' }).focus();
  expect(popover.contains(document.activeElement)).toBe(true);

  view.rerender(
    <>
      <div data-slot="shell-content" tabIndex={-1} data-testid="content" />
      <SyncStatusIndicator issues={[]} brain="local" />
    </>,
  );

  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('content')));
});

test('focus moves to the visible editor, past parked ones, before the shell content', async () => {
  const page = (status: SyncDotStatus) => (
    <>
      <div data-slot="shell-content" tabIndex={-1} data-testid="content" />
      <div data-editor-region="" tabIndex={-1}>
        <div hidden>
          <div contentEditable suppressContentEditableWarning data-testid="parked-editor" />
        </div>
        <div contentEditable suppressContentEditableWarning data-testid="visible-editor" />
      </div>
      <SyncStatusIndicator issues={listed(status)} brain="local" />
    </>
  );
  const view = renderWithI18n(page({ kind: 'fixed' }));
  dot().focus();
  view.rerender(page({ kind: 'hidden' }));

  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('visible-editor')));
});

test('focus on the dot itself moves to the page when its green fades', async () => {
  const view = renderWithI18n(
    <>
      <div data-slot="shell-content" tabIndex={-1} data-testid="content" />
      <SyncStatusIndicator issues={[{ kind: 'fixed' }]} brain="local" />
    </>,
  );
  dot().focus();
  view.rerender(
    <>
      <div data-slot="shell-content" tabIndex={-1} data-testid="content" />
      <SyncStatusIndicator issues={[]} brain="local" />
    </>,
  );

  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('content')));
});

test('hovering the dot opens its popover', async () => {
  show({ kind: 'saving-slow' }, 'local');
  await userEvent.hover(dot());
  const popover = await screen.findByTestId('sync-status-popover');
  expect(within(popover).getByText('Saving…')).toBeTruthy();
});

test('each change is announced once through the polite status region, and hiding clears it', () => {
  const change = show({
    kind: 'reconnecting',
    pages: ['roadmap'],
    creating: [],
    lastSyncedAt: null,
  });
  expect(announcer().textContent).toBe('Reconnecting · 1 page waiting');
  change({ kind: 'offline', pages: ['roadmap'], creating: [], lastSyncedAt: null });
  expect(announcer().textContent).toBe('Working offline · 1 page waiting');
  change({ kind: 'offline', pages: [], creating: [], lastSyncedAt: null });
  expect(announcer().textContent).toBe('Working offline');
  change({ kind: 'hidden' });
  expect(announcer().textContent).toBe('');
});

test.each([
  {
    status: { kind: 'update-required' } as const,
    project: 'cloud',
    body: 'This page is out of date and can no longer sync. Reload to keep working.',
    actions: ['Reload'],
    dismissible: false,
  },
  {
    status: { kind: 'server-stopped' } as const,
    project: 'local',
    body: 'Your edits are kept in this window. Restart the server to keep saving.',
    actions: [],
    dismissible: false,
  },
  {
    status: { kind: 'recovery-failed' } as const,
    project: 'cloud',
    body: 'Your unsent edits are still in this window, but no copy of them could be kept on this device. Keep this window open.',
    actions: [],
    dismissible: true,
  },
  {
    status: { kind: 'edits-kept', documentPaths: ['plan'] } as const,
    project: 'cloud',
    body: 'They are in a recovery copy on this device, which says why they were kept.',
    actions: ['Show'],
    dismissible: true,
  },
  {
    status: {
      kind: 'create-failed',
      documentPath: 'Untitled 3',
      detail: null,
      keptIn: 'device',
      attempt: 'refused',
    } as const,
    project: 'cloud',
    body: 'It exists only on this device so far.',
    actions: ['Try again'],
    dismissible: true,
  },
  {
    status: { kind: 'save-refused', documentPaths: ['pricing'] } as const,
    project: 'cloud',
    body: 'Your text is kept in a recovery copy on this device.',
    actions: ['Show'],
    dismissible: true,
  },
  {
    status: { kind: 'no-edit-access', documentPaths: ['roadmap'] } as const,
    project: 'cloud',
    body: 'You no longer have edit access. Your unsaved text is kept on this device.',
    actions: ['Show'],
    dismissible: true,
  },
] as const)(
  'a red $status.kind dot also toasts its popover title, sentence and actions',
  async ({ status, project: brain, body, actions, dismissible }) => {
    show(status, brain);
    const title = dot().getAttribute('aria-label') ?? '';
    const notice = await findToast(title);
    expect(notice.querySelector('[data-slot="notice-description"]')?.textContent).toBe(body);
    expect(shownNotices().map((item) => item.title)).toEqual([title]);
    expect(within(notice).queryByRole('button', { name: 'Close toast' }) !== null).toBe(
      dismissible,
    );
    expect(buttonsIn(notice)).toEqual([
      'Copy message',
      ...(dismissible ? ['Close toast'] : []),
      ...actions,
    ]);

    const popover = await openPopover();
    expect(within(popover).getByRole('heading', { name: title })).toBeTruthy();
    expect(within(popover).getByText(body)).toBeTruthy();
  },
);

test('a red toast stays until its state is resolved, then closes as the dot turns green', async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const change = show({ kind: 'update-required' });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(toastTitled('Reload to keep saving')).toBeDefined();
  act(() => {
    noticeToast.show({ title: 'Reading time control' });
  });
  expect(toastTitled('Reading time control')).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(toastTitled('Reading time control')).toBeUndefined();
  expect(toastTitled('Reload to keep saving')).toBeDefined();
  vi.useRealTimers();

  change({ kind: 'fixed' });
  await waitFor(() => expect(shownNoticeCards()).toEqual([]));
  expect(dot().getAttribute('aria-label')).toBe('All edits saved');
});

test('a full brain keeps its red dot and only a separate failed create raises a toast', async () => {
  const full = { kind: 'storage-full', documentPath: null } as const;
  const failedCreate = {
    kind: 'create-failed',
    documentPath: 'Roadmap',
    detail: null,
    keptIn: 'device',
    attempt: 'refused',
  } as const;
  const view = (issues: readonly ShownSyncStatus[]) => (
    <BrainSettingsOpenerContext value={vi.fn()}>
      <BaseToaster />
      <SyncStatusIndicator issues={issues} brain="cloud" />
    </BrainSettingsOpenerContext>
  );
  const host = renderWithI18n(view(modelIssues([full, failedCreate])));
  const notice = await findToast("Couldn't create Roadmap");
  expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't create Roadmap"]);
  const popover = await openPopover();
  const headings = () =>
    within(popover)
      .getAllByRole('heading')
      .map((heading) => heading.textContent);
  expect(headings()).toEqual(['This brain is full', "Couldn't create Roadmap"]);
  host.rerender(view(modelIssues([full])));
  expect(dot().dataset.tone).toBe('red');
  expect(announcer().textContent).toBe('This brain is full');
  await waitFor(() => expect(notice).not.toBeInTheDocument());
  expect(headings()).toEqual(['This brain is full']);
  expect(shownNotices()).toEqual([]);
  host.rerender(view(modelIssues([full], 'offline')));
  expect(headings()).toEqual(['This brain is full', 'Working offline']);
  expect(shownNotices()).toEqual([]);
});

test('a red transition a toast announces is not announced again by the dot, but a gray one is', async () => {
  const change = show({ kind: 'saving-slow' });
  expect(announcer().textContent).toBe('Saving…');
  const viewport = page.getByRole('region', { name: 'Notifications', exact: true }).element();
  const events = recordLiveRegions();
  const baseMessages = () =>
    events()
      .filter((event) => event.kind === 'write' && event.element === viewport)
      .map((event) => event.state.text)
      .filter(Boolean);
  change(STUCK);
  const notice = baseToast('Edits not saved yet');
  await expect.element(notice).toBeVisible();
  expect(announcer().textContent).toBe('');
  expect(viewport.getAttribute('aria-live')).toBe('polite');
  expect(shownNotices().map(({ title }) => title)).toEqual(['Edits not saved yet']);
  expect(baseMessages()).toContainEqual(expect.stringContaining('Edits not saved yet'));
  change({ kind: 'fixed' });
  await expect.element(notice).not.toBeInTheDocument();
  expect(announcer().textContent).toBe('All edits saved');

  const beforeSignOut = baseMessages();
  change({ kind: 'hidden' }, 'signed-out');
  const signedOut = await findToast('Signed out');
  expect(shownNotices().map(({ title }) => title)).toEqual(['Signed out']);
  expect(baseMessages().slice(beforeSignOut.length)).toEqual([
    expect.stringContaining('Signed out'),
  ]);
  change({ kind: 'hidden' }, null);
  await waitFor(() => expect(signedOut).not.toBeInTheDocument());
  expect(shownNotices()).toEqual([]);
  expect(baseMessages().slice(beforeSignOut.length)).toEqual([
    expect.stringContaining('Signed out'),
  ]);
});

test('a dismissed toast stays closed while its state lasts and comes back when the state returns', async () => {
  const change = show({ kind: 'save-refused', documentPaths: ['pricing'] });
  const notice = await findToast("Couldn't save pricing");
  await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
  await waitFor(() => expect(shownNoticeCards()).toEqual([]));

  change({ kind: 'save-refused', documentPaths: ['pricing', 'roadmap'] });
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(shownNoticeCards()).toEqual([]);

  change({ kind: 'hidden' });
  change({ kind: 'save-refused', documentPaths: ['launch'] });
  await findToast("Couldn't save launch");
});

test('after its toast is dismissed, a later change in a red state is announced by the dot', async () => {
  const change = show({ kind: 'save-refused', documentPaths: ['pricing'] });
  const notice = await findToast("Couldn't save pricing");
  expect(announcer().textContent).toBe('');
  await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
  await waitFor(() => expect(shownNoticeCards()).toEqual([]));
  expect(announcer().textContent).toBe('');

  change({ kind: 'save-refused', documentPaths: ['pricing', 'roadmap'] });
  expect(announcer().textContent).toBe("Couldn't save 2 pages");
  expect(shownNoticeCards()).toEqual([]);
});

test('Try again in a toast resends through the window’s current pool', async () => {
  shortenRetry(200);
  const first = fakeSyncPool();
  const transport = fakeCollabSockets();
  const session = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: transport.Socket },
    },
  );
  const current = new ProviderPool(1, { session });
  onTestFinished(() => {
    current.close('roadmap', false);
    current.dispose();
    session.dispose();
  });
  const entry = current.open('roadmap');
  if (entry?.kind !== 'active') throw new Error('Expected an active page');
  current.setActive('roadmap');
  await expect.poll(() => entry.provider.isAttached).toBe(true);
  entry.provider.document.getText('source').insert(0, 'Waiting to sync');
  expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
  const resend = vi.spyOn(entry.provider, 'forceSync');
  const renderDot = (shown: StuckSaveRetryPool) => (
    <>
      <BaseToaster />
      <SyncStatusIndicator issues={[STUCK]} brain="cloud" pool={shown} />
    </>
  );
  const view = renderWithI18n(renderDot(first));
  const notice = await findToast('Edits not saved yet');
  view.rerender(renderDot(current));
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  expect(resend).toHaveBeenCalledOnce();
  expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(first.resyncUnsavedWork).not.toHaveBeenCalled();
  view.rerender(renderDot(current));
  expect(await findToast('Edits not saved yet')).toBe(notice);
  expect(resend).toHaveBeenCalledOnce();
  await expect
    .element(page.elementLocator(notice).getByRole('button', { name: 'Try again' }))
    .toBeVisible();
});

test('update required says the same words in its toast, its popover and the window banner', async () => {
  const sentence = 'This page is out of date and can no longer sync. Reload to keep working.';
  renderWithI18n(<AppUpdateRequiredBanner />);
  show({ kind: 'update-required' });
  const banner = await screen.findByTestId('app-update-required-banner');
  expect(within(banner).getByText(sentence)).toBeTruthy();
  const notice = await findToast('Reload to keep saving');
  expect(within(notice).getByText(sentence)).toBeTruthy();
  const popover = await openPopover();
  expect(within(popover).getByText(sentence)).toBeTruthy();
});

const stableDownloadUrl = 'https://openknowledge.ai/download';
const betaDownloadUrl = 'https://openknowledge.ai/download/beta';
const legacyBetaDownloadUrl =
  'https://github.com/inkeep/openknowledge/releases?q=beta&expanded=true';
const cloudDownloadUrl = 'https://openknowledge.ai/download/cloud';
const DESKTOP_UPDATE_REQUIRED_TITLE = "This version can't save to the cloud anymore";

test.for([
  { edition: 'stable', downloadUrl: stableDownloadUrl },
  { edition: 'beta', downloadUrl: betaDownloadUrl },
  { edition: 'legacy-beta', downloadUrl: legacyBetaDownloadUrl },
  { edition: 'cloud', downloadUrl: cloudDownloadUrl },
] as const)(
  'required-update notices offer Update, and the $edition download once update checks are unavailable',
  async ({ edition, downloadUrl }, { onTestFinished }) => {
    const { bridge, openedUrls } = requiredUpdateDesktop(edition, 'available');
    const query = vi.fn(bridge.state.query);
    vi.stubGlobal('okDesktop', { ...bridge, state: { query } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    await act(async () => {
      renderWithI18n(<AppUpdateRequiredBanner />);
      show({ kind: 'update-required' });
    });

    const banner = within(await screen.findByTestId('app-update-required-banner'));
    const notice = within(await findToast(DESKTOP_UPDATE_REQUIRED_TITLE));
    const update = { name: 'Update' };
    expect(await notice.findByRole('button', update)).toBeVisible();
    expect(notice.queryByRole('link', { name: 'Download' })).toBeNull();
    query.mockImplementation(requiredUpdateDesktop(edition, 'unavailable').bridge.state.query);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(notice.queryByRole('button', update)).toBeNull());

    const bannerHref = banner.getByRole('link', { name: 'Download' }).getAttribute('href');
    const toastLink = notice.getByRole('link', { name: 'Download' });
    const toastHref = toastLink.getAttribute('href');
    await userEvent.click(toastLink);

    const popover = within(await openPopover());
    const popoverHref = popover.getByRole('link', { name: 'Download' }).getAttribute('href');
    expect({ bannerHref, toastHref, popoverHref, openedUrls }).toEqual({
      bannerHref: downloadUrl,
      toastHref: downloadUrl,
      popoverHref: downloadUrl,
      openedUrls: [downloadUrl],
    });
  },
);

test.for([
  { edition: 'stable', downloadUrl: stableDownloadUrl },
  { edition: 'beta-stamped-stable', downloadUrl: stableDownloadUrl },
  { edition: 'beta', downloadUrl: betaDownloadUrl },
  { edition: 'legacy-beta', downloadUrl: legacyBetaDownloadUrl },
  { edition: 'cloud', downloadUrl: cloudDownloadUrl },
] as const)(
  'Download opens the $edition destination before availability is known',
  async ({ edition, downloadUrl }, { onTestFinished }) => {
    const { bridge, openedUrls } = requiredUpdateDesktop(edition, 'available');
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof bridge.state.query>>>();
    const query = vi.fn(() => pending.promise);
    vi.stubGlobal('okDesktop', { ...bridge, state: { query } });
    onTestFinished(async () => {
      pending.resolve(await bridge.state.query());
      vi.unstubAllGlobals();
    });

    show({ kind: 'update-required' });
    const notice = within(await findToast(DESKTOP_UPDATE_REQUIRED_TITLE));
    const link = notice.getByRole('link', { name: 'Download' });
    expect(query).toHaveBeenCalled();
    await userEvent.click(link);
    await userEvent.click(link, { button: 'middle' });

    expect({ href: link.getAttribute('href'), openedUrls }).toEqual({
      href: downloadUrl,
      openedUrls: [downloadUrl, downloadUrl],
    });
  },
);

test('a toast follows its state as it changes rather than stacking a second one', async () => {
  const change = show({ kind: 'save-refused', documentPaths: ['pricing'] });
  await findToast("Couldn't save pricing");
  change({ kind: 'save-refused', documentPaths: ['pricing', 'roadmap'] });
  await findToast("Couldn't save 2 pages");
  expect(shownNoticeCards()).toHaveLength(1);
});

test('two dots in one window fire one toast', async () => {
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator issues={[STUCK]} brain="cloud" />
      <SyncStatusIndicator issues={[STUCK]} brain="cloud" />
    </>,
  );
  await findToast('Edits not saved yet');
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(shownNotices()).toHaveLength(1);
});

test('Show on a refused page toast opens the dot popover with its recovery copy', async () => {
  const pricing = offerRecovery('r7', 'pricing.md', true);
  show({ kind: 'save-refused', documentPaths: ['pricing.md'] });
  const notice = await findToast("Couldn't save pricing");
  expect(screen.queryByTestId('sync-status-popover')).toBeNull();
  await userEvent.click(within(notice).getByRole('button', { name: 'Show' }));
  const popover = await screen.findByTestId('sync-status-popover');
  await userEvent.click(
    within(popover).getByRole('button', { name: 'Download recovery copy of pricing' }),
  );
  expect(pricing.onDownload).toHaveBeenCalledOnce();
});

test.each([
  {
    account: 'signed-out',
    title: 'Signed out',
    body: 'Sign in again to save. Your edits are kept on this device until then.',
    action: 'Sign in',
  },
  {
    account: 'other-account',
    title: 'Signed in as someone else',
    body: 'Reload to continue with the account now signed in. Your edits stay saved on this device for the original account.',
    action: 'Reload',
  },
] as const)(
  '$title is a toast that cannot be dismissed, off the dot, until resolved',
  async ({ account, title, body, action }) => {
    const change = show({ kind: 'hidden' }, 'cloud', account);
    const notice = await findToast(title);
    expect(notice.querySelector('[data-slot="notice-description"]')?.textContent).toBe(body);
    expect(buttonsIn(notice)).toEqual(['Copy message', action]);
    expect(screen.queryByTestId('sync-status-dot')).toBeNull();
    expect(announcer().textContent).toBe('');

    change({ kind: 'hidden' }, null);
    await waitFor(() => expect(shownNoticeCards()).toEqual([]));
  },
);

async function motion(value: 'reduce' | 'no-preference') {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function enteringTransitions(): string[] {
  const shape = dot().querySelector('[aria-hidden="true"]');
  if (shape === null) throw new Error('the dot has no shape');
  return shape
    .getAnimations()
    .map((animation) => {
      expect(animation).toBeInstanceOf(CSSTransition);
      return (animation as CSSTransition).transitionProperty;
    })
    .sort();
}

test('the dot fades and scales in once per change, and only fades with reduced motion', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await motion('no-preference');
  const change = show({ kind: 'saving-slow' }, 'local');
  expect(enteringTransitions()).toEqual(['opacity', 'scale']);
  await act(async () => {
    await Promise.all(
      dot()
        .querySelector('[aria-hidden="true"]')
        ?.getAnimations()
        .map((a) => a.finished) ?? [],
    );
  });
  expect(enteringTransitions()).toEqual([]);

  await motion('reduce');
  change(STUCK);
  expect(enteringTransitions()).toEqual(['opacity']);
});

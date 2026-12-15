import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({ activeDocName: null, activeTarget: null }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: async () => {} }) };
});

const { CommandPalette } = await import('./CommandPalette');
const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const RETRY_AFTER_SECONDS = 2;
const OFFLINE = 'Not available offline. This will load when you reconnect.';
const originalUrl = window.location.href;

withAppStylesheet();

beforeEach(() => {
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  setBrowserBrainId(BRAIN_ID);
  setViewMenuState({ hiddenFilesOffered: true, canChangeShowHiddenFiles: true });
  resetBrainApiReportsForTests();
});

afterEach(() => {
  cleanup();
  __resetViewMenuStateForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalUrl);
});

test.each([
  ['appears', 'hidden files', 'toggle-show-hidden-files'],
  ['disappears', 'hidden files', 'toggle-show-hidden-files'],
  ['disappears in a scrolled palette', 'e', 'send-feedback'],
] as const)(
  'activates the pressed command when the search status %s',
  async (statusChange, query, commandId) => {
    const preparingResponse = Response.json(
      {
        defined: true,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Project search index is building',
        data: { reason: 'index_building', retryable: true, retryAfterSeconds: RETRY_AFTER_SECONDS },
      },
      { status: 503 },
    );
    const firstSearch = Promise.withResolvers<Response>();
    const search = vi
      .fn(async () => Response.json({ items: [] }))
      .mockImplementationOnce(() => firstSearch.promise);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      if (url.pathname.endsWith('/search')) return search();
      return Response.json({ items: [], truncated: false });
    });

    const onToggle = vi.fn();
    onTestFinished(subscribeLocalMenuAction(['toggle-show-hidden-files'], onToggle));
    onTestFinished(() => firstSearch.resolve(preparingResponse));
    renderWithI18n(
      <TooltipProvider>
        <CommandPalette bridge={null} open onOpenChange={() => {}} />
      </TooltipProvider>,
    );

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await userEvent.fill(screen.getByRole('combobox'), query);
    const preparing = page.getByText('Preparing search', { exact: true });
    if (statusChange !== 'appears') {
      firstSearch.resolve(preparingResponse);
      await expect.element(preparing).toBeVisible();
    }

    const scrolled = commandId === 'send-feedback';
    const feedback = page.getByRole('dialog', { name: 'How do you like OpenKnowledge?' });
    if (scrolled) {
      const list = screen.getByRole('listbox');
      list.scrollTop = list.scrollHeight;
      expect(list.scrollTop).toBeGreaterThan(0);
    }

    const testId = `command-palette-${commandId}`;
    const command = page.getByTestId(testId);
    await command.hover();
    const option = screen.getByTestId(testId);
    const pressed = vi.fn((event: PointerEvent) => event.isTrusted);
    option.addEventListener('pointerdown', pressed, { once: true });
    const rect = option.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect();
    const point = {
      x: rect.x + rect.width / 2 + (frame?.x ?? 0),
      y: rect.y + rect.height / 2 + (frame?.y ?? 0),
      button: 'left' as const,
      clickCount: 1,
    };
    const mouse = cdp();
    await mouse.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    try {
      expect(pressed).toHaveReturnedWith(true);
      if (statusChange === 'appears') {
        firstSearch.resolve(preparingResponse);
        await expect.element(preparing).toBeVisible();
      } else {
        await act(() => vi.advanceTimersByTimeAsync(RETRY_AFTER_SECONDS * 1000));
        await expect.element(preparing).not.toBeInTheDocument();
      }
      expect(onToggle).not.toHaveBeenCalled();
      if (scrolled) await expect.element(feedback).not.toBeInTheDocument();
    } finally {
      await mouse.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
    }

    if (scrolled) {
      await expect.element(feedback).toBeVisible();
    } else {
      expect(onToggle).toHaveBeenCalledOnce();
    }
  },
);

test.each(['appears', 'replaces Preparing search', 'disappears'] as const)(
  'activates the pressed command when the offline status %s',
  async (statusChange) => {
    const networkFailure = Promise.withResolvers<Response>();
    const search = vi.fn(async () => Response.json({ items: [] }));
    if (statusChange === 'replaces Preparing search') {
      search.mockResolvedValueOnce(
        Response.json(
          {
            defined: true,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Project search index is building',
            data: {
              reason: 'index_building',
              retryable: true,
              retryAfterSeconds: RETRY_AFTER_SECONDS,
            },
          },
          { status: 503 },
        ),
      );
    }
    search.mockImplementationOnce(() => networkFailure.promise);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      if (url.pathname.endsWith('/search')) return search();
      return Response.json({ items: [], truncated: false });
    });

    const onToggle = vi.fn();
    onTestFinished(subscribeLocalMenuAction(['toggle-show-hidden-files'], onToggle));
    onTestFinished(() => networkFailure.resolve(Response.json({ items: [] })));
    renderWithI18n(
      <TooltipProvider>
        <CommandPalette bridge={null} open onOpenChange={() => {}} />
      </TooltipProvider>,
    );

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await userEvent.fill(screen.getByRole('combobox'), 'hidden files');
    const offline = page.getByText(OFFLINE, { exact: true });
    const preparing = page.getByText('Preparing search', { exact: true });
    if (statusChange === 'replaces Preparing search') {
      await expect.element(preparing).toBeVisible();
    } else {
      await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    }
    if (statusChange === 'disappears') {
      networkFailure.reject(new TypeError('Failed to fetch'));
      await expect.element(offline).toBeVisible();
    } else {
      expect(screen.queryByText(OFFLINE)).toBeNull();
    }

    const testId = 'command-palette-toggle-show-hidden-files';
    await page.getByTestId(testId).hover();
    const option = screen.getByTestId(testId);
    const pressed = vi.fn((event: PointerEvent) => event.isTrusted);
    option.addEventListener('pointerdown', pressed, { once: true });
    const rect = option.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect();
    const point = {
      x: rect.x + rect.width / 2 + (frame?.x ?? 0),
      y: rect.y + rect.height / 2 + (frame?.y ?? 0),
      button: 'left' as const,
      clickCount: 1,
    };
    const mouse = cdp();
    await mouse.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    try {
      expect(pressed).toHaveReturnedWith(true);
      if (statusChange === 'disappears') {
        act(() => notifyConnectionRecovered());
        await expect.element(offline).not.toBeInTheDocument();
      } else {
        if (statusChange === 'replaces Preparing search') {
          await act(() => vi.advanceTimersByTimeAsync(RETRY_AFTER_SECONDS * 1000));
          await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
        }
        networkFailure.reject(new TypeError('Failed to fetch'));
        await expect.element(offline).toBeVisible();
        await expect.element(preparing).not.toBeInTheDocument();
      }
      expect(onToggle).not.toHaveBeenCalled();
    } finally {
      await mouse.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
    }

    expect(onToggle).toHaveBeenCalledOnce();
  },
);

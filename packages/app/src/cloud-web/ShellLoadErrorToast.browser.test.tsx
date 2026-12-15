import { onlineManager } from '@tanstack/react-query';
import { act, configure, getConfig, screen, within } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn } from '@/components/ui/base-toast.test-helper';
import { Input } from '@/components/ui/input';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { expectNoticeSurvivesSwipes } from '@/components/ui/toast-swipe.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { toast } from '@/lib/toast';
import { colorContrastOf } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellLoadErrorToast } from './ShellLoadErrorToast';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACCOUNT_MESSAGE = "Couldn't load account details.";
const WORKSPACES_MESSAGE = "Couldn't load workspaces.";
const OFFLINE_MESSAGE = 'Not available offline. This will load when you reconnect.';

test('keeps the initial failure visible when the application root replays effects', async () => {
  const previous = getConfig().reactStrictMode;
  configure({ reactStrictMode: true });
  onTestFinished(() => configure({ reactStrictMode: previous }));
  const frames: FrameRequestCallback[] = [];
  let frameId = 0;
  const animation = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.push(callback);
    return ++frameId;
  });
  onTestFinished(() => animation.mockRestore());
  let frameAdvanced = false;
  requestAnimationFrame(() => {
    frameAdvanced = true;
  });
  mountSettingsSection(() => <View message={ACCOUNT_MESSAGE} expanded={false} />);
  const notice = await screen.findByText(ACCOUNT_MESSAGE);
  await act(async () => {
    while (frames.length > 0) {
      for (const frame of frames.splice(0)) frame(performance.now());
      await Promise.resolve();
    }
  });
  expect(frameAdvanced).toBe(true);
  const card = notice.closest('[data-slot="notice-card"]');
  expect(card).toBeVisible();
  expect(card).not.toHaveAttribute('data-ending-style');
});

function View({ message, expanded }: { readonly message: string; readonly expanded: boolean }) {
  const [failed, setFailed] = useState(true);
  const [attempts, setAttempts] = useState(0);
  return (
    <ShellSidebarProvider defaultOpen={expanded}>
      <ShellSidebar aria-label="Workspace">
        {failed ? (
          <ShellLoadErrorToast
            message={message}
            onRetry={async () => {
              setAttempts((value) => value + 1);
              return { isError: true };
            }}
          />
        ) : null}
      </ShellSidebar>
      <p>Attempts: {attempts}</p>
      <Button onClick={() => setFailed(false)}>Finish loading</Button>
    </ShellSidebarProvider>
  );
}

for (const expanded of [false, true]) {
  test.each([ACCOUNT_MESSAGE, WORKSPACES_MESSAGE])(
    `shows %s in one toast outside the ${expanded ? 'expanded' : 'collapsed'} sidebar and clears it on recovery`,
    async (message) => {
      const h = mountSettingsSection(() => (
        <StrictMode>
          <View message={message} expanded={expanded} />
        </StrictMode>
      ));
      const sidebar = screen.getByRole('navigation', { name: 'Workspace' });
      const notice = await screen.findByText(message);
      expect(sidebar.contains(notice)).toBe(false);
      expect(within(sidebar).queryByRole('button')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Close toast' })).toBeNull();
      await h.user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('Attempts: 1')).toBeTruthy();
      expect(screen.getAllByText(message)).toHaveLength(1);
      await h.user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('Attempts: 2')).toBeTruthy();
      expect(screen.getAllByText(message)).toHaveLength(1);
      await h.user.click(screen.getByRole('button', { name: 'Finish loading' }));
      await vi.waitFor(() => expect(screen.queryByText(message)).toBeNull());
    },
  );
}

test('updates the same toast for offline status and offers retry when online again', async () => {
  const h = mountSettingsSection(() => <View message={ACCOUNT_MESSAGE} expanded={false} />);
  const card = await screen.findByRole('dialog', { name: ACCOUNT_MESSAGE });
  act(() => onlineManager.setOnline(false));
  expect(await screen.findByRole('dialog', { name: OFFLINE_MESSAGE })).toBe(card);
  expect(screen.queryByText(ACCOUNT_MESSAGE)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  act(() => onlineManager.setOnline(true));
  const retry = await screen.findByRole('button', { name: 'Try again' });
  await expect.poll(() => getComputedStyle(card).opacity).toBe('1');
  const contrast = await colorContrastOf(retry);
  expect(contrast.checked.length).toBeGreaterThan(0);
  expect(contrast.failing).toEqual([]);
  expect(contrast.undetermined).toEqual([]);
  await h.user.click(retry);
  expect(await screen.findByText('Attempts: 1')).toBeTruthy();
  expect(screen.getAllByText(ACCOUNT_MESSAGE)).toHaveLength(1);
  expect(screen.queryByText(OFFLINE_MESSAGE)).toBeNull();
});

test('shows retry progress, prevents overlapping retries and explains another failure', async () => {
  const { promise: answer, resolve: finish } = Promise.withResolvers<{ isError: boolean }>();
  const retry = vi.fn(() => answer);
  onTestFinished(() => finish({ isError: true }));
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const h = mountSettingsSection(() => (
    <>
      <Button>Sidebar</Button>
      <ShellLoadErrorToast message={ACCOUNT_MESSAGE} onRetry={retry} />
    </>
  ));
  const current = page.getByRole('dialog', { name: ACCOUNT_MESSAGE });
  await expect.element(current).toBeVisible();
  const card = screen.getByRole('dialog', { name: ACCOUNT_MESSAGE });
  expect(card.closest('[data-slot="toast-viewport"]')).toBeInTheDocument();
  await current.getByRole('button', { name: 'Try again' }).click();
  const busy = current.getByRole('button', { name: 'Retrying…' });
  await expect.element(busy).toBeVisible();
  const pending = busy.element();
  expect(pending.closest('[data-slot="notice-card"]')).toBe(card);
  expect(pending).toHaveAttribute('aria-disabled', 'true');
  expect(pending.querySelector('[role="status"]')).toBeVisible();
  const sidebar = screen.getByRole('button', { name: 'Sidebar' });
  sidebar.focus();
  await commands.parkPointerOutsideViewport();
  await act(async () => {
    toast.show({ title: 'Sending report', leading: 'spinner' });
  });
  const sending = screen.getByRole('dialog', { name: 'Sending report' });
  expect(within(sending).getByRole('button', { name: 'Close toast' })).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await expect
    .element(page.getByRole('dialog', { name: 'Sending report' }))
    .not.toBeInTheDocument();
  expect(card).not.toHaveAttribute('data-ending-style');
  vi.useRealTimers();
  pending.focus();
  expect(document.activeElement).toBe(pending);
  await h.user.keyboard('{Escape}');
  expect(document.activeElement).toBe(pending);
  expect(card).not.toHaveAttribute('data-ending-style');
  await h.user.keyboard('{Enter}');
  await h.user.keyboard(' ');
  expect(retry).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Close toast' })).toBeNull();
  await expectNoticeSurvivesSwipes(card);
  await act(async () => finish({ isError: true }));
  const result = await screen.findByText('The retry failed. Try again.');
  expect(result.closest('[data-slot="notice-card"]')).toBe(card);
  expect(screen.getByRole('button', { name: 'Try again' })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(screen.getAllByText(ACCOUNT_MESSAGE)).toHaveLength(1);
});

test.each(['surviving notice', 'invoker', 'opened destination'] as const)(
  'a successful retry returns focus to the %s',
  async (destination) => {
    const reply = Promise.withResolvers<void>();
    onTestFinished(() => reply.resolve());
    function SidebarFailure() {
      const [failed, setFailed] = useState(true);
      return (
        <>
          <Button>Workspace</Button>
          {!failed && destination === 'opened destination' && (
            <Input
              aria-label="Brain search"
              ref={(field) => {
                field?.focus();
              }}
            />
          )}
          {failed && (
            <ShellLoadErrorToast
              message={ACCOUNT_MESSAGE}
              onRetry={async () => {
                await reply.promise;
                setFailed(false);
                return { isError: false };
              }}
            />
          )}
          <BaseToaster />
        </>
      );
    }
    renderWithI18n(<SidebarFailure />);
    const invoker = screen.getByRole('button', { name: 'Workspace' });
    await userEvent.click(invoker);
    if (destination === 'surviving notice') {
      act(() => {
        toast.show({ title: 'Other notice', lifetime: { kind: 'until-closed' } });
      });
    }
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    const pending = await screen.findByRole('button', { name: 'Retrying…' });
    expect(pending).toHaveFocus();
    await act(async () => reply.resolve());
    await expect
      .element(page.getByRole('dialog', { name: ACCOUNT_MESSAGE }))
      .not.toBeInTheDocument();
    const target =
      destination === 'surviving notice'
        ? screen.getByRole('dialog', { name: 'Other notice' })
        : destination === 'opened destination'
          ? screen.getByRole('textbox', { name: 'Brain search' })
          : invoker;
    expect(target).toHaveFocus();
  },
);

test('a timed notice resumes when going offline removes the focused retry without focusout', async () => {
  await commands.parkPointerOutsideViewport();
  mountSettingsSection(() => <View message={ACCOUNT_MESSAGE} expanded={false} />);
  const retry = await screen.findByRole('button', { name: 'Try again' });
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  act(() => {
    toast.show({ title: 'Saved draft' });
  });
  const finite = page.getByRole('dialog', { name: 'Saved draft' });
  expect(finite.element()).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1200));
  act(() => retry.focus());
  expect(retry).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(finite.element()).not.toHaveAttribute('data-ending-style');
  onTestFinished(() => onlineManager.setOnline(true));
  const omitRemovalEvent = (event: FocusEvent) => {
    if (event.target === retry && !event.relatedTarget) event.stopImmediatePropagation();
  };
  window.addEventListener('focusout', omitRemovalEvent, true);
  onTestFinished(() => window.removeEventListener('focusout', omitRemovalEvent, true));
  await act(async () => onlineManager.setOnline(false));
  expect(retry.isConnected).toBe(false);
  expect(document.activeElement).toBe(document.body);
  await expectToastExpiresIn(finite, 2800);
});

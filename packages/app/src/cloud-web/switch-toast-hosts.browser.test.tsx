import { act, cleanup, screen } from '@testing-library/react';
import { type ReactNode, StrictMode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainSwitchFailureToast } from './BrainSwitchFailureToast';
import type { BrainSwitchFailure } from './brain-switch';
import { UploadsStoppedToast } from './ShellSwitchFeedback';

const live = vi.hoisted(() => ({
  failure: null as BrainSwitchFailure | null,
  uploadsStopped: false,
  dismissFailure: vi.fn(),
  dismissUploadsStopped: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({}),
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: '/docs' } }),
}));

vi.mock('./brain-switch', () => ({
  useBrainSwitchFailure: () => live.failure,
  dismissBrainSwitchFailure: live.dismissFailure,
  retryBrainSwitch: vi.fn(),
}));

vi.mock('@/editor/image-upload/cloud-upload-queue', () => ({
  useUploadsStoppedOnLeave: () => live.uploadsStopped,
  dismissUploadsStoppedOnLeave: live.dismissUploadsStopped,
}));

afterEach(() => {
  act(() => {
    toast.clearAll();
  });
  cleanup();
  live.failure = null;
  live.uploadsStopped = false;
  live.dismissFailure.mockClear();
  live.dismissUploadsStopped.mockClear();
});

function hasToast(title: string) {
  return shownNotices().some((notice) => notice.title === title);
}

async function nextFrames(): Promise<void> {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

function renderHost(host: ReactNode) {
  const tree = (mounted: boolean) => (
    <StrictMode>
      <Input aria-label="Search" />
      <BaseToaster />
      {mounted ? host : null}
    </StrictMode>
  );
  const view = renderWithI18n(tree(true));
  return {
    unmountHost: () => view.rerender(tree(false)),
    remountHost: () => view.rerender(tree(true)),
  };
}

describe('a toast host takes its toast with it when it unmounts and brings a still-live one back', () => {
  test('the brain switch failure', async () => {
    live.failure = {
      target: {
        workspace: 'docs',
        brain: 'guides',
        name: 'Guides',
        refreshBrains: () => {},
        focus: 'stay',
      },
      reason: 'unreachable',
      shownOn: '/docs',
      leftFrom: '/acme',
    };
    const focusLost = vi.fn();
    const host = renderHost(<BrainSwitchFailureToast onFocusLost={focusLost} />);
    await vi.waitFor(() => expect(hasToast("Couldn't open Guides")).toBe(true));
    await nextFrames();
    expect(hasToast("Couldn't open Guides")).toBe(true);

    host.unmountHost();
    await vi.waitFor(() => expect(hasToast("Couldn't open Guides")).toBe(false));
    await nextFrames();
    expect(live.dismissFailure).not.toHaveBeenCalled();

    await commands.parkPointerOutsideViewport();
    const field = page.getByRole('textbox', { name: 'Search' });
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    host.remountHost();
    expect(hasToast("Couldn't open Guides")).toBe(true);
    field.element().focus();
    expect(field.element()).toHaveFocus();
    await act(() => vi.advanceTimersByTimeAsync(3999));
    expect(hasToast("Couldn't open Guides")).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(hasToast("Couldn't open Guides")).toBe(false);
    expect(focusLost).not.toHaveBeenCalled();
    expect(live.dismissFailure).toHaveBeenCalledTimes(1);
    expect(field.element()).toHaveFocus();
  });

  test('the uploads stopped when leaving a brain', async () => {
    live.uploadsStopped = true;
    const host = renderHost(<UploadsStoppedToast />);
    await vi.waitFor(() => expect(hasToast('Uploads stopped')).toBe(true));
    await nextFrames();
    expect(hasToast('Uploads stopped')).toBe(true);

    host.unmountHost();
    await vi.waitFor(() => expect(hasToast('Uploads stopped')).toBe(false));
    await nextFrames();
    expect(live.dismissUploadsStopped).not.toHaveBeenCalled();

    host.remountHost();
    await vi.waitFor(() => expect(hasToast('Uploads stopped')).toBe(true));
  });
});

test.each(['Close toast', 'Refresh list'])(
  '%s on a refused switch returns to its invoker',
  async (action) => {
    renderWithI18n(<Button>Brain list</Button>);
    const origin = screen.getByRole('button', { name: 'Brain list' });
    const refreshBrains = vi.fn();
    live.failure = {
      target: {
        workspace: 'docs',
        brain: 'guides',
        name: 'Guides',
        focus: 'stay',
        returnFocusTo: origin,
        refreshBrains,
      },
      reason: 'refused',
      shownOn: '/docs',
      leftFrom: '/acme',
    };
    renderHost(<BrainSwitchFailureToast onFocusLost={() => {}} />);
    const card = page.getByRole('dialog', { name: "Couldn't open Guides" });
    await page.getByRole('textbox', { name: 'Search' }).click();
    await card.getByRole('button', { name: action }).click();
    await expect.element(card).not.toBeInTheDocument();
    expect(origin).toHaveFocus();
    expect(live.dismissFailure).toHaveBeenCalledTimes(1);
    expect(refreshBrains).toHaveBeenCalledTimes(action === 'Refresh list' ? 1 : 0);
  },
);

import { t } from '@lingui/core/macro';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  dismissNotice,
  getNoticesSnapshot,
  installUpdateNoticesBridge,
} from '@/lib/update-notices-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UpdateNoticeToasts } from './UpdateNoticeToasts';

const LONGER_THAN_A_TOAST_MS = 10_000;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function elapse(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await act(() => vi.advanceTimersByTimeAsync(0));
}

function toastFor(text: string): HTMLElement | undefined {
  return shownNoticeCards().find((card) => card.textContent?.includes(text));
}

test('update progress stays without a close button; a ready update, a paused update and a failed install with its actions stay until closed; and a plain result or failure closes on its own', async () => {
  onTestFinished(() => {
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
  });
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  installUpdateNoticesBridge();
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  renderWithI18n(
    <>
      <BaseToaster />
      <UpdateNoticeToasts />
    </>,
  );

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }));
  await elapse(LONGER_THAN_A_TOAST_MS);
  const progress = toastFor('Getting the latest version…');
  if (!progress) throw new Error('The update progress notice disappeared');
  expect(within(progress).getByRole('status', { name: 'Loading' })).toBeTruthy();
  expect(progress?.querySelector('[aria-label="Close toast"]')).toBeNull();
  expect(within(progress).queryAllByRole('button')).toEqual([]);

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await vi.waitFor(() => expect(toastFor('Getting the latest version…')).toBeUndefined());
  await elapse(LONGER_THAN_A_TOAST_MS);
  const ready = toastFor('Version 9.9.9 ready to install');
  if (!ready) throw new Error('The ready update disappeared');
  expect(within(ready).queryByRole('status', { name: 'Loading' })).toBeNull();
  expect(ready?.querySelector('button[aria-label="Close toast"]')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Relaunch' })).toBeTruthy();

  act(() => bridge.updateEvents.relaunchFailed({ version: '9.9.9', message: 'disk full' }));
  const failure = 'Relaunch failed — please restart manually: disk full';
  await vi.waitFor(() => expect(toastFor(failure)?.dataset.type).toBe('error'));
  await elapse(LONGER_THAN_A_TOAST_MS);
  await vi.waitFor(() => expect(toastFor(failure)).toBeUndefined());
  await vi.waitFor(() =>
    expect(shownNoticeCards().some((card) => card.textContent?.includes('ready to install'))).toBe(
      true,
    ),
  );

  act(() =>
    bridge.updateEvents.relaunchFailed({ version: '9.9.9', reason: 'settings-unreadable' }),
  );
  const paused = "Automatic updates are paused until this device's settings file can be read.";
  await vi.waitFor(() => expect(toastFor(paused)?.dataset.type).toBe('error'));
  await elapse(LONGER_THAN_A_TOAST_MS);
  const pausedToast = toastFor(paused) as HTMLElement;
  expect(pausedToast).toBeDefined();
  await userEvent.click(within(pausedToast).getByRole('button', { name: 'Close toast' }));
  await commands.parkPointerOutsideViewport();
  await vi.waitFor(() => expect(toastFor(paused)).toBeUndefined());
  expect(getNoticesSnapshot().some((notice) => t(notice.body) === paused)).toBe(false);

  act(() =>
    bridge.updateEvents.relaunchFailed({
      version: '9.9.9',
      downloadUrl: 'https://example.test/download/9.9.9',
    }),
  );
  const installFailed = "Update to 9.9.9 didn't install.";
  await vi.waitFor(() => expect(toastFor(installFailed)?.dataset.type).toBe('error'));
  await elapse(LONGER_THAN_A_TOAST_MS);
  const stillShown = toastFor(installFailed) as HTMLElement;
  expect(within(stillShown).getByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(within(stillShown).getByRole('link', { name: 'Download manually' })).toBeTruthy();
  await userEvent.click(within(stillShown).getByRole('button', { name: 'Close toast' }));
  await commands.parkPointerOutsideViewport();
  await vi.waitFor(() => expect(toastFor(installFailed)).toBeUndefined());

  act(() => bridge.updateEvents.downloaded({ version: null }));
  await act(async () => {
    bridge.updateEvents.whatsNew({ version: '9.9.9', releaseUrl: 'https://example.test/9.9.9' });
  });
  const updated = 'Updated to Version 9.9.9';
  const card = toastFor(updated);
  expect(card?.dataset.type).toBe('success');
  await elapse(2_500);
  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('es'));
  const translated = 'Actualizado a la versión 9.9.9';
  expect(toastFor(translated)).toBe(card);
  await elapse(1_499);
  expect(toastFor(translated)).toBe(card);
  await elapse(1);
  expect(toastFor(translated)).toBeUndefined();
  expect(bridge.requests.dismissWhatsNew).toContain('9.9.9');
  expect(getNoticesSnapshot()).toEqual([]);
});

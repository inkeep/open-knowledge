import { act, cleanup, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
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

function toastFor(text: string): HTMLElement | undefined {
  return shownNoticeCards().find((card) => card.textContent?.includes(text));
}

test('a Reset to defaults that fails keeps the failure and Reset to defaults on screen until closed', async () => {
  onTestFinished(() => {
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
  });
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({
        schemaIncompatibility: {
          currentBuild: '0.9.0',
          persistedSchemaVersion: 7,
          maxSupported: 6,
        },
      }),
      resetIncompatible: () => Promise.reject(new Error('disk full')),
    },
  });
  installUpdateNoticesBridge();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  renderWithI18n(
    <>
      <BaseToaster />
      <UpdateNoticeToasts />
    </>,
  );
  const schema = 'saved by a newer build than this one (v0.9.0)';
  await vi.waitFor(() => expect(toastFor(schema)).toBeDefined());

  const notice = toastFor(schema) as HTMLElement;
  await userEvent.click(within(notice).getByRole('button', { name: 'Reset to defaults' }));
  await commands.parkPointerOutsideViewport();

  const failure = 'Recovery action failed — please try again: disk full';
  await vi.waitFor(() => expect(toastFor(failure)?.dataset.type).toBe('error'));
  await act(() => vi.advanceTimersByTimeAsync(LONGER_THAN_A_TOAST_MS));
  const stillShown = toastFor(failure) as HTMLElement;
  expect(stillShown).toBeDefined();
  expect(within(stillShown).getByRole('button', { name: 'Reset to defaults' })).toBeTruthy();
  expect(within(stillShown).getByRole('button', { name: 'Close toast' })).toBeTruthy();
  expect(bridge.requests.resetIncompatible).toBe(1);
});

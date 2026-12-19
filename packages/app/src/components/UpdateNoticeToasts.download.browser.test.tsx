import { act, cleanup, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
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

afterEach(() => {
  cleanup();
});

function toastFor(text: string): HTMLElement | undefined {
  return shownNoticeCards().find((card) => card.textContent?.includes(text));
}

test("the download shows its real progress in one card, and the ready card's What's new opens the notes without closing it", async () => {
  onTestFinished(() => {
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
  });
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { openExternal: async () => {} },
  });
  installUpdateNoticesBridge();
  renderWithI18n(
    <>
      <BaseToaster />
      <UpdateNoticeToasts />
    </>,
  );

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.8' }));
  act(() => bridge.updateEvents.downloadProgress({ version: '9.9.9', percent: 12 }));
  const downloading = await vi.waitUntil(() => toastFor('Downloading version 9.9.9'));
  const bar = within(downloading).getByRole('progressbar', { name: 'Download progress' });
  expect(bar.getAttribute('aria-valuenow')).toBe('12');
  expect(downloading.querySelector('[aria-label="Close toast"]')).toBeNull();

  act(() => bridge.updateEvents.downloadProgress({ version: '9.9.9', percent: 64 }));
  await vi.waitFor(() => expect(bar.getAttribute('aria-valuenow')).toBe('64'));
  expect(
    shownNoticeCards().filter((card) => card.textContent?.includes('Downloading')),
  ).toHaveLength(1);

  act(() => bridge.updateEvents.relaunching({ version: '9.9.9' }));
  await vi.waitFor(() => expect(toastFor('Downloading version 9.9.9')).toBeUndefined());
  expect(toastFor('Relaunching to update…')).toBeTruthy();

  act(() => bridge.updateEvents.downloaded({ version: '9.9.10' }));
  const ready = await vi.waitUntil(() => toastFor('Version 9.9.10 is ready'));
  await userEvent.click(within(ready).getByRole('link', { name: "What's new" }));

  await vi.waitFor(() =>
    expect(bridge.requests.openExternal.at(-1)).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v9.9.10',
    ),
  );
  await act(async () => {});
  expect(toastFor('Version 9.9.10 is ready')).toBeTruthy();
  expect(bridge.requests.dismissDownloaded).toEqual([]);
});

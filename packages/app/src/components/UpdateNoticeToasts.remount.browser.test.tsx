import { t } from '@lingui/core/macro';
import { act, cleanup } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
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

async function nextFrames(): Promise<void> {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

test('an update toast leaves with its host without closing the notice, and a remount shows whichever notice is live then', async () => {
  onTestFinished(() => {
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
  });
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  installUpdateNoticesBridge();
  const tree = (mounted: boolean) => (
    <StrictMode>
      <BaseToaster />
      {mounted ? <UpdateNoticeToasts /> : null}
    </StrictMode>
  );
  const view = renderWithI18n(tree(true));
  const progress = 'Getting the latest version…';

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }));
  await vi.waitFor(() => expect(toastFor(progress)).toBeDefined());
  await nextFrames();
  expect(toastFor(progress)).toBeDefined();

  view.rerender(tree(false));
  await vi.waitFor(() => expect(toastFor(progress)).toBeUndefined());
  await nextFrames();
  expect(getNoticesSnapshot().some((notice) => t(notice.body) === progress)).toBe(true);

  view.rerender(tree(true));
  await vi.waitFor(() => expect(toastFor(progress)).toBeDefined());

  view.rerender(tree(false));
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  view.rerender(tree(true));
  await vi.waitFor(() => expect(toastFor('Version 9.9.9 ready to install')).toBeDefined());
  await nextFrames();
  expect(toastFor(progress)).toBeUndefined();
  expect(toastFor('Version 9.9.9 ready to install')).toBeDefined();
});

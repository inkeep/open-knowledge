import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { LegacyConflictNotice } from '@/components/LegacyConflictNotice';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import {
  resetLegacyConflictNoticeForTests,
  setLegacyConflictRecords,
} from '@/lib/legacy-conflict-notice';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from './header-banner-toast.test-helper';

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showLocalBrain(id: string): void {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  act(() => switchBrainScope({ brainPath: null }));
  act(() =>
    enterBrain({
      brain: { host: 'device', brainId },
      server: 'http://127.0.0.1:4100',
    }),
  );
}

function renderNotice() {
  return render(
    <I18nProvider i18n={i18n}>
      <BannerToaster />
      <LegacyConflictNotice />
    </I18nProvider>,
  );
}

async function dismissNotice(): Promise<void> {
  await userEvent.click(closeToastButton(await screen.findByTestId('legacy-conflict-notice')));
  await waitFor(() => expect(screen.queryByTestId('legacy-conflict-notice')).toBeNull());
}

afterEach(async () => {
  await closeBannerToasts();
  vi.restoreAllMocks();
  act(() => resetLegacyConflictNoticeForTests());
  act(() => switchBrainScope({ brainPath: null }));
  localStorage.clear();
});

describe('LegacyConflictNotice', () => {
  test("a dismissal is kept under the shown brain's name and holds for it across reloads, while another brain still shows the notice", async () => {
    showLocalBrain(LOCAL_BRAIN);
    act(() => setLegacyConflictRecords(true));
    const first = renderNotice();

    await dismissNotice();

    expect(
      localStorage.getItem(
        'ok@local/11111111-2222-4333-8444-555555555555:legacy-conflict-notice-dismissed-v1',
      ),
    ).toBe('1');
    first.unmount();

    showLocalBrain(OTHER_LOCAL_BRAIN);
    act(() => setLegacyConflictRecords(true));
    const other = renderNotice();
    expect(await screen.findByTestId('legacy-conflict-notice')).toBeTruthy();
    other.unmount();
    await waitFor(() => expect(screen.queryByTestId('legacy-conflict-notice')).toBeNull());

    act(() => resetLegacyConflictNoticeForTests());
    showLocalBrain(LOCAL_BRAIN);
    act(() => setLegacyConflictRecords(true));
    renderNotice();
    await settleBannerToasts();
    expect(screen.queryByTestId('legacy-conflict-notice')).toBeNull();
  });

  test('a dismissal the device cannot store still hides the notice for this session', async () => {
    showLocalBrain(LOCAL_BRAIN);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    act(() => setLegacyConflictRecords(true));
    const first = renderNotice();

    await dismissNotice();
    first.unmount();
    renderNotice();
    await settleBannerToasts();

    expect(screen.queryByTestId('legacy-conflict-notice')).toBeNull();
  });

  test('with no brain shown a dismissal stores nothing', async () => {
    act(() => setLegacyConflictRecords(true));
    renderNotice();

    await dismissNotice();

    expect(localStorage.length).toBe(0);
  });
});

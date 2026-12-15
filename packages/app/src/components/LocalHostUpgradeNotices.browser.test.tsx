import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { EarlierBrainsNotice, SetAsideBrainNotice } from '@/components/LocalHostUpgradeNotices';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import {
  resetLocalHostUpgradeNoticesForTests,
  setEarlierBrainDatabases,
  setSetAsideBrainDatabase,
} from '@/lib/local-host-upgrade-notices';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from './header-banner-toast.test-helper';

const SET_ASIDE = '/home/me/.openknowledge/projects/older/project.sqlite';
const EARLIER = '/home/me/.openknowledge/projects/earlier/project.sqlite';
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

function renderNotices(children: ReactNode) {
  return render(
    <I18nProvider i18n={i18n}>
      <BannerToaster />
      {children}
    </I18nProvider>,
  );
}

async function dismiss(testId: string): Promise<void> {
  await userEvent.click(closeToastButton(await screen.findByTestId(testId)));
  await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull());
}

async function expectNoNotice(testId: string): Promise<void> {
  await settleBannerToasts();
  expect(screen.queryByTestId(testId)).toBeNull();
}

afterEach(async () => {
  await closeBannerToasts();
  vi.restoreAllMocks();
  act(() => resetLocalHostUpgradeNoticesForTests());
  act(() => switchBrainScope({ brainPath: null }));
  localStorage.clear();
});

describe('SetAsideBrainNotice', () => {
  test('a dismissal holds for the shown brain on this device across reloads, while another brain still shows it', async () => {
    showLocalBrain(LOCAL_BRAIN);
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    const first = renderNotices(<SetAsideBrainNotice />);
    await dismiss('set-aside-project-notice');
    first.unmount();

    act(() => resetLocalHostUpgradeNoticesForTests());
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    const reloaded = renderNotices(<SetAsideBrainNotice />);
    await expectNoNotice('set-aside-project-notice');
    reloaded.unmount();

    showLocalBrain(OTHER_LOCAL_BRAIN);
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    renderNotices(<SetAsideBrainNotice />);
    expect(await screen.findByTestId('set-aside-project-notice')).toBeTruthy();
  });

  test('a later set-aside database in a brain whose earlier notice was dismissed is shown again', async () => {
    showLocalBrain(LOCAL_BRAIN);
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    renderNotices(<SetAsideBrainNotice />);
    await dismiss('set-aside-project-notice');

    act(() => setSetAsideBrainDatabase('/home/me/.openknowledge/projects/newer/project.sqlite'));
    expect((await screen.findByTestId('set-aside-project-notice')).textContent).toContain('newer');
  });

  test('a dismissal the device cannot store still hides the notice for this session', async () => {
    showLocalBrain(LOCAL_BRAIN);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    const first = renderNotices(<SetAsideBrainNotice />);
    await dismiss('set-aside-project-notice');
    first.unmount();
    renderNotices(<SetAsideBrainNotice />);
    await expectNoNotice('set-aside-project-notice');
  });
});

describe('EarlierBrainsNotice', () => {
  test('a dismissal holds for the shown brain on this device across reloads, while another brain still shows it', async () => {
    showLocalBrain(LOCAL_BRAIN);
    act(() => setEarlierBrainDatabases([EARLIER]));
    const first = renderNotices(<EarlierBrainsNotice />);
    await dismiss('earlier-projects-notice');
    first.unmount();

    act(() => resetLocalHostUpgradeNoticesForTests());
    act(() => setEarlierBrainDatabases([EARLIER]));
    const reloaded = renderNotices(<EarlierBrainsNotice />);
    await expectNoNotice('earlier-projects-notice');
    reloaded.unmount();

    showLocalBrain(OTHER_LOCAL_BRAIN);
    act(() => setEarlierBrainDatabases([EARLIER]));
    renderNotices(<EarlierBrainsNotice />);
    expect(await screen.findByTestId('earlier-projects-notice')).toBeTruthy();
  });

  test('dismissing one notice leaves the other', async () => {
    showLocalBrain(LOCAL_BRAIN);
    act(() => {
      setSetAsideBrainDatabase(SET_ASIDE);
      setEarlierBrainDatabases([EARLIER]);
    });
    renderNotices(
      <>
        <SetAsideBrainNotice />
        <EarlierBrainsNotice />
      </>,
    );
    await screen.findByTestId('earlier-projects-notice');
    await dismiss('set-aside-project-notice');
    await settleBannerToasts();
    expect(screen.getByTestId('earlier-projects-notice')).toBeTruthy();
  });
});

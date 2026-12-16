import { act, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  BannerToaster,
  closeBannerToasts,
  settleBannerToasts,
} from '@/components/header-banner-toast.test-helper';
import { EarlierBrainsNotice, SetAsideBrainNotice } from '@/components/LocalHostUpgradeNotices';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  resetLocalHostUpgradeNoticesForTests,
  setEarlierBrainDatabases,
  setSetAsideBrainDatabase,
} from '@/lib/local-host-upgrade-notices';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SET_ASIDE = '/home/me/.openknowledge/projects/older/project.sqlite';
const EARLIER = '/home/me/.openknowledge/projects/earlier/project.sqlite';
const DOCS_PAGE = 'https://openknowledge.com/docs/reference/local-host-upgrade';

function openFolder(brainPath: string, openExternal = vi.fn(async (_url: string) => {})) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      shell: { openExternal },
      config: {
        projectPath: brainPath,
        projectKind: 'local',
        capabilities: { localFs: true },
        cloudProject: null,
      },
    },
  });
}

function renderNotices(notices: ReactNode): void {
  renderWithI18n(
    <>
      <BannerToaster />
      {notices}
    </>,
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeBannerToasts();
  act(() => resetLocalHostUpgradeNoticesForTests());
  window.localStorage.clear();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

describe('SetAsideBrainNotice', () => {
  test('says an older version opened the folder and names where its changes were set aside', async () => {
    openFolder('/notes');
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    renderNotices(<SetAsideBrainNotice />);
    const notice = await screen.findByTestId('set-aside-project-notice');
    expect(notice.textContent).toContain(
      'An older version of OpenKnowledge had opened this folder',
    );
    expect(notice.textContent).toContain('set aside');
    expect(notice.textContent).toContain(SET_ASIDE);
    expect(
      screen
        .getByRole('link', { name: 'How OpenKnowledge upgrades local folders' })
        .getAttribute('href'),
    ).toBe(DOCS_PAGE);
  });

  test('the French upgrade link fits a narrow notice and opens the guide on desktop', async ({
    onTestFinished,
  }) => {
    const size = [innerWidth, innerHeight] as const;
    onTestFinished(async () => {
      await dynamicActivate('en');
      await page.viewport(...size);
    });
    await page.viewport(320, 800);
    await dynamicActivate('fr');
    const openExternal = vi.fn(async (_url: string) => {});
    openFolder('/notes', openExternal);
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    renderNotices(<SetAsideBrainNotice />);
    const card = page.getByTestId('set-aside-project-notice');
    const link = card.getByRole('link', {
      name: 'Comment OpenKnowledge met à niveau les dossiers locaux',
    });
    await expect.element(link).toBeVisible();
    await document.fonts.ready;
    const bounds = card.element().getBoundingClientRect();
    const anchor = link.element().getBoundingClientRect();
    expect(anchor.left).toBeGreaterThanOrEqual(bounds.left);
    expect(anchor.right).toBeLessThanOrEqual(bounds.right);
    expect(link.element()).toHaveAttribute('href', DOCS_PAGE);
    await link.click();
    expect(openExternal).toHaveBeenCalledWith(DOCS_PAGE);
    expect(card.element()).toBeVisible();
  });

  test('stays silent when the host reports nothing', async () => {
    openFolder('/notes');
    act(() => setSetAsideBrainDatabase(undefined));
    renderNotices(<SetAsideBrainNotice />);
    await settleBannerToasts();
    expect(screen.queryByTestId('set-aside-project-notice')).toBeNull();
  });
});

describe('EarlierBrainsNotice', () => {
  test('names where the earlier project for this folder is kept and asks not to delete it', async () => {
    openFolder('/notes');
    act(() => setEarlierBrainDatabases([EARLIER]));
    renderNotices(<EarlierBrainsNotice />);
    const notice = await screen.findByTestId('earlier-projects-notice');
    expect(notice.textContent).toContain('An earlier OpenKnowledge brain for this folder');
    expect(notice.textContent).toContain(EARLIER);
    expect(notice.textContent).toContain('not delete it');
    expect(
      screen
        .getByRole('link', { name: 'How OpenKnowledge upgrades local folders' })
        .getAttribute('href'),
    ).toBe(DOCS_PAGE);
  });

  test('lists every earlier database the host reports, separated in its text', async () => {
    openFolder('/notes');
    const second = '/home/me/.openknowledge/projects/second/project.sqlite';
    const third = '/home/me/.openknowledge/projects/third/project.sqlite';
    act(() => setEarlierBrainDatabases([EARLIER, second, third]));
    renderNotices(<EarlierBrainsNotice />);
    const notice = await screen.findByTestId('earlier-projects-notice');
    expect(notice.textContent).toContain(`kept at ${EARLIER}, ${second}, and ${third}.`);
    expect(Array.from(notice.querySelectorAll('code'), (element) => element.textContent)).toEqual([
      EARLIER,
      second,
      third,
    ]);
  });

  test('keeps every path left to right and out of translation, in either notice', async () => {
    openFolder('/notes');
    act(() => {
      setSetAsideBrainDatabase(SET_ASIDE);
      setEarlierBrainDatabases([EARLIER, '/home/me/.openknowledge/projects/b/project.sqlite']);
    });
    renderNotices(
      <>
        <SetAsideBrainNotice />
        <EarlierBrainsNotice />
      </>,
    );
    const paths = [
      ...(await screen.findByTestId('set-aside-project-notice')).querySelectorAll('code'),
      ...(await screen.findByTestId('earlier-projects-notice')).querySelectorAll('code'),
    ];
    expect(paths).toHaveLength(3);
    for (const path of paths) {
      expect(path.getAttribute('dir')).toBe('ltr');
      expect(path.getAttribute('translate')).toBe('no');
    }
  });

  test('stays silent when the host reports none', async () => {
    openFolder('/notes');
    act(() => setEarlierBrainDatabases(undefined));
    renderNotices(<EarlierBrainsNotice />);
    await settleBannerToasts();
    expect(screen.queryByTestId('earlier-projects-notice')).toBeNull();
  });
});

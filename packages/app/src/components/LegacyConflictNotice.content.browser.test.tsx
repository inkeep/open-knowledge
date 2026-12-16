import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BannerToaster,
  closeBannerToasts,
  settleBannerToasts,
} from '@/components/header-banner-toast.test-helper';
import { LegacyConflictNotice } from '@/components/LegacyConflictNotice';
import {
  resetLegacyConflictNoticeForTests,
  setLegacyConflictRecords,
} from '@/lib/legacy-conflict-notice';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

function openFolder(brainPath: string): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: {
        projectPath: brainPath,
        projectKind: 'local',
        capabilities: { localFs: true },
        cloudProject: null,
      },
    },
  });
}

function renderNotice(): void {
  renderWithI18n(
    <>
      <BannerToaster />
      <LegacyConflictNotice />
    </>,
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeBannerToasts();
  act(() => resetLegacyConflictNoticeForTests());
  window.localStorage.clear();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

describe('LegacyConflictNotice', () => {
  test('names where the saved conflicts are kept when the host reports them', async () => {
    openFolder('/notes');
    act(() => setLegacyConflictRecords(true));
    renderNotice();
    const notice = await screen.findByTestId('legacy-conflict-notice');
    expect(notice.textContent).toContain('an earlier version of OpenKnowledge left unresolved');
    expect(notice.textContent).toContain('.openknowledge/local/conflicts.json');
    expect(notice.textContent).toContain('.openknowledge/local/stale-external-writes.json');
  });

  test('links to the docs section that says where each saved conflict is', async () => {
    openFolder('/notes');
    act(() => setLegacyConflictRecords(true));
    renderNotice();
    expect(
      (await screen.findByRole('link', { name: 'How to recover them' })).getAttribute('href'),
    ).toBe(
      'https://openknowledge.com/docs/reference/local-host-upgrade#conflicts-saved-by-an-earlier-version',
    );
  });

  test('stays silent when the host reports none', async () => {
    openFolder('/notes');
    act(() => setLegacyConflictRecords(false));
    renderNotice();
    await settleBannerToasts();
    expect(screen.queryByTestId('legacy-conflict-notice')).toBeNull();
  });
});

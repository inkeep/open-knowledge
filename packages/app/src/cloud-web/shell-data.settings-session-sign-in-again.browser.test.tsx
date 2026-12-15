import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { ShellSignedOutAlert } from './ShellSignedOutNotice';
import { endShellAccountSession } from './shell-data';

const locationBefore = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  startPageSessionAfresh();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('after the account session ends, the page stays bound to its account', () => {
  test('the signed-out notice’s Sign in again opens sign-in and returns to this page', async () => {
    window.history.replaceState(null, '', '/~/account');
    onTestFinished(() => window.history.replaceState(null, '', locationBefore));
    const navigations = catchPageNavigations();
    render(
      <I18nProvider i18n={i18n}>
        <ShellSignedOutAlert />
      </I18nProvider>,
    );
    act(() => endShellAccountSession());

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    await waitFor(() =>
      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['push']),
    );
    const target = new URL(String(navigations[0]?.url));
    expect({
      mode: target.searchParams.get('mode'),
      next: target.searchParams.get('next'),
    }).toEqual({ mode: 'login', next: '/~/account' });
  });
});

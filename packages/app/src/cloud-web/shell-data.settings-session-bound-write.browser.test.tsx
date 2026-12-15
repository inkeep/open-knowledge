import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { brainScopeFromPath } from '@/lib/brain-scope';
import {
  brainAccountChangePending,
  getBrainSessionRevision,
  reportPageAccountChanged,
} from '@/lib/brain-session-ended';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { SettingsWriteError } from '@/lib/data/settings-write';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { toast } from '@/lib/toast';
import { useSetting } from '@/settings/root/use-setting';
import { ShellAccountSettings } from './ShellAccountSettings';
import { signedInSessionQueryOptions } from './shell-data';
import { openShell } from './shell-data.settings-session.test-helper';

beforeEach(() => {
  startPageSessionAfresh();
  expect(brainScopeFromPath(location.pathname)).toEqual({ brainPath: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

const KIM = {
  userId: 'user_settings_other_000000000000000',
  name: 'Kim',
  email: 'kim@example.com',
};

function openBoundAccountPage() {
  const shell = openShell(null);
  installClientFetchWrapper({
    onPageAccountChanged: reportPageAccountChanged,
    getBrainSessionRevision,
  });
  const notices = vi.spyOn(toast, 'show');
  onTestFinished(() => notices.mockRestore());
  const statuses: string[] = [];

  function DarkThemeRow() {
    const { entry, set, status } = useSetting('appearance.theme', {
      setting: 'Theme',
      location: 'your account',
      open: () => undefined,
    });
    const ready = entry !== undefined;
    useEffect(() => {
      if (ready) statuses.push(status);
    }, [ready, status]);
    if (!ready) return null;
    return <Button onClick={() => set('dark')}>Dark</Button>;
  }

  render(
    <QueryClientProvider client={queryClient}>
      <ShellAccountSettings>
        <DarkThemeRow />
      </ShellAccountSettings>
    </QueryClientProvider>,
  );

  return {
    ...shell,
    account: SETTINGS_API_ACCOUNT,
    statuses,
    notices,
    accountChangePending: brainAccountChangePending,
    recheckSignedInAccount: () =>
      queryClient.refetchQueries({ queryKey: signedInSessionQueryOptions().queryKey }),
    writeFailure: () => {
      const [failed] = queryClient.getMutationCache().findAll({ status: 'error' });
      const error = failed?.state.error;
      return error instanceof SettingsWriteError ? error.failure.kind : undefined;
    },
    settled: () => waitFor(() => expect(queryClient.isMutating()).toBe(0)),
  };
}

function namedAccount(request: { readonly init: RequestInit }): string | null {
  return new Headers(request.init.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId);
}

describe('after the account session ends, the page stays bound to its account', () => {
  test('a theme write that gets a 503 after its session ends is superseded silently', async () => {
    const page = openBoundAccountPage();
    await screen.findByRole('button', { name: 'Dark' });
    await page.fake.changeAccountSettings({ 'editor.wordWrap': false });
    const theirs = await page.fake.accountSettings();
    const firstSend = page.fake.hold('me.settings.update', { phase: 'answer' });
    page.fake.failNext('me.settings.update', { status: 503 });
    fireEvent.click(await screen.findByRole('button', { name: 'Dark' }));
    expect(namedAccount(await firstSend.reached)).toBe(page.account.userId);

    page.fake.account = null;
    await act(() => page.recheckSignedInAccount());
    expect(page.hasAccountSessionEnded()).toBe(true);
    page.fake.account = { ...page.account, ...KIM };
    const kimSettings = await page.fake.accountSettings();
    const endedAt = page.fake.requests.length;
    firstSend.release();
    await page.settled();

    const kimAfter = await page.fake.accountSettings();
    page.fake.account = page.account;
    expect(screen.queryByRole('button', { name: 'Dark' })).toBeNull();
    expect({
      failure: page.writeFailure(),
      namedAfterSessionEnd: page.fake.requests.slice(endedAt).map(namedAccount),
      samSettings: await page.fake.accountSettings(),
      kimSettings: kimAfter,
      accountChanged: page.accountChangePending(),
      failureStatuses: page.statuses.filter(
        (status) => status === 'not-saved' || status === 'unconfirmed',
      ),
      notices: page.notices.mock.calls.filter(([notice]) => notice.tone === 'error'),
    }).toEqual({
      failure: 'superseded',
      namedAfterSessionEnd: [],
      samSettings: theirs,
      kimSettings,
      accountChanged: false,
      failureStatuses: [],
      notices: [],
    });
  });
});

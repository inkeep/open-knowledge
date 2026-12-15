import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { openShell } from './shell-data.settings-session.test-helper';

beforeEach(() => {
  startPageSessionAfresh();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("settings requests and the shell's account session", () => {
  test('a settings write sent as the page closes, answered 401 outside a brain, ends the account session', async () => {
    const shell = openShell(null);
    const host = shell.shellSettingsWriteHost(SETTINGS_API_ACCOUNT.userId);
    shell.fake.failNext('me.settings.update', { status: 401 });

    const write = host.closingPage.accountApi.me.settings.update({
      set: { 'appearance.theme': 'dark' },
    });

    await expect(write).rejects.toSatisfy(
      (error) => classifyPublicApiError(error).code === 'UNAUTHORIZED',
    );
    expect(
      shell.fake.requests.map(({ operation, keepalive }) => ({ operation, keepalive })),
    ).toEqual([{ operation: 'me.settings.update', keepalive: true }]);
    expect(shell.hasAccountSessionEnded()).toBe(true);
  });
});

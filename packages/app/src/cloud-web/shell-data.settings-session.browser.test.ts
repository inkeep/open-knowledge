import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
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

function sent(fake: SettingsApiFake, operation: string): number {
  return fake.requests.filter((request) => request.operation === operation).length;
}

describe("settings requests and the shell's account session", () => {
  test('a settings read refused for another reason keeps the session and its error', async () => {
    const shell = openShell(null);
    shell.fake.failNext('me.settings.get', { status: 403 });
    shell.mountRoot();

    await waitFor(() => expect(shell.settingsReadFailure()).toBe('FORBIDDEN'));
    expect(shell.hasAccountSessionEnded()).toBe(false);
  });

  test("inside a brain a settings read answered 401 leaves the session to the brain's own path", async () => {
    const shell = openShell('/acme/docs');
    shell.fake.failNext('me.settings.get', { status: 401 });
    shell.mountRoot();

    await waitFor(() => expect(shell.settingsReadFailure()).toBe('UNAUTHORIZED'));
    expect(shell.hasAccountSessionEnded()).toBe(false);
  });

  test('the shell-root settings read answered 401 outside a brain ends the account session', async () => {
    const shell = openShell(null);
    shell.fake.failNext('me.settings.get', { status: 401 });
    shell.mountRoot();

    await waitFor(() => expect(shell.hasAccountSessionEnded()).toBe(true));
    expect(sent(shell.fake, 'me.get')).toBeGreaterThan(0);
    expect(sent(shell.fake, 'me.settings.get')).toBe(1);
  });
});

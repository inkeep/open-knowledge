import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import type { OkAboutInfo, OkUpdateManualCheckInfo } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AboutUpdatesSection } from './AboutUpdatesSection';

const CLOUD_ABOUT: OkAboutInfo = {
  productName: 'OpenKnowledge Cloud',
  version: '0.81.5-cloud.1343',
  releasesUrl: 'https://example.test/releases',
  releaseNotesUrl: 'https://example.test/releases/tag/v0.81.5-cloud.1343',
  updateChecks: 'available',
};

function installBridge(about: OkAboutInfo | null, appVersion = about?.version ?? '0.0.0') {
  const openExternal = vi.fn(async (_url: string) => {});
  const checkNow = vi.fn(async () => {});
  const query = vi.fn(async () => ({
    schemaIncompatibility: null,
    ...(about ? { about } : {}),
  }));
  let emitManualCheck: (info: OkUpdateManualCheckInfo) => void = () => {};
  Object.defineProperty(window, 'okDesktop', {
    value: {
      appVersion,
      shell: { openExternal },
      update: { checkNow },
      state: { query },
      onUpdateManualCheck: (cb: (info: OkUpdateManualCheckInfo) => void) => {
        emitManualCheck = cb;
        return () => {};
      },
    },
    configurable: true,
    writable: true,
  });
  return {
    openExternal,
    checkNow,
    query,
    emit: (info: OkUpdateManualCheckInfo) => emitManualCheck(info),
  };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

function show() {
  const bridge = window.okDesktop;
  if (!bridge) throw new Error('Expected the installed test bridge');
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <AboutUpdatesSection bridge={bridge} open={() => {}} />
    </QueryClientProvider>,
  );
}

describe('About page updater availability', () => {
  test('returning to the window picks up an updater that finished booting', async () => {
    const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    show();
    await screen.findByText('Automatic updates are not available right now');

    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
  });

  test('the window becoming visible again rereads the updater state', async () => {
    const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    show();
    await screen.findByText('Automatic updates are not available right now');

    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() =>
      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull(),
    );
  });

  test('a check started elsewhere refreshes a stale unavailable state', async () => {
    const { query, emit } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    show();
    await screen.findByText('Automatic updates are not available right now');

    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => emit({ phase: 'settled' }));

    await waitFor(() =>
      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull(),
    );
  });

  test('a page left open in a focused window picks up an updater that finishes booting', async () => {
    vi.useFakeTimers();
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('Automatic updates are not available right now')).not.toBeNull();

      query.mockResolvedValue({
        schemaIncompatibility: null,
        about: CLOUD_ABOUT,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a build whose updater never starts stops rereading after a bounded wait', async () => {
    vi.useFakeTimers();
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      const readsAfterWait = query.mock.calls.length;
      expect(readsAfterWait).toBeGreaterThan(1);
      expect(readsAfterWait).toBeLessThanOrEqual(25);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000);
      });
      expect(query.mock.calls.length).toBe(readsAfterWait);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a failed reread does not stop the wait for the updater', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('Automatic updates are not available right now')).not.toBeNull();

      query.mockRejectedValueOnce(new Error('state query gone'));
      query.mockResolvedValue({
        schemaIncompatibility: null,
        about: CLOUD_ABOUT,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(warn).toHaveBeenCalledWith(
        '[about-updates] bridge.state.query() failed',
        expect.any(Error),
      );
      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test('a failed first read still reaches an updater that finishes booting', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge(CLOUD_ABOUT);
      query.mockRejectedValueOnce(new Error('state query gone'));
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test('a state query that keeps failing stops rereading after a bounded wait', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge(CLOUD_ABOUT);
      query.mockRejectedValue(new Error('state query gone'));
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      const readsAfterWait = query.mock.calls.length;
      expect(readsAfterWait).toBeGreaterThan(1);
      expect(readsAfterWait).toBeLessThanOrEqual(25);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000);
      });
      expect(query.mock.calls.length).toBe(readsAfterWait);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test('an available updater is not polled', async () => {
    vi.useFakeTimers();
    try {
      const { query } = installBridge(CLOUD_ABOUT);
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

test('self-managed About shows rebuild guidance on the first commit', () => {
  const { query } = installBridge(null, '1.0.0');
  Object.defineProperty(window.okDesktop, 'config', {
    value: { updateEligibility: 'self-managed' },
  });
  show();
  expect(screen.getByText('Rebuild from newer source and reopen the app')).toBeVisible();
  expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
  expect(query).not.toHaveBeenCalled();
});

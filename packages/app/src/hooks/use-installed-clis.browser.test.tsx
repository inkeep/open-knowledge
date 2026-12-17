import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { useInstalledCliProbe, useInstalledClis } from './use-installed-clis';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useInstalledClis', () => {
  test('capability guard: no terminal surface → empty map, never throws', () => {
    vi.stubGlobal('okDesktop', {});
    const { result } = renderHook(() => useInstalledCliProbe());

    expect(result.current.pending).toBe(false);
    expect(result.current.installedClis).toEqual({});
  });

  test('capability guard: no desktop bridge at all (web host) → empty map', () => {
    vi.stubGlobal('okDesktop', undefined);
    const { result } = renderHook(() => useInstalledCliProbe());

    expect(result.current.pending).toBe(false);
    expect(result.current.installedClis).toEqual({});
  });

  test('success: the resolved installed map surfaces', async () => {
    const installed = { claude: true, codex: false, opencode: false, cursor: true };
    const probe = Promise.withResolvers<typeof installed>();
    vi.stubGlobal('okDesktop', { terminal: { cliInstalledMap: () => probe.promise } });
    const { result } = renderHook(() => useInstalledClis());

    await act(async () => probe.resolve(installed));

    expect(result.current).toEqual(installed);
  });

  test('degradation: a rejected probe leaves the map empty and warns', async ({
    onTestFinished,
  }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const probe = Promise.withResolvers<never>();
    vi.stubGlobal('okDesktop', { terminal: { cliInstalledMap: () => probe.promise } });
    const { result } = renderHook(() => useInstalledCliProbe());
    expect(result.current.pending).toBe(true);

    const failure = new Error('probe failed');
    await act(async () => probe.reject(failure));

    expect(result.current.pending).toBe(false);
    expect(result.current.installedClis).toEqual({});
    expect(warn.mock.calls).toEqual([['[terminal] cliInstalledMap probe failed:', failure]]);
  });
});

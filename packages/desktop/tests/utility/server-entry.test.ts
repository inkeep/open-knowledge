import { describe, expect, test, vi } from 'vitest';
import type { KeyringSmokeResult } from '../../src/utility/keyring-smoke.ts';
import { runKeyringSmokeEntry } from '../../src/utility/server-entry.ts';

const smokeResult: KeyringSmokeResult = {
  ok: true,
  backend: 'keyring',
  durationMs: 12,
  timestamp: '2026-04-21T00:00:00.000Z',
};

describe('the keyring smoke entry', () => {
  test('writes the smoke result as one JSON line to the out path, then exits 0', async () => {
    const runSmoke = vi.fn(() => Promise.resolve(smokeResult));
    const writeSmokeResult = vi.fn((_path: string, _contents: string) => Promise.resolve());
    const exit = vi.fn((_code: number) => {});

    await runKeyringSmokeEntry({
      exit,
      runSmoke,
      env: { OK_DEBUG_KEYRING_SMOKE_OUT: '/tmp/smoke-out.json' },
      writeSmokeResult,
    });

    expect(runSmoke).toHaveBeenCalledOnce();
    expect(writeSmokeResult).toHaveBeenCalledOnce();
    const [writtenPath, writtenContents] = writeSmokeResult.mock.calls[0] ?? [];
    expect(writtenPath).toBe('/tmp/smoke-out.json');
    expect(JSON.parse(writtenContents ?? '')).toEqual(smokeResult);
    expect(writtenContents?.endsWith('\n')).toBe(true);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(writeSmokeResult.mock.invocationCallOrder[0]).toBeLessThan(
      exit.mock.invocationCallOrder[0] ?? 0,
    );
  });

  test('a failed write is logged and the entry still exits 0', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exit = vi.fn((_code: number) => {});

    await runKeyringSmokeEntry({
      exit,
      runSmoke: () => Promise.resolve(smokeResult),
      env: { OK_DEBUG_KEYRING_SMOKE_OUT: '/tmp/unwritable/smoke.json' },
      writeSmokeResult: () => Promise.reject(new Error('EACCES')),
    });

    expect(warn).toHaveBeenCalledWith(
      '[utility] auto-smoke write failed',
      expect.objectContaining({ outPath: '/tmp/unwritable/smoke.json' }),
    );
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    warn.mockRestore();
  });
});

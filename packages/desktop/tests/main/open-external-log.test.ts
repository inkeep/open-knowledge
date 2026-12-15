import { beforeEach, describe, expect, test, vi } from 'vitest';

const logged: unknown[] = [];
vi.mock('../../src/main/ipc-log.ts', () => ({
  logIpcError: (payload: unknown) => {
    logged.push(payload);
  },
}));

const { logOpenExternalFailure } = await import('../../src/main/open-external-log.ts');
const { handleShellOpenExternal } = await import('../../src/main/shell-allowlist.ts');

beforeEach(() => {
  logged.length = 0;
});

describe('logOpenExternalFailure', () => {
  test('logs a refused address by its origin, with no path or query', async () => {
    const open = handleShellOpenExternal({ openExternal: async () => {} });
    const url = 'ms-msdt:/id PCWDiagnostic /private-report?token=hidden';
    const refusal = await open(url).catch((err: unknown) => err);

    logOpenExternalFailure(url, refusal);

    expect(logged).toEqual([
      {
        event: 'ipc.error',
        channel: 'ok:shell:open-external',
        handler: 'openClickedAddress',
        reason: 'blocked: scheme-not-allowed',
        details: { target: 'ms-msdt:' },
      },
    ]);
  });

  test('logs a failure of the system by the origin of a web address', () => {
    logOpenExternalFailure(
      'https://example.com/notes/private-plan?token=hidden',
      new Error('Failed to open https://example.com/notes/private-plan?token=hidden'),
    );

    expect(logged).toEqual([
      {
        event: 'ipc.error',
        channel: 'ok:shell:open-external',
        handler: 'openClickedAddress',
        reason: 'not-opened',
        details: { target: 'https://example.com' },
      },
    ]);
  });
});

import { describe, expect, test } from 'vitest';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import type {
  HistoryReadRefusal,
  MirroredHeadResult,
  StoredStateReplay,
} from '../../storage/providers.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

function storeRefusingReplays(outcome: StoredStateReplay) {
  const store = memoryStore({ 'plan.md': '# Plan\n' });
  return {
    ...store,
    corpus: {
      ...store.corpus,
      readMirroredHead: async (): Promise<MirroredHeadResult> => ({
        ok: false,
        reason: 'not-mirrored',
      }),
    },
    ledger: { ...store.ledger, readStoredTextAt: async () => outcome },
  } as typeof store;
}

describe('exec reading a page whose version the store will not replay for checks', () => {
  test.each([
    {
      refusal: { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
      notice:
        "Link and merged-content checks did not run for /brain/plan.md because the brain's history is temporarily unavailable. Read them again later to check them.",
    },
    ...(['gap', 'digest'] as const).map((cause) => ({
      refusal: { ok: false, reason: 'version-unreadable', cause },
      notice:
        'Link and merged-content checks did not run for /brain/plan.md because the version this command checked can no longer be read. Read them again to check them.',
    })),
    {
      refusal: { ok: false, reason: 'version-unreadable', cause: 'quarantined' },
      notice:
        "Link and merged-content checks did not run for /brain/plan.md because loading them crashed the brain's server twice, so the brain refuses them from now on; reading them again does not help.",
    },
  ] satisfies readonly { refusal: HistoryReadRefusal; notice: string }[])(
    'tells the agent the checks did not run when the replay is $refusal.reason ($refusal.cause)',
    async ({ refusal, notice }) => {
      const result = await registeredExec(storeRefusingReplays(refusal)).handler({
        command: 'cat plan.md',
        advise: true,
      });

      expect(result.structuredContent).toMatchObject({
        exitCode: 0,
        stdout: '# Plan\n',
        advisories: [],
        warnings: [{ code: 'exec_advisories_omitted', detail: notice }],
      });
    },
  );

  test('says nothing when the page is not found at replay', async () => {
    const result = await registeredExec(
      storeRefusingReplays({ ok: false, reason: 'not-found' }),
    ).handler({ command: 'cat plan.md', advise: true });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      stdout: '# Plan\n',
      advisories: [],
    });
    expect(result.structuredContent).not.toHaveProperty('warnings');
  });
});

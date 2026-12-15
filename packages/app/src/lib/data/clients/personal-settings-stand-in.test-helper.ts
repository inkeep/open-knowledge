import type { CloudUnreachable } from '@inkeep/openknowledge-core/local-api';
import {
  ACCOUNT_SETTINGS,
  createSettingsService,
  type StoredValues,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { memorySettingsStore } from '../../../../../server/src/public-api/settings-store-contract.test-helper';

export function personalSettingsStandIn(initial: StoredValues = {}) {
  const store = memorySettingsStore(initial);
  let unreadable: UnreadableSettings | undefined;
  let cloudUnreachable: CloudUnreachable | undefined;
  let signedOut: (() => void) | undefined;
  const service = createSettingsService({
    settings: ACCOUNT_SETTINGS,
    store: {
      load: (names) =>
        unreadable === undefined
          ? store.load(names)
          : Promise.resolve({ kind: 'unreadable', unreadable }),
      apply: (names, decide) =>
        unreadable === undefined
          ? store.apply(names, decide)
          : Promise.resolve({ kind: 'unreadable', unreadable }),
    },
  });
  async function read() {
    const answer = await service.read({ canChange: cloudUnreachable === undefined });
    return { ...answer, ...(cloudUnreachable === undefined ? {} : { cloudUnreachable }) };
  }
  return {
    read,
    change: async (request: Request) => {
      if (signedOut !== undefined) {
        const ending = signedOut;
        signedOut = undefined;
        ending();
        const error = publicApiErrorEnvelope('UNAUTHORIZED', 'Sign-in ended');
        return new Response(error.body, {
          status: error.status,
          headers: { ...error.headers, 'openknowledge-local-state': 'signed_out' },
        });
      }
      const outcome = await service.change(await request.json());
      if (outcome.kind === 'stored' || outcome.kind === 'unchanged') return read();
      const error = publicApiErrorEnvelope(
        outcome.kind === 'unreadable' ? 'CONFLICT' : 'BAD_REQUEST',
        'Settings change refused',
        { defined: true },
        outcome.kind === 'unreadable' ? { reason: 'settings_unreadable' } : undefined,
      );
      return new Response(error.body, { status: error.status, headers: error.headers });
    },
    set: async (set: StoredValues) => {
      await store.apply(Object.keys(set), () => ({ set, reset: [] }));
    },
    setUnreadable: (next: UnreadableSettings | undefined) => {
      unreadable = next;
    },
    setCloudUnreachable: (next: CloudUnreachable | undefined) => {
      cloudUnreachable = next;
    },
    signOutOnNextChange: (ending: () => void) => {
      signedOut = ending;
    },
  };
}

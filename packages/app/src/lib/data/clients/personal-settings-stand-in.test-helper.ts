import type { CloudUnreachable } from '@inkeep/openknowledge-core/local-api';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  createSettingsService,
  type SettingsReadings,
  type StoredValues,
  settingsUnreadableData,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';
import type { LocalSettingsThemeResource } from '@inkeep/openknowledge-core/user-settings-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { memorySettingsStore } from '../../../../../server/src/public-api/settings-store-contract.test-helper';

export function personalSettingsStandIn(
  initial: StoredValues = {},
  themesInUse: (
    settings: SettingsReadings<AccountSettingsList>,
  ) => LocalSettingsThemeResource[] = () => [],
) {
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
      apply: (names, decide, snapshot) =>
        unreadable === undefined
          ? store.apply(names, decide, snapshot)
          : Promise.resolve({ kind: 'unreadable', unreadable }),
    },
  });
  async function read() {
    const answer = await service.read(
      cloudUnreachable === undefined
        ? undefined
        : () => ({
            change: { allowed: false, reasons: ['cloud_unreachable'] },
          }),
    );
    return {
      ...answer,
      savedThemesInUse: themesInUse(answer.settings),
      ...(cloudUnreachable === undefined ? {} : { cloudUnreachable }),
    };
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
      if (outcome.kind === 'stored' || outcome.kind === 'unchanged')
        return { ...outcome.answer, savedThemesInUse: themesInUse(outcome.answer.settings) };
      if (outcome.kind === 'invalid')
        return Response.json(
          {
            code: 'BAD_REQUEST',
            message: 'Input validation failed',
            data: { issues: outcome.issues },
          },
          { status: 400 },
        );
      const error = publicApiErrorEnvelope(
        'SETTINGS_UNREADABLE',
        outcome.unreadable.message,
        undefined,
        settingsUnreadableData(outcome.unreadable),
      );
      return new Response(error.body, { status: error.status, headers: error.headers });
    },
    set: async (set: StoredValues) => {
      await store.apply(Object.keys(set), () => ({ set, reset: [] }), Object.keys(set));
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

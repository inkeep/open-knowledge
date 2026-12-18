import {
  accountSettingsRows,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  createSettingsService,
  type DatabaseSettingsAnswer,
  type DatabaseSettingsStore,
  type StoredValues,
  savedThemeIdsInUse,
} from '@inkeep/openknowledge-core/settings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper.ts';
import type { CloudCall, CloudReply } from './cloud-stand-in.test-helper.ts';
import type { SavedThemesInTheCloud } from './cloud-themes.test-helper.ts';

function routeOf(operationId: 'me_settings_get' | 'me_settings_update') {
  const found = listPublicApiProcedures(publicApiContract).find(
    ({ route }) => route.operationId === operationId,
  );
  if (found === undefined) throw new Error(`the public contract has no ${operationId}`);
  return found.route;
}

const ACCOUNT_SETTINGS_READ = routeOf('me_settings_get');

const ACCOUNT_SETTINGS_CHANGE = routeOf('me_settings_update');

export interface AccountSettingsInTheCloud {
  readonly store: DatabaseSettingsStore;
  isRead(call: Pick<CloudCall, 'method' | 'target'>): boolean;
  isChange(call: Pick<CloudCall, 'method' | 'target'>): boolean;
  answer(call: CloudCall, reply: CloudReply): Promise<void>;
}

export function accountSettingsInTheCloud(
  stored: StoredValues = {},
  themes?: SavedThemesInTheCloud,
): AccountSettingsInTheCloud {
  const store = memorySettingsStore(stored);
  const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });
  const isRead = (call: Pick<CloudCall, 'method' | 'target'>) =>
    call.method === ACCOUNT_SETTINGS_READ.method && call.target === ACCOUNT_SETTINGS_READ.path;
  const isChange = (call: Pick<CloudCall, 'method' | 'target'>) =>
    call.method === ACCOUNT_SETTINGS_CHANGE.method && call.target === ACCOUNT_SETTINGS_CHANGE.path;
  const answered = (answer: DatabaseSettingsAnswer<AccountSettingsList>): string =>
    JSON.stringify({
      settings: accountSettingsRows(answer),
      savedThemesInUse:
        themes === undefined ? [] : themes.records(savedThemeIdsInUse(answer.settings)),
    });
  return {
    store,
    isRead,
    isChange,
    answer: async (call, reply) => {
      if (themes?.isThemeCall(call)) {
        await themes.answer(call, reply);
        return;
      }
      if (isRead(call)) {
        reply.send(200, answered(await service.read({ canChange: true })));
        return;
      }
      if (!isChange(call)) {
        const missing = publicApiErrorEnvelope('NOT_FOUND', 'Route not found');
        reply.send(missing.status, missing.body, missing.headers);
        return;
      }
      const outcome = await service.change(JSON.parse(call.body.toString('utf8')));
      switch (outcome.kind) {
        case 'stored':
        case 'unchanged':
          reply.send(200, answered(outcome.answer));
          return;
        case 'invalid': {
          const refused = publicApiErrorEnvelope('BAD_REQUEST', 'Input validation failed');
          reply.send(
            refused.status,
            JSON.stringify({
              code: 'BAD_REQUEST',
              message: 'Input validation failed',
              data: { issues: outcome.issues },
            }),
            refused.headers,
          );
          return;
        }
      }
    },
  };
}

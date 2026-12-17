import {
  classifyPublicApiError,
  type PublicApiOutputs,
  UNKNOWN_KIND,
  type UnknownVariant,
} from '@inkeep/openknowledge-core/public-api';
import { mutationOptions } from '@tanstack/react-query';
import { answeredUnknownServerFault } from '@/lib/public-api-failure';
import { classifyActionFailure } from './action-failure';
import { isPublicApiResourceMissing } from './public-api-resource';
import { settingsKeys } from './settings-keys';
import type { SettingsWriteClients } from './settings-write';

export type AccountSession = Exclude<
  PublicApiOutputs['me']['sessions']['list']['items'][number],
  UnknownVariant
>;

export function endAccountSessionsOptions(
  clients: Pick<SettingsWriteClients, 'accountApi'>,
  accountId: string,
) {
  const key = settingsKeys(accountId).sessions();
  return mutationOptions({
    mutationKey: ['end-sessions', accountId],
    networkMode: 'offlineFirst',
    retry: false,
    meta: { staleReads: [key], failureReads: () => [key] },
    mutationFn: async (sessions: readonly AccountSession[], { client }) => {
      const results = await Promise.allSettled(
        sessions.map(async (session) => {
          try {
            await clients.accountApi.me.sessions.end({ sessionId: session.id });
          } catch (error) {
            const failure = classifyActionFailure(error, 'write');
            const alreadyEnded = isPublicApiResourceMissing(error);
            if (!alreadyEnded) {
              if (
                failure.kind !== 'unanswered' ||
                answeredUnknownServerFault(classifyPublicApiError(error))
              )
                throw error;
              try {
                await clients.accountApi.me.sessions.end({ sessionId: session.id });
              } catch (retryError) {
                if (!isPublicApiResourceMissing(retryError)) throw retryError;
              }
            }
          }
        }),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
      const endedIds = new Set(sessions.map((session) => session.id));
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<PublicApiOutputs['me']['sessions']['list']>(key, (listed) =>
        listed === undefined
          ? listed
          : {
              ...listed,
              items: listed.items.filter(
                (item) => item.kind === UNKNOWN_KIND || !endedIds.has(item.id),
              ),
            },
      );
      return sessions;
    },
  });
}

import type {
  PublicApiClient,
  PublicApiInputs,
  PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { connectPublicApi } from '@/lib/public-api-client';

export type NotificationsApi = PublicApiClient['me']['notifications'];

export type MarkReadInput = PublicApiInputs['me']['notifications']['markRead'];

export type NotificationListAnswer = PublicApiOutputs['me']['notifications']['list'];

export type NotificationItem = NotificationListAnswer['items'][number];

class NotificationsUnavailable extends Error {
  constructor() {
    super('No public API connection is available for notifications.');
    this.name = 'NotificationsUnavailable';
  }
}

export async function connectNotifications(): Promise<NotificationsApi> {
  const client = await connectPublicApi({ validation: 'except-outputs', cache: 'no-store' });
  if (client === undefined) throw new NotificationsUnavailable();
  return client.me.notifications;
}

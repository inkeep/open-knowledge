import { t } from '@lingui/core/macro';
import { toast, toastId } from '@/lib/toast';
import type { InboxEntry } from './inbox-entries';
import type { NotificationItem } from './notifications-client';

const MARK_READ_FAILED_TOAST_ID = toastId('notifications-mark-read-failed');

export type NotificationList =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'loaded';
      readonly notifications: readonly NotificationItem[];
      readonly entries: readonly InboxEntry[];
      readonly unconfirmedReadIds: ReadonlySet<string>;
      readonly pages: number;
      readonly hasMore: boolean;
      readonly more: 'idle' | 'loading' | 'failed';
      readonly refreshFailed: boolean;
    };

export function reportMarkReadFailure(): void {
  toast.show({
    title: t`Couldn't mark your notifications read. Try again.`,
    tone: 'error',
    id: MARK_READ_FAILED_TOAST_ID,
  });
}

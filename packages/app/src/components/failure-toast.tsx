import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';
import { messageContent, messageText, type ProseMessage } from '@/lib/named-message';
import { showQuietFailure, type ToastId, toast, toastId } from '@/lib/toast';

type FailureToastTracking = { readonly id?: ToastId; readonly onClosing?: () => void };

export function showFailureToast(
  message: ReactNode,
  description?: string,
  tracking: FailureToastTracking = {},
): ToastId {
  const { id, onClosing } = tracking;
  return showQuietFailure({
    id,
    title: message,
    description,
    onExpire: onClosing,
    onDismiss: onClosing,
  });
}

export function useFailureToast(
  failure: ProseMessage | null,
  announcement: 'inline' | 'toast' | RefObject<HTMLElement | null> = 'inline',
) {
  const shownMessage = useRef<string | null>(null);
  const openId = useRef<ToastId | undefined>(undefined);
  useEffect(() => {
    const text = failure === null ? null : messageText(failure);
    if (text === shownMessage.current) return;
    shownMessage.current = text;
    if (failure === null) {
      openId.current = undefined;
      return;
    }
    const id = openId.current ?? toastId(randomUUID());
    const onClosing = () => {
      if (openId.current === id) openId.current = undefined;
    };
    const title = messageContent(failure);
    const inline =
      typeof announcement === 'string'
        ? announcement === 'inline'
        : announcement.current?.checkVisibility({ visibilityProperty: true }) &&
          !announcement.current.closest('[inert], [aria-hidden="true"]');
    if (inline) showFailureToast(title, undefined, { id, onClosing });
    else toast.show({ id, title, tone: 'error', onDismiss: onClosing, onExpire: onClosing });
    openId.current = id;
  }, [announcement, failure]);
  return () => {
    if (openId.current === undefined) return;
    toast.clear(openId.current);
    openId.current = undefined;
  };
}

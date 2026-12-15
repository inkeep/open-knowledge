import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { toast, toastId } from '@/lib/toast';
import { useQueryOnline } from './shell-data';

export function ShellLoadErrorToast({
  message,
  description,
  onRetry,
}: {
  readonly message: string;
  readonly description?: string;
  readonly onRetry: () => Promise<{ readonly isError: boolean }>;
}) {
  const { t } = useLingui();
  const id = toastId(useId());
  const online = useQueryOnline();
  const retrying = useRef(false);
  const [pending, setPending] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const retryingLabel = t`Retrying…`;
  const failedLabel = t`The retry failed. Try again.`;
  const retryLabel = t`Try again`;
  const offlineMessage = t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE);
  const retry = useEffectEvent(async () => {
    if (retrying.current) return;
    retrying.current = true;
    setPending(true);
    const result = await onRetry();
    retrying.current = false;
    setRetryFailed(result.isError);
    setPending(false);
  });

  useEffect(() => {
    toast.show({
      id,
      title: online ? message : offlineMessage,
      description:
        online && (description !== undefined || retryFailed) ? (
          <>
            {description !== undefined && <p>{description}</p>}
            {retryFailed && <p>{failedLabel}</p>}
          </>
        ) : undefined,
      tone: online ? 'error' : 'info',
      lifetime: { kind: 'until-cleared' },
      actions: online
        ? {
            main: {
              kind: 'retry',
              label: pending ? retryingLabel : retryLabel,
              busy: pending,
              completion: 'keep',
              onSelect: () => void retry(),
            },
          }
        : undefined,
    });
  }, [
    id,
    message,
    description,
    online,
    retryLabel,
    retryingLabel,
    failedLabel,
    offlineMessage,
    retryFailed,
    pending,
  ]);

  useEffect(() => () => toast.clear(id), [id]);

  return null;
}

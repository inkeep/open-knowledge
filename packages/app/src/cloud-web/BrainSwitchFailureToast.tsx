import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { dismissBrainSwitchFailure, retryBrainSwitch, useBrainSwitchFailure } from './brain-switch';

export function BrainSwitchFailureToast({ onFocusLost }: { onFocusLost: () => void }) {
  const { t } = useLingui();
  const router = useRouter();
  const failure = useBrainSwitchFailure();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const shown =
    failure !== null &&
    (failure.shownOn === null || pathname.replace(/\/$/, '') === failure.shownOn);
  useEffect(() => {
    if (!shown || failure === null) return;
    const { target, reason } = failure;
    const returnFocus = () => {
      const origin = target.returnFocusTo;
      if (origin?.isConnected === true) origin.focus();
      else onFocusLost();
    };
    const refreshBrains = () => {
      const origin = target.returnFocusTo;
      returnFocus();
      dismissBrainSwitchFailure();
      void Promise.resolve(target.refreshBrains()).then(() => {
        window.setTimeout(() => {
          const focusLost =
            document.activeElement === null || document.activeElement === document.body;
          if (origin?.isConnected === false && focusLost) onFocusLost();
        }, 0);
      });
    };
    const toastId = toast.show({
      title: renderLocalizedMessage(msg({ message: "Couldn't open {0}" }), {
        0: renderEntityName(target.name),
      }),
      tone: 'error',
      description:
        reason === 'refused'
          ? t`You may no longer have access to it, or it was moved or deleted.`
          : t`Check your connection and try again.`,
      actions:
        reason === 'refused' && target.checksBeforeLeaving === true
          ? undefined
          : {
              main:
                reason === 'refused'
                  ? { kind: 'act', label: t`Refresh list`, onSelect: refreshBrains }
                  : {
                      kind: 'retry',
                      onSelect: () => {
                        dismissBrainSwitchFailure();
                        void retryBrainSwitch(router, failure);
                      },
                    },
            },
      onDismiss: () => {
        returnFocus();
        dismissBrainSwitchFailure();
      },
      onExpire: dismissBrainSwitchFailure,
    });
    return () => toast.clear(toastId);
  }, [shown, failure, router, onFocusLost, t]);
  return null;
}

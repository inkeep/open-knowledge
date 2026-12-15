import { useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { useRef } from 'react';
import type { SettingsCommitHandlers } from '@/lib/data/use-settings-write';
import {
  type SettingsFieldStatus,
  type SettingsRowWrite,
  useSavedCheck,
} from './settings-row-write';

export type DesktopOperationAnswer<TReason> =
  | { readonly kind: 'succeeded' }
  | { readonly kind: 'refused'; readonly reason: TReason }
  | { readonly kind: 'cancelled' };

type DesktopOperationCommitOptions = {
  readonly [Option in Exclude<keyof SettingsCommitHandlers<void>, 'onSaved'>]?: never;
};

export type DesktopOperationWrite<TIntent> = SettingsRowWrite<
  TIntent,
  void,
  DesktopOperationCommitOptions
>;

function operationStatus<TReason>(
  answer: DesktopOperationAnswer<TReason>,
  fallback: string,
  refusalMessage?: (reason: TReason) => string | undefined,
): SettingsFieldStatus {
  switch (answer.kind) {
    case 'succeeded':
    case 'cancelled':
      return 'idle';
    case 'refused':
      return { message: refusalMessage?.(answer.reason) ?? fallback };
  }
}

export function useDesktopOperationWrite<TIntent, TReason>(
  run: (intent: TIntent) => Promise<DesktopOperationAnswer<TReason>>,
  refusalMessage?: (reason: TReason) => string | undefined,
): DesktopOperationWrite<TIntent> {
  const { t } = useLingui();
  const fallback = t`Something went wrong. Please try again.`;
  const inFlight = useRef(false);
  const mutation = useMutation({
    mutationFn: run,
    networkMode: 'always',
    retry: false,
    onError: (error) => {
      console.warn('[desktop-operation-write]', error);
    },
  });
  let status: SettingsFieldStatus = 'idle';
  if (mutation.isError) status = { message: fallback };
  else if (mutation.isSuccess) status = operationStatus(mutation.data, fallback, refusalMessage);
  return useSavedCheck<TIntent, void, DesktopOperationCommitOptions>({
    status,
    saving: mutation.isPending,
    commit(intent, handlers) {
      if (inFlight.current) return false;
      inFlight.current = true;
      const release = () => {
        inFlight.current = false;
      };
      void mutation
        .mutateAsync(intent, {
          onSuccess: (answer) => {
            if (answer.kind === 'succeeded') handlers?.onSaved?.();
          },
        })
        .then(release, release);
      return true;
    },
  });
}

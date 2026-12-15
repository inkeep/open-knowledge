import { useEffect, useState } from 'react';
import type { SettingsScope } from '@/lib/data/settings-keys';
import type {
  SettingsWrite,
  SettingsWriteFailure,
  SettingsWriteHost,
} from '@/lib/data/settings-write';
import type { SettingsWritePlace } from '@/lib/data/settings-write-notice';
import {
  type SettingsCommitHandlers,
  type SettingsWriteState,
  type SettingsWriteStatus,
  useSettingsWrite,
} from '@/lib/data/use-settings-write';
import type { SettingsBinding } from './settings-binding';
import { useSettingsSection } from './settings-section';

const SETTINGS_SAVED_CHECK_MS = 1200;

export type SettingsFieldStatus = SettingsWriteStatus | 'saved' | { readonly message: string };

export interface SettingsFailureWords {
  readonly refused: string;
  readonly hidden: string;
  readonly unconfirmed: string;
  readonly failed: string;
}

export function failureMessage(
  words: SettingsFailureWords,
  status: SettingsWriteStatus,
  failure: SettingsWriteFailure | undefined,
): string | null {
  if (status === 'idle') return null;
  if (failure?.kind === 'folder-sync-paused') return failure.message;
  if (failure?.kind === 'refused') return words.refused;
  if (failure?.kind === 'hidden') return words.hidden;
  return status === 'unconfirmed' ? words.unconfirmed : words.failed;
}

type RowCommitHandlers<TRead, TOptions> = Pick<SettingsCommitHandlers<TRead>, 'onSaved'> &
  Partial<Omit<TOptions, 'onSaved'>>;

export interface SettingsRowWrite<
  TIntent,
  TRead,
  TOptions extends object = SettingsCommitHandlers<TRead>,
> {
  readonly commit: (intent: TIntent, handlers?: RowCommitHandlers<TRead, TOptions>) => boolean;
  readonly status: SettingsFieldStatus;
  readonly saving: boolean;
}

type RowSettingIntent<Value> = { kind: 'set'; value: Value } | { kind: 'reset' };

export function settingRowWrite<Value>(
  handle: Omit<SettingsWriteState<RowSettingIntent<Value>, void>, 'commit'> & {
    readonly set: (value: Value, handlers?: SettingsCommitHandlers<void>) => boolean;
    reset(handlers?: SettingsCommitHandlers<void>): boolean;
  },
): SettingsWriteState<RowSettingIntent<Value>, void> {
  return {
    status: handle.status,
    saving: handle.saving,
    failure: handle.failure,
    showFailureInPlace: handle.showFailureInPlace,
    commit: (intent, handlers) =>
      intent.kind === 'set' ? handle.set(intent.value, handlers) : handle.reset(handlers),
  };
}

export function useSettingsRowWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  binding: SettingsBinding<TScope, TIntent, TAnswer, TRead>,
  label: string,
): SettingsRowWrite<TIntent, TRead> {
  const section = useSettingsSection();
  return useSettingsSavedWrite(binding.host, binding.write, binding.scope, {
    setting: label,
    location: section.location,
    open: section.open,
  });
}

export function useSettingsSavedWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  host: SettingsWriteHost,
  settingsWrite: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  place: SettingsWritePlace,
): SettingsRowWrite<TIntent, TRead> {
  return useSavedCheck(useSettingsWrite(host, settingsWrite, scope, place));
}

export function useSavedCheck<
  TIntent,
  TRead,
  TOptions extends object = SettingsCommitHandlers<TRead>,
>(write: SettingsRowWrite<TIntent, TRead, TOptions>): SettingsRowWrite<TIntent, TRead, TOptions> {
  const [savedWindow, setSavedWindow] = useState<object | null>(null);

  useEffect(() => {
    if (savedWindow === null) return;
    const close = setTimeout(() => setSavedWindow(null), SETTINGS_SAVED_CHECK_MS);
    return () => clearTimeout(close);
  }, [savedWindow]);

  const commit = (intent: TIntent, handlers: RowCommitHandlers<TRead, TOptions> = {}): boolean => {
    const sent = write.commit(intent, {
      ...handlers,
      onSaved: (read) => {
        handlers.onSaved?.(read);
        setSavedWindow({});
      },
    });
    if (sent) setSavedWindow(null);
    return sent;
  };

  return {
    commit,
    status: write.status === 'idle' && savedWindow !== null ? 'saved' : write.status,
    saving: write.saving,
  };
}

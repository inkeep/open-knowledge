import { type FieldPathByValue, type FieldValues, set, type UseFormReturn } from 'react-hook-form';
import type { SettingsScope } from '@/lib/data/settings-keys';
import type { SettingsWrite, SettingsWriteHost } from '@/lib/data/settings-write';

export interface SettingsBinding<TScope extends SettingsScope, TIntent, TAnswer, TRead> {
  readonly host: SettingsWriteHost;
  readonly write: SettingsWrite<TScope, TIntent, TAnswer, TRead>;
  readonly scope: TScope;
}

export function acknowledgeSetting<TValues extends FieldValues, TValue>(
  form: UseFormReturn<TValues>,
  name: FieldPathByValue<TValues, TValue>,
  saved: TValue,
): void {
  // UPSTREAM(react-hook-form@7.91.0): resetDefaultValues replaces the whole baseline and formState.defaultValues lags it until the next render, so the live baseline is read from control._defaultValues.
  const defaults = { ...form.getValues(), ...structuredClone(form.control._defaultValues) };
  set(defaults, name, saved);
  form.resetDefaultValues(defaults);
}

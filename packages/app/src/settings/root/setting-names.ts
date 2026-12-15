import {
  type SettingName as NameIn,
  SETTINGS,
  type SettingKeptPer,
  type SettingReading,
  type SettingsReading,
  type UnrecognizedSettingReading,
  type SettingValue as ValueIn,
} from '@inkeep/openknowledge-core/settings';
import { storedChoice } from './stored-choice';

export type SettingName = NameIn<typeof SETTINGS>;
export type SettingValue<N extends SettingName> = ValueIn<typeof SETTINGS, N>;
export type NamedSettingsReading = SettingsReading<typeof SETTINGS>;
export type SettingPer = SettingKeptPer[0] | 'deviceBrain';

export type WritableSettingValue<N extends SettingName> = {
  [K in N]: (value: SettingValue<K>) => void;
}[N] extends (value: infer Value) => void
  ? Value
  : never;

export type SettingChange<N extends SettingName> =
  | { readonly kind: 'set'; readonly value: WritableSettingValue<N> }
  | { readonly kind: 'reset' };

type NamesAt<P extends SettingPer> = Extract<
  (typeof SETTINGS)[number],
  { readonly per: P extends 'deviceBrain' ? readonly ['device', 'brain'] : readonly [P] }
>['name'];

type ChangeOf<Names extends SettingName> = {
  readonly set?: { readonly [N in Names]?: SettingValue<N> } & {
    readonly [N in Exclude<SettingName, Names>]?: never;
  };
  readonly reset?: readonly Names[];
};

export type SettingsChangeFor<N extends SettingName> = {
  [P in SettingPer]: [N] extends [NamesAt<P>] ? ChangeOf<NamesAt<P>> : never;
}[SettingPer];

export type NamedSettingsChange = {
  [P in SettingPer]: [NamesAt<P>] extends [never] ? never : ChangeOf<NamesAt<P>>;
}[SettingPer];

const definitions = Object.fromEntries<{ readonly per: SettingKeptPer; readonly default: unknown }>(
  SETTINGS.map((entry) => [entry.name, entry]),
) as {
  [N in SettingName]: { readonly per: SettingKeptPer; readonly default: SettingValue<N> };
};

export function settingDefault<N extends SettingName>(name: N): SettingValue<N> {
  return definitions[name].default;
}

export function settingPer(name: SettingName): SettingPer {
  const per = definitions[name].per;
  return per.length === 2 ? 'deviceBrain' : per[0];
}

export function namedSettingEntry<N extends SettingName>(
  reading: NamedSettingsReading | undefined,
  name: N,
): SettingReading<SettingValue<N>> | undefined {
  const entries: { readonly [M in SettingName]?: SettingReading<SettingValue<M>> } =
    reading?.settings ?? {};
  return entries[name];
}

export function namedUnrecognizedEntry(
  reading: NamedSettingsReading | undefined,
  name: SettingName,
): UnrecognizedSettingReading | undefined {
  return reading?.unrecognized?.[name];
}

export function entryWithPendingChoice<N extends SettingName>(
  reading: NamedSettingsReading | undefined,
  name: N,
  pending: { readonly value: unknown } | undefined,
): SettingReading<SettingValue<N>> | undefined {
  const answered = namedSettingEntry(reading, name);
  const served = answered ?? namedUnrecognizedEntry(reading, name);
  if (
    pending === undefined ||
    reading === undefined ||
    served === undefined ||
    served.changeBlocked !== null ||
    Object.is(pending.value, storedChoice(reading, name))
  )
    return answered;
  return pending.value === undefined
    ? {
        value: settingDefault(name),
        source: 'default',
        canChange: served.canChange,
        changeBlocked: null,
      }
    : {
        value: pending.value as SettingValue<N>,
        source: 'chosen',
        canChange: served.canChange,
        changeBlocked: null,
      };
}

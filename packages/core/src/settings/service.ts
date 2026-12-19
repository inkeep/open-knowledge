import {
  currentSettingValue,
  type SettingEntry,
  type SettingName,
  type SettingsList,
  type SettingValue,
} from './entry.ts';
import {
  type KnownSettingSource,
  type SettingChangeCapabilities,
  type SettingReading,
  type SettingsAnswer,
  settingsChangeSchema,
  type UnreadableSettings,
} from './wire.ts';

export type StoredValues = Readonly<Record<string, unknown>>;

export interface UnreadableStoredSettings {
  readonly kind: 'unreadable';
  readonly unreadable: UnreadableSettings;
  readonly code?: string;
}

export type StoredSettings =
  | {
      readonly kind: 'stored';
      readonly values: StoredValues;
      readonly misplaced?: readonly string[];
      readonly unusable?: readonly string[];
      readonly changeBlocked?: Readonly<Record<string, UnreadableSettings>>;
    }
  | UnreadableStoredSettings;

export interface StoredSettingsChange {
  readonly set: StoredValues;
  readonly reset: readonly string[];
}

export type SettingsChangeDecision = (
  stored: StoredValues,
  misplaced?: readonly string[],
) => StoredSettingsChange | undefined;

export type ReadStoredSettings = Extract<StoredSettings, { kind: 'stored' }>;

export type AppliedSettingsChange =
  | { readonly kind: 'stored' | 'unchanged'; readonly stored: ReadStoredSettings }
  | UnreadableStoredSettings;

export interface SettingsSource {
  load(names: readonly string[]): Promise<StoredSettings>;
}

export interface SettingsStore extends SettingsSource {
  apply(
    touched: readonly string[],
    decide: SettingsChangeDecision,
    snapshot: readonly string[],
  ): Promise<AppliedSettingsChange>;
}

export type DatabaseSettings = ReadStoredSettings & {
  readonly misplaced?: never;
  readonly changeBlocked?: never;
};

export interface DatabaseSettingsStore extends SettingsStore {
  load(names: readonly string[]): Promise<DatabaseSettings>;
  apply(
    touched: readonly string[],
    decide: SettingsChangeDecision,
    snapshot: readonly string[],
  ): Promise<{ readonly kind: 'stored' | 'unchanged'; readonly stored: DatabaseSettings }>;
}

export function namedStoredValues(values: StoredValues, names: readonly string[]): StoredValues {
  return Object.fromEntries(
    names.filter((name) => Object.hasOwn(values, name)).map((name) => [name, values[name]]),
  );
}

export type SettingsCapabilityResolver = (facts: {
  readonly settingBlocked: boolean;
}) => SettingChangeCapabilities;

const fileSettingCapabilities: SettingsCapabilityResolver = ({ settingBlocked }) => ({
  change: settingBlocked
    ? { allowed: false, reasons: ['settings_unreadable'] }
    : { allowed: true, reasons: [] },
});

export interface SettingsReader<L extends SettingsList> {
  read(resolve?: SettingsCapabilityResolver): Promise<SettingsAnswer<L, KnownSettingSource>>;
  value<N extends SettingName<L>>(name: N): Promise<SettingValue<L, N>>;
}

export interface SettingsChangeIssue {
  readonly message: string;
  readonly path: readonly (string | number)[];
}

export type SettingsChangeOutcome<L extends SettingsList> =
  | { readonly kind: 'stored'; readonly answer: SettingsAnswer<L, KnownSettingSource> }
  | { readonly kind: 'unchanged'; readonly answer: SettingsAnswer<L, KnownSettingSource> }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] }
  | { readonly kind: 'unreadable'; readonly unreadable: UnreadableSettings };

export interface SettingsService<L extends SettingsList> extends SettingsReader<L> {
  change(request: unknown, resolve?: SettingsCapabilityResolver): Promise<SettingsChangeOutcome<L>>;
}

export interface SettingsReaderOptions<L extends SettingsList> {
  readonly settings: L;
  readonly source: SettingsSource;
  readonly onUnusable?: (name: SettingName<L>) => void;
  readonly onUnreadable?: (stored: UnreadableStoredSettings) => void;
}

export interface SettingsServiceOptions<L extends SettingsList> {
  readonly settings: L;
  readonly store: SettingsStore;
  readonly onUnusable?: (name: SettingName<L>) => void;
  readonly onUnreadable?: (stored: UnreadableStoredSettings) => void;
}

function sameValue(stored: unknown, value: unknown): boolean {
  return JSON.stringify(stored) === JSON.stringify(value);
}

function changeToStore(
  settings: SettingsList,
  stored: StoredValues,
  misplaced: readonly string[],
  requested: StoredSettingsChange,
): StoredSettingsChange | undefined {
  const set = { ...requested.set };
  for (const entry of settings) {
    const { name, schema } = entry;
    if (!Object.hasOwn(set, name) || !Object.hasOwn(stored, name)) continue;
    const current = currentSettingValue(entry, stored[name]);
    const decoded = schema.safeParse(current);
    if (decoded.success && current === stored[name] && sameValue(decoded.data, set[name]))
      delete set[name];
  }
  const reset = requested.reset.filter(
    (name) => Object.hasOwn(stored, name) || misplaced.includes(name),
  );
  if (Object.keys(set).length === 0 && reset.length === 0) return undefined;
  return { set, reset };
}

function readingOf<E extends SettingEntry>(
  entry: E,
  stored: StoredSettings,
  onUnusable: ((name: E['name']) => void) | undefined,
): Pick<SettingReading<unknown, KnownSettingSource>, 'value' | 'source'> {
  if (stored.kind === 'unreadable') return { value: entry.default, source: 'unreadable' };
  if (!stored.unusable?.includes(entry.name)) {
    if (!Object.hasOwn(stored.values, entry.name))
      return {
        value: entry.default,
        source: stored.misplaced?.includes(entry.name) ? 'misplaced' : 'default',
      };
    const decoded = entry.schema.safeParse(currentSettingValue(entry, stored.values[entry.name]));
    if (decoded.success) return { value: decoded.data, source: 'chosen' };
  }
  onUnusable?.(entry.name);
  return { value: entry.default, source: 'unusable' };
}

export function settingsAnswerFromStore<L extends SettingsList>(
  settings: L,
  stored: StoredSettings,
  resolve: SettingsCapabilityResolver = fileSettingCapabilities,
  onUnusable?: (name: SettingName<L>) => void,
): SettingsAnswer<L, KnownSettingSource> {
  const readings = Object.fromEntries(
    settings.map((entry) => {
      const reading = readingOf(entry, stored, onUnusable);
      const problem = stored.kind === 'stored' ? stored.changeBlocked?.[entry.name] : undefined;
      const capabilities = resolve({
        settingBlocked: stored.kind === 'unreadable' || problem !== undefined,
      });
      return [
        entry.name,
        { ...reading, capabilities, ...(problem === undefined ? {} : { problem }) },
      ];
    }),
  );
  return {
    settings: readings as SettingsAnswer<L, KnownSettingSource>['settings'],
    ...(stored.kind === 'unreadable' ? { unreadable: stored.unreadable } : {}),
  };
}

export function createSettingsReader<L extends SettingsList>(
  options: SettingsReaderOptions<L>,
): SettingsReader<L> {
  const { settings, source, onUnusable, onUnreadable } = options;
  const names = settings.map((entry) => entry.name);
  const load = async (wanted: readonly string[]): Promise<StoredSettings> => {
    const stored = await source.load(wanted);
    if (stored.kind === 'unreadable') onUnreadable?.(stored);
    return stored;
  };
  return {
    read: async (resolve) =>
      settingsAnswerFromStore(settings, await load(names), resolve, onUnusable),
    async value<N extends SettingName<L>>(name: N) {
      const entry = settings.find((candidate) => candidate.name === name) as L[number];
      const stored = await load([name]);
      return readingOf(entry, stored, onUnusable).value as SettingValue<L, N>;
    },
  };
}

export type DatabaseSettingsAnswer<L extends SettingsList> = Pick<
  SettingsAnswer<L, Exclude<KnownSettingSource, 'misplaced' | 'unreadable'>>,
  'settings'
>;

export interface DatabaseSettingsService<L extends SettingsList> extends SettingsReader<L> {
  read(resolve?: SettingsCapabilityResolver): Promise<DatabaseSettingsAnswer<L>>;
  change(
    request: unknown,
    resolve?: SettingsCapabilityResolver,
  ): Promise<
    | { readonly kind: 'stored' | 'unchanged'; readonly answer: DatabaseSettingsAnswer<L> }
    | Extract<SettingsChangeOutcome<L>, { kind: 'invalid' }>
  >;
}

export function createSettingsService<L extends SettingsList>(
  options: SettingsServiceOptions<L> & { readonly store: DatabaseSettingsStore },
): DatabaseSettingsService<L>;
export function createSettingsService<L extends SettingsList>(
  options: SettingsServiceOptions<L>,
): SettingsService<L>;
export function createSettingsService<L extends SettingsList>(
  options: SettingsServiceOptions<L>,
): SettingsService<L> {
  const { settings, store, onUnusable, onUnreadable } = options;
  const reader = createSettingsReader({ settings, source: store, onUnusable, onUnreadable });
  const changeSchema = settingsChangeSchema(settings);
  const names = settings.map((entry) => entry.name);
  return {
    ...reader,
    async change(request, resolve): Promise<SettingsChangeOutcome<L>> {
      const parsed = changeSchema.safeParse(request);
      if (!parsed.success)
        return {
          kind: 'invalid',
          issues: parsed.error.issues.map(({ message, path }) => ({
            message,
            path: path.map((segment) => (typeof segment === 'symbol' ? String(segment) : segment)),
          })),
        };
      const requested: StoredSettingsChange = {
        set: parsed.data.set ?? {},
        reset: parsed.data.reset ?? [],
      };
      const applied = await store.apply(
        [...Object.keys(requested.set), ...requested.reset],
        (stored, misplaced = []) => changeToStore(settings, stored, misplaced, requested),
        names,
      );
      if (applied.kind === 'unreadable')
        return { kind: 'unreadable', unreadable: applied.unreadable };
      return {
        kind: applied.kind,
        answer: settingsAnswerFromStore(settings, applied.stored, resolve, onUnusable),
      };
    },
  };
}

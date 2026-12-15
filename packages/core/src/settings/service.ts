import {
  currentSettingValue,
  type SettingEntry,
  type SettingName,
  type SettingsList,
  type SettingValue,
} from './entry.ts';
import {
  type SettingReading,
  type SettingsAnswer,
  type SettingsReadings,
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

export type AppliedSettingsChange =
  | { readonly kind: 'stored' }
  | { readonly kind: 'unchanged' }
  | UnreadableStoredSettings;

export interface SettingsSource {
  load(names: readonly string[]): Promise<StoredSettings>;
}

export interface SettingsStore extends SettingsSource {
  apply(names: readonly string[], decide: SettingsChangeDecision): Promise<AppliedSettingsChange>;
}

export interface SettingsAccess {
  readonly canChange: boolean;
}

export interface SettingsReader<L extends SettingsList> {
  read(access: SettingsAccess): Promise<SettingsAnswer<L>>;
  value<N extends SettingName<L>>(name: N): Promise<SettingValue<L, N>>;
}

export interface SettingsChangeIssue {
  readonly message: string;
  readonly path: readonly (string | number)[];
}

export type SettingsChangeOutcome<L extends SettingsList> =
  | { readonly kind: 'stored'; readonly answer: SettingsAnswer<L> }
  | { readonly kind: 'unchanged'; readonly answer: SettingsAnswer<L> }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] }
  | { readonly kind: 'unreadable'; readonly unreadable: UnreadableSettings };

export interface SettingsService<L extends SettingsList> extends SettingsReader<L> {
  change(request: unknown): Promise<SettingsChangeOutcome<L>>;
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
  access: SettingsAccess,
  onUnusable: ((name: E['name']) => void) | undefined,
): Omit<SettingReading<unknown>, 'changeBlocked'> {
  if (stored.kind === 'unreadable')
    return { value: entry.default, source: 'default', canChange: false };
  if (!stored.unusable?.includes(entry.name)) {
    if (!Object.hasOwn(stored.values, entry.name))
      return {
        value: entry.default,
        source: stored.misplaced?.includes(entry.name) ? 'misplaced' : 'default',
        canChange: access.canChange,
      };
    const decoded = entry.schema.safeParse(currentSettingValue(entry, stored.values[entry.name]));
    if (decoded.success)
      return { value: decoded.data, source: 'chosen', canChange: access.canChange };
  }
  onUnusable?.(entry.name);
  return { value: entry.default, source: 'unusable', canChange: access.canChange };
}

export function settingsAnswerFromStore<L extends SettingsList>(
  settings: L,
  stored: StoredSettings,
  access: SettingsAccess,
  onUnusable?: (name: SettingName<L>) => void,
): SettingsAnswer<L> {
  const readings = Object.fromEntries(
    settings.map((entry) => {
      const reading = readingOf(entry, stored, access, onUnusable);
      const changeBlocked =
        stored.kind === 'stored' ? (stored.changeBlocked?.[entry.name] ?? null) : null;
      return [entry.name, { ...reading, changeBlocked }];
    }),
  );
  return {
    settings: readings as SettingsReadings<L>,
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
    read: async (access) =>
      settingsAnswerFromStore(settings, await load(names), access, onUnusable),
    async value<N extends SettingName<L>>(name: N) {
      const entry = settings.find((candidate) => candidate.name === name) as L[number];
      const stored = await load([name]);
      return readingOf(entry, stored, { canChange: false }, onUnusable).value as SettingValue<L, N>;
    },
  };
}

export function createSettingsService<L extends SettingsList>(
  options: SettingsServiceOptions<L>,
): SettingsService<L> {
  const { settings, store, onUnusable, onUnreadable } = options;
  const reader = createSettingsReader({ settings, source: store, onUnusable, onUnreadable });
  const changeSchema = settingsChangeSchema(settings);
  const names = settings.map((entry) => entry.name);
  const admitted: SettingsAccess = { canChange: true };
  return {
    ...reader,
    async change(request: unknown): Promise<SettingsChangeOutcome<L>> {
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
      );
      if (applied.kind === 'unreadable')
        return { kind: 'unreadable', unreadable: applied.unreadable };
      return {
        kind: applied.kind,
        answer: settingsAnswerFromStore(settings, await store.load(names), admitted, onUnusable),
      };
    },
  };
}

import {
  type DatabaseSettingsStore,
  namedStoredValues,
  type SettingsStore,
  type StoredSettingsChange,
  type StoredValues,
} from '@inkeep/openknowledge-core/settings';
import { describe, expect, test } from 'vitest';

export interface SettingsStoreContractSubject {
  readonly store: SettingsStore;
  dispose(): Promise<void>;
}

export type OpenSettingsStore = (stored: StoredValues) => Promise<SettingsStoreContractSubject>;

export interface SettingsStoreCheck {
  readonly name: string;
  readonly run: (open: OpenSettingsStore) => Promise<void>;
}

const LINKS = 'validation.links';
const FOLDER = 'content.attachmentFolderPath';
const NOT_UNDERSTOOD = 'later.setting';

function storing(store: SettingsStore, change: StoredSettingsChange) {
  const names = [...Object.keys(change.set), ...change.reset];
  return store.apply(names, () => change, names);
}

async function withStore(
  open: OpenSettingsStore,
  stored: StoredValues,
  use: (store: SettingsStore) => Promise<void>,
): Promise<void> {
  const subject = await open(stored);
  try {
    await use(subject.store);
  } finally {
    await subject.dispose();
  }
}

export const SETTINGS_STORE_CHECKS: readonly SettingsStoreCheck[] = [
  {
    name: 'answers what is stored under each name asked for, as stored and unchecked, and nothing for a name with nothing stored',
    run: (open) =>
      withStore(open, { [LINKS]: 'loud', [FOLDER]: 7 }, async (store) => {
        expect(await store.load([LINKS, FOLDER, NOT_UNDERSTOOD])).toEqual({
          kind: 'stored',
          values: { [LINKS]: 'loud', [FOLDER]: 7 },
        });
      }),
  },
  {
    name: 'decides a change from what is stored under each name the change names, as stored and unchecked, and nothing for a name with nothing stored or not named',
    run: (open) =>
      withStore(open, { [LINKS]: 'loud', [NOT_UNDERSTOOD]: { kept: true } }, async (store) => {
        const decided: StoredValues[] = [];
        await store.apply(
          [LINKS, FOLDER],
          (stored) => {
            decided.push(stored);
            return undefined;
          },
          [LINKS, FOLDER, NOT_UNDERSTOOD],
        );
        expect(decided).toEqual([{ [LINKS]: 'loud' }]);
      }),
  },
  {
    name: 'stores each value a change sets as given, a value equal to the default included, and answers it at the next read',
    run: (open) =>
      withStore(open, {}, async (store) => {
        expect(await store.load([LINKS, FOLDER])).toEqual({ kind: 'stored', values: {} });
        expect(await storing(store, { set: { [LINKS]: 'on', [FOLDER]: './' }, reset: [] })).toEqual(
          {
            kind: 'stored',
            stored: { kind: 'stored', values: { [LINKS]: 'on', [FOLDER]: './' } },
          },
        );
        expect(await store.load([LINKS, FOLDER])).toEqual({
          kind: 'stored',
          values: { [LINKS]: 'on', [FOLDER]: './' },
        });
      }),
  },
  {
    name: 'removes what is stored for each name a change resets, and keeps every other stored value as it was, those it cannot use or does not understand included',
    run: (open) =>
      withStore(
        open,
        { [LINKS]: 'error', [FOLDER]: ['not', 'a', 'folder'], [NOT_UNDERSTOOD]: { kept: true } },
        async (store) => {
          await storing(store, { set: {}, reset: [LINKS] });
          expect(await store.load([LINKS, FOLDER, NOT_UNDERSTOOD])).toEqual({
            kind: 'stored',
            values: { [FOLDER]: ['not', 'a', 'folder'], [NOT_UNDERSTOOD]: { kept: true } },
          });
        },
      ),
  },
  {
    name: 'applies the sets and the resets of one change together',
    run: (open) =>
      withStore(open, { [FOLDER]: '/attachments' }, async (store) => {
        await storing(store, { set: { [LINKS]: 'off' }, reset: [FOLDER] });
        expect(await store.load([LINKS, FOLDER])).toEqual({
          kind: 'stored',
          values: { [LINKS]: 'off' },
        });
      }),
  },
  {
    name: 'answers unchanged, and keeps what is stored, when the decision is to store nothing',
    run: (open) =>
      withStore(open, { [LINKS]: 'off', [NOT_UNDERSTOOD]: { kept: true } }, async (store) => {
        expect(await store.apply([LINKS, FOLDER], () => undefined, [LINKS, FOLDER])).toEqual({
          kind: 'unchanged',
          stored: { kind: 'stored', values: { [LINKS]: 'off' } },
        });
        expect(await store.load([LINKS, FOLDER, NOT_UNDERSTOOD])).toEqual({
          kind: 'stored',
          values: { [LINKS]: 'off', [NOT_UNDERSTOOD]: { kept: true } },
        });
      }),
  },
  {
    name: 'replaces a stored value it could not use when a change sets the name',
    run: (open) =>
      withStore(open, { [LINKS]: 5 }, async (store) => {
        await storing(store, { set: { [LINKS]: 'off' }, reset: [] });
        expect(await store.load([LINKS])).toEqual({
          kind: 'stored',
          values: { [LINKS]: 'off' },
        });
      }),
  },
  {
    name: 'returns the requested snapshot of each decision, including untouched values, even after another write',
    run: (open) =>
      withStore(open, { [FOLDER]: './kept', [NOT_UNDERSTOOD]: 7 }, async (store) => {
        const snapshot = [LINKS, FOLDER];
        const saved = await store.apply(
          [LINKS],
          (values) => {
            expect(values).toEqual({});
            return { set: { [LINKS]: 'off' }, reset: [] };
          },
          snapshot,
        );
        const same = await store.apply([LINKS], () => undefined, snapshot);
        await storing(store, { set: { [LINKS]: 'on' }, reset: [FOLDER] });
        const stored = { kind: 'stored', values: { [LINKS]: 'off', [FOLDER]: './kept' } };
        expect(saved).toEqual({ kind: 'stored', stored });
        expect(same).toEqual({ kind: 'unchanged', stored });
      }),
  },
  {
    name: 'keeps the later of two changes to one name, and both of two changes to different names',
    run: (open) =>
      withStore(open, {}, async (store) => {
        await storing(store, { set: { [LINKS]: 'off' }, reset: [] });
        await storing(store, { set: { [FOLDER]: '/attachments' }, reset: [] });
        await storing(store, { set: { [LINKS]: 'on' }, reset: [] });
        expect(await store.load([LINKS, FOLDER])).toEqual({
          kind: 'stored',
          values: { [LINKS]: 'on', [FOLDER]: '/attachments' },
        });
      }),
  },
];

export function describeSettingsStoreContract(label: string, open: OpenSettingsStore): void {
  describe(`${label} keeps the settings store contract`, () => {
    for (const check of SETTINGS_STORE_CHECKS) test(check.name, () => check.run(open));
  });
}

export function memorySettingsStore(stored: StoredValues): DatabaseSettingsStore {
  let values = { ...stored };
  const read = (names: readonly string[]) => ({
    kind: 'stored' as const,
    values: namedStoredValues(values, names),
  });
  return {
    load: async (names) => read(names),
    async apply(names, decide, snapshot) {
      const change = decide(namedStoredValues(values, names));
      if (change === undefined) return { kind: 'unchanged', stored: read(snapshot) };
      values = { ...values, ...change.set };
      for (const name of change.reset) delete values[name];
      return { kind: 'stored', stored: read(snapshot) };
    },
  };
}

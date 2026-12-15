import type {
  SettingsStore,
  StoredSettingsChange,
  StoredValues,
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
  return store.apply([...Object.keys(change.set), ...change.reset], () => change);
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
        await store.apply([LINKS, FOLDER], (stored) => {
          decided.push(stored);
          return undefined;
        });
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
        expect(await store.apply([LINKS, FOLDER], () => undefined)).toEqual({
          kind: 'unchanged',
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

export function memorySettingsStore(stored: StoredValues): SettingsStore {
  let values: StoredValues = { ...stored };
  return {
    async load(names) {
      return {
        kind: 'stored',
        values: Object.fromEntries(
          names.filter((name) => Object.hasOwn(values, name)).map((name) => [name, values[name]]),
        ),
      };
    },
    async apply(names, decide) {
      const toStore = decide(
        Object.fromEntries(
          names.filter((name) => Object.hasOwn(values, name)).map((name) => [name, values[name]]),
        ),
      );
      if (toStore === undefined) return { kind: 'unchanged' };
      values = Object.fromEntries(
        Object.entries({ ...values, ...toStore.set }).filter(
          ([name]) => !toStore.reset.includes(name),
        ),
      );
      return { kind: 'stored' };
    },
  };
}

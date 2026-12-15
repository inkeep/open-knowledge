import type { SettingsStore, StoredValues } from '@inkeep/openknowledge-core/settings';
import { describe, expect, test } from 'vitest';
import {
  describeSettingsStoreContract,
  memorySettingsStore,
  type OpenSettingsStore,
  SETTINGS_STORE_CHECKS,
} from './settings-store-contract.test-helper.ts';

describeSettingsStoreContract('a store held in memory', async (stored) => ({
  store: memorySettingsStore(stored),
  dispose: async () => {},
}));

function opening(make: (stored: StoredValues) => SettingsStore): OpenSettingsStore {
  return async (stored) => ({ store: make(stored), dispose: async () => {} });
}

function check(fragment: string) {
  const found = SETTINGS_STORE_CHECKS.find((candidate) => candidate.name.includes(fragment));
  if (found === undefined) throw new Error(`no settings store check mentions "${fragment}"`);
  return found;
}

describe('the settings store checks', () => {
  test('fail a store that drops the stored values a change does not name', async () => {
    const dropping = opening((stored) => {
      const held = memorySettingsStore(stored);
      let values: StoredValues | undefined;
      return {
        load: async (names) =>
          values === undefined ? held.load(names) : { kind: 'stored', values },
        apply: async (_names, decide) => {
          values = { ...decide({})?.set };
          return { kind: 'stored' };
        },
      };
    });
    await expect(check('keeps every other stored value').run(dropping)).rejects.toThrow();
  });

  test('fail a store that decides a change without what it holds', async () => {
    const unread = opening((stored) => {
      const held = memorySettingsStore(stored);
      return {
        load: (names) => held.load(names),
        apply: (names, decide) => held.apply(names, () => decide({})),
      };
    });
    await expect(check('decides a change from what is stored').run(unread)).rejects.toThrow();
  });

  test('fail a store that answers what it read before a change', async () => {
    const remembering = opening((stored) => {
      const held = memorySettingsStore(stored);
      let first: ReturnType<SettingsStore['load']> | undefined;
      return {
        load: (names) => {
          first ??= held.load(names);
          return first;
        },
        apply: (names, decide) => held.apply(names, decide),
      };
    });
    await expect(check('stores each value a change sets').run(remembering)).rejects.toThrow();
  });

  test('fail a store that answers only the stored values it judges usable', async () => {
    const judging = opening((stored) => {
      const held = memorySettingsStore(stored);
      return {
        load: async (names) => {
          const read = await held.load(names);
          if (read.kind !== 'stored') return read;
          return {
            kind: 'stored',
            values: Object.fromEntries(
              Object.entries(read.values).filter(([, value]) => typeof value === 'string'),
            ),
          };
        },
        apply: (names, decide) => held.apply(names, decide),
      };
    });
    await expect(check('as stored and unchecked').run(judging)).rejects.toThrow();
  });
});

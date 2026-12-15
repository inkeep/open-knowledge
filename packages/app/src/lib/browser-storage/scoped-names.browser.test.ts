import {
  type CloudAccountRef,
  parseCloudBrainId,
  parseCloudServer,
  type ScopedStorageScope,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import { baseWithTail, localItemsWithBase } from './scoped-names';
import { localItem } from './web-storage';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.example'));
const BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));

function brainOf(account: CloudAccountRef): ScopedStorageScope {
  return { per: 'brain', brain: { host: 'cloud', account, brainId: BRAIN_ID } };
}

const SHOWN = brainOf({ server: SERVER, accountId: 'usr_1' });
const LONGER_ID = brainOf({ server: SERVER, accountId: 'usr_12' });

afterEach(() => {
  localStorage.clear();
});

describe('a name with a tail', () => {
  test('carries each part of its tail after the base, encoded so no part holds a separator', () => {
    issued(localItem(baseWithTail('pending-documents-v1', ['main', 'notes/plan:2']), SHOWN)).write(
      '1',
    );

    expect(Object.keys(localStorage)).toEqual([
      'ok@https%3A%2F%2Fapp.example/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:pending-documents-v1:main:notes%2Fplan%3A2',
    ]);
  });
});

describe("listing a base's names under one scope", () => {
  test("finds each of the scope's names with its tail, and no other base, scope or account", () => {
    issued(localItem(baseWithTail('pending-documents-v1', ['main']), SHOWN)).write('a');
    issued(localItem(baseWithTail('pending-documents-v1', ['feature/x']), SHOWN)).write('b');
    issued(localItem('pending-documents-v1', SHOWN)).write('c');
    issued(localItem(baseWithTail('pending-documents-v1', ['main']), LONGER_ID)).write('d');
    issued(localItem(baseWithTail('pending-draft-moves-v1', ['main']), SHOWN)).write('e');

    const listed = localItemsWithBase('pending-documents-v1', SHOWN).map(({ item, tail }) => [
      tail,
      item.read(),
    ]);

    expect(listed).toEqual(
      expect.arrayContaining([
        [['main'], 'a'],
        [['feature/x'], 'b'],
        [[], 'c'],
      ]),
    );
    expect(listed).toHaveLength(3);
  });

  test('finds nothing for a scope missing the id it needs', () => {
    issued(localItem('pending-documents-v1', SHOWN)).write('a');

    expect(localItemsWithBase('pending-documents-v1', { per: 'brain', brain: undefined })).toEqual(
      [],
    );
  });
});

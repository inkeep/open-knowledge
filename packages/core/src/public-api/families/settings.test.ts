import type { StandardSchemaV1 } from '@standard-schema/spec';
import { describe, expect, test } from 'vitest';
import { storedSettingsFromText } from '../../settings/brain-file.ts';
import { BRAIN_SETTINGS } from '../../settings/list.ts';
import {
  createSettingsReader,
  createSettingsService,
  type SettingsStore,
  type StoredSettings,
} from '../../settings/service.ts';
import { publicApiContract } from '../contract.ts';

const { get, update } = publicApiContract.brains.settings;
const BRAIN = '00000000-0000-4000-8000-000000000000';
const FILE = '/brains/notes/.openknowledge/config.yml';

function accepted(schema: StandardSchemaV1 | undefined, value: unknown): boolean {
  if (schema === undefined) throw new Error('the operation declares no schema');
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) throw new Error('expected a synchronous schema');
  return result.issues === undefined;
}

function staticStore(stored: StoredSettings): SettingsStore {
  return { load: async () => stored, apply: async () => ({ kind: 'stored' }) };
}

describe("a brain's settings on the wire", () => {
  test('the change takes settings to set and to reset, by name', () => {
    expect(
      accepted(update['~orpc'].inputSchemas[0], {
        brainId: BRAIN,
        set: { 'validation.links': 'off', 'content.attachmentFolderPath': './' },
      }),
    ).toBe(true);
    expect(
      accepted(update['~orpc'].inputSchemas[0], { brainId: BRAIN, reset: ['validation.links'] }),
    ).toBe(true);
  });

  test.each([
    ['a setting the brain does not serve', { set: { 'editor.wordWrap': true } }],
    ['a value the setting refuses', { set: { 'content.attachmentFolderPath': '../outside' } }],
    ['a setting twice', { reset: ['validation.links', 'validation.links'] }],
    [
      'one setting in both fields',
      { set: { 'validation.links': 'off' }, reset: ['validation.links'] },
    ],
    ['no setting', {}],
  ])('the change refuses a request that names %s', (_case, change) => {
    expect(accepted(update['~orpc'].inputSchemas[0], { brainId: BRAIN, ...change })).toBe(false);
  });

  test('a value the change refuses reads as unusable when a settings file holds it', async () => {
    expect(
      accepted(update['~orpc'].inputSchemas[0], {
        brainId: BRAIN,
        set: { 'content.attachmentFolderPath': 'files/{{page}}' },
      }),
    ).toBe(false);
    const reader = createSettingsReader({
      settings: BRAIN_SETTINGS,
      source: {
        load: async (names) =>
          storedSettingsFromText(
            "content:\n  attachmentFolderPath: 'files/{{page}}'\n",
            names,
            FILE,
          ),
      },
    });
    expect(
      (await reader.read({ canChange: true })).settings['content.attachmentFolderPath'],
    ).toEqual({
      value: './{{filename}}.assets',
      source: 'unusable',
      canChange: true,
      changeBlocked: null,
    });
  });

  test("a setting's name written as one key in a settings file reads as misplaced, with its default in effect", async () => {
    const reader = createSettingsReader({
      settings: BRAIN_SETTINGS,
      source: {
        load: async (names) => storedSettingsFromText("validation.links: 'off'\n", names, FILE),
      },
    });
    expect((await reader.read({ canChange: true })).settings['validation.links']).toEqual({
      value: 'on',
      source: 'misplaced',
      canChange: true,
      changeBlocked: null,
    });
  });

  test.each<[string, StoredSettings]>([
    [
      'chosen and unusable values',
      { kind: 'stored', values: { 'validation.links': 'off', 'content.attachmentFolderPath': 3 } },
    ],
    ['nothing stored', { kind: 'stored', values: {} }],
    [
      "a setting's name written as one key",
      { kind: 'stored', values: {}, misplaced: ['validation.links'] },
    ],
    [
      'stored settings that cannot be read',
      {
        kind: 'unreadable',
        unreadable: {
          message: `The brain settings file ${FILE} cannot be read`,
          file: FILE,
          line: null,
          column: null,
        },
      },
    ],
  ])('the answer for %s is a valid answer of the read and of the change', async (_case, stored) => {
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store: staticStore(stored) });
    const answer = JSON.parse(JSON.stringify(await service.read({ canChange: true })));
    expect(accepted(get['~orpc'].outputSchemas?.[0], answer)).toBe(true);
    expect(accepted(update['~orpc'].outputSchemas?.[0], answer)).toBe(true);
  });
});

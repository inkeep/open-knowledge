import type { StandardSchemaV1 } from '@standard-schema/spec';
import { describe, expect, test } from 'vitest';
import { storedSettingsFromText } from '../../settings/brain-file.ts';
import { BRAIN_SETTINGS } from '../../settings/list.ts';
import { readBrainSettingsAnswer } from '../../settings/public-readings.ts';
import {
  createSettingsReader,
  createSettingsService,
  type SettingsStore,
  type StoredSettings,
} from '../../settings/service.ts';
import { brainSettingCapabilities } from '../capabilities.ts';
import { publicApiContract } from '../contract.ts';

const { get, update } = publicApiContract.brains.settings;
const BRAIN = '00000000-0000-4000-8000-000000000000';
const FILE = '/brains/notes/.openknowledge/config.yml';
const fileProblem = { file: FILE, message: 'Invalid YAML', line: 3, column: 3 };
const blocked = { change: { allowed: false, reasons: ['settings_unreadable'] } };
const fallback = { value: 'on', source: 'unreadable', capabilities: blocked };

function accepted(schema: StandardSchemaV1 | undefined, value: unknown): boolean {
  if (schema === undefined) throw new Error('the operation declares no schema');
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) throw new Error('expected a synchronous schema');
  return result.issues === undefined;
}

function staticStore(stored: StoredSettings): SettingsStore {
  return {
    load: async () => stored,
    apply: async () => (stored.kind === 'unreadable' ? stored : { kind: 'unchanged', stored }),
  };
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
    expect((await reader.read()).settings['content.attachmentFolderPath']).toEqual({
      value: './{{filename}}.assets',
      source: 'unusable',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
  });

  test("a setting's name written as one key in a settings file reads as misplaced, with its default in effect", async () => {
    const reader = createSettingsReader({
      settings: BRAIN_SETTINGS,
      source: {
        load: async (names) => storedSettingsFromText("validation.links: 'off'\n", names, FILE),
      },
    });
    expect((await reader.read()).settings['validation.links']).toEqual({
      value: 'on',
      source: 'misplaced',
      capabilities: { change: { allowed: true, reasons: [] } },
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
  ])(
    'the answer for %s validates for GET and only readable values validate for PATCH',
    async (_case, stored) => {
      const service = createSettingsService({
        settings: BRAIN_SETTINGS,
        store: staticStore(stored),
      });
      const answer = await service.read((facts) =>
        brainSettingCapabilities({ ...facts, kind: 'local', gitHeld: false }),
      );
      expect(accepted(get['~orpc'].outputSchemas?.[0], answer)).toBe(true);
      expect(accepted(update['~orpc'].outputSchemas?.[0], answer)).toBe(stored.kind === 'stored');
      const warnings = [{ code: 'capacity_near_full', detail: 'Storage is nearly full.' }];
      expect(accepted(update['~orpc'].outputSchemas?.[0], { ...answer, warnings })).toBe(
        stored.kind === 'stored',
      );
    },
  );

  test('the client keeps one file diagnostic and projects read-only values for supported rows', () => {
    const answer = {
      settings: { 'validation.links': fallback, 'future.setting': {} },
      unreadable: { ...fileProblem, detail: 'New diagnostic field' },
    };
    expect(readBrainSettingsAnswer(BRAIN_SETTINGS, answer)).toEqual({
      settings: {
        'validation.links': {
          value: 'on',
          source: 'unreadable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        },
      },
      unreadable: fileProblem,
    });
  });

  test.each([
    ['a fallback without a file error', undefined, { ...fallback, problem: fileProblem }],
    ['a saved source for an unreadable file', fileProblem, { ...fallback, source: 'chosen' }],
    ['both a group and a file error', fileProblem, { ...fallback, problem: fileProblem }],
    [
      'a missing file reason',
      fileProblem,
      {
        ...fallback,
        capabilities: { change: { allowed: false, reasons: ['git_operation_in_progress'] } },
      },
    ],
  ])('GET and the client reject %s', (_case, unreadable, row) => {
    const answer = { settings: { 'validation.links': row }, unreadable };
    expect(accepted(get['~orpc'].outputSchemas?.[0], answer)).toBe(false);
    expect(readBrainSettingsAnswer(BRAIN_SETTINGS, answer)).toBeUndefined();
  });

  test('a blocked setting needs its own problem and an editable setting has none', () => {
    const problem = { file: FILE, message: 'Fix the alias', line: 2, column: 1 };
    const row = { value: 'off', source: 'chosen' };
    const accepts = (allowed: boolean, location: typeof problem | undefined) => {
      const answer = {
        settings: {
          'validation.links': {
            ...row,
            capabilities: { change: { allowed, reasons: allowed ? [] : ['settings_unreadable'] } },
            problem: location,
          },
        },
      };
      const acceptedByGet = accepted(get['~orpc'].outputSchemas?.[0], answer);
      const warnings = [{ code: 'capacity_near_full', detail: 'Storage is nearly full.' }];
      expect(accepted(update['~orpc'].outputSchemas?.[0], { ...answer, warnings })).toBe(
        acceptedByGet,
      );
      expect(readBrainSettingsAnswer(BRAIN_SETTINGS, answer) !== undefined).toBe(acceptedByGet);
      return acceptedByGet;
    };
    expect(accepts(true, undefined)).toBe(true);
    expect(accepts(false, problem)).toBe(true);
    expect(accepts(true, problem)).toBe(false);
    expect(accepts(false, undefined)).toBe(false);
  });
});

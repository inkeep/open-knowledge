import type { StandardSchemaV1 } from '@standard-schema/spec';
import { describe, expect, test } from 'vitest';
import { createContractClient } from '../public-api/contract-client.ts';
import { ACCOUNT_SETTINGS } from '../settings/list.ts';
import {
  createSettingsService,
  type SettingsStore,
  type StoredSettings,
} from '../settings/service.ts';
import { localEndpointContract } from './contract.ts';

const { get, update } = localEndpointContract.me.settings;
const FILE = '/home/person/.openknowledge/settings.yml';

test('deleting an unusable account theme returns its identity and the reason it failed to load', () => {
  const output = localEndpointContract.me.settings.themes.delete['~orpc'].outputSchemas?.[0];
  expect(
    accepted(output, {
      kind: 'unusable',
      id: 'saved-broken',
      reason: 'invalid',
      createdAt: '2026-11-20T08:30:00.000Z',
    }),
  ).toBe(true);
});

function accepted(schema: StandardSchemaV1 | undefined, value: unknown): boolean {
  if (schema === undefined) throw new Error('the operation declares no schema');
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) throw new Error('expected a synchronous schema');
  return result.issues === undefined;
}

function answerOf(stored: StoredSettings) {
  const store: SettingsStore = {
    load: async () => stored,
    apply: async () => ({ kind: 'stored' }),
  };
  return createSettingsService({ settings: ACCOUNT_SETTINGS, store })
    .read({ canChange: false })
    .then((answer) => JSON.parse(JSON.stringify({ ...answer, savedThemesInUse: [] })));
}

function acceptedAsAnswer(answer: unknown): boolean {
  const read = accepted(get['~orpc'].outputSchemas?.[0], answer);
  expect(accepted(update['~orpc'].outputSchemas?.[0], answer)).toBe(read);
  return read;
}

describe('your settings on this computer, on the wire', () => {
  test.each<[string, StoredSettings, Record<string, { source: string }>?]>([
    [
      'chosen and unusable values',
      {
        kind: 'stored',
        values: {
          'appearance.theme': 'dark',
          'editor.wordWrap': false,
          'appearance.language': 'ja',
        },
      },
      {
        'appearance.theme': { source: 'chosen' },
        'editor.wordWrap': { source: 'chosen' },
        'appearance.language': { source: 'unusable' },
      },
    ],
    ['nothing stored', { kind: 'stored', values: {} }],
    [
      'stored settings that cannot be read',
      {
        kind: 'unreadable',
        unreadable: {
          message: `The settings file ${FILE} cannot be read`,
          file: FILE,
          line: null,
          column: null,
        },
      },
    ],
  ])(
    'the answer for %s has one entry for each personal setting, and is a valid answer of the read and of the change',
    async (_case, stored, readings = {}) => {
      const answer = await answerOf(stored);
      expect(answer.settings).toMatchObject(readings);
      expect(Object.keys(answer.settings).sort()).toEqual(
        ACCOUNT_SETTINGS.map((entry) => entry.name).sort(),
      );
      expect(acceptedAsAnswer(answer)).toBe(true);
    },
  );

  test('a current answer always lists the themes in use', () => {
    expect(acceptedAsAnswer({ settings: {} })).toBe(false);
    expect(acceptedAsAnswer({ settings: {}, savedThemesInUse: [] })).toBe(true);
  });

  test('a validating client fills the missing defaults in answers from earlier local servers', async () => {
    const client = createContractClient(localEndpointContract, {
      origin: 'https://127.0.0.1:1234',
      connection: 'relay',
      validation: 'full',
      fetch: async () =>
        Response.json({
          settings: {
            'agents.newChats': {
              value: { sample: { mode: 'plan' } },
              source: 'chosen',
              canChange: true,
            },
          },
        }),
    });
    for (const answer of [
      await client.me.settings.get(),
      await client.me.settings.update({ reset: ['appearance.theme'] }),
    ]) {
      expect(answer).toEqual({
        settings: {
          'agents.newChats': {
            value: { sample: { configOptions: {}, mode: 'plan', contextWindow: null } },
            source: 'chosen',
            canChange: true,
            changeBlocked: null,
          },
        },
        savedThemesInUse: [],
      });
    }
  });

  test("an answer carrying a brain's setting is not a valid answer", async () => {
    const answer = await answerOf({ kind: 'stored', values: {} });
    expect(
      acceptedAsAnswer({
        ...answer,
        settings: {
          ...answer.settings,
          'validation.links': { value: 'on', source: 'default', canChange: false },
        },
      }),
    ).toBe(false);
  });

  test('an answer may carry no mark, or a mark with the time the copy was read', async () => {
    const answer = await answerOf({ kind: 'stored', values: { 'appearance.theme': 'light' } });
    expect(acceptedAsAnswer(answer)).toBe(true);
    expect(
      acceptedAsAnswer({ ...answer, cloudUnreachable: { readAt: '2026-11-16T13:24:00.000Z' } }),
    ).toBe(true);
  });

  test.each([
    ['no time', {}],
    ['a time that is not a timestamp', { readAt: 'yesterday' }],
    ['a time as a number', { readAt: 1_763_299_440_000 }],
  ])('a mark with %s is not a valid answer', async (_case, mark) => {
    const answer = await answerOf({ kind: 'stored', values: {} });
    expect(acceptedAsAnswer({ ...answer, cloudUnreachable: mark })).toBe(false);
  });

  test('the change takes personal settings to set and to reset, by name', () => {
    const change = update['~orpc'].inputSchemas?.[0];
    expect(
      accepted(change, {
        set: {
          'appearance.theme': 'system',
          'appearance.colorThemeDark': 'dracula',
          'editor.previewTabs': true,
        },
      }),
    ).toBe(true);
    expect(accepted(change, { reset: ['appearance.language', 'editor.wordWrap'] })).toBe(true);
    expect(
      accepted(change, { set: { 'editor.wordWrap': true }, reset: ['appearance.theme'] }),
    ).toBe(true);
  });

  test.each([
    ["a brain's setting", { set: { 'validation.links': 'off' } }],
    ["a brain's setting to reset", { reset: ['content.attachmentFolderPath'] }],
    ['a value the setting refuses', { set: { 'appearance.theme': 'sepia' } }],
    [
      'a colour theme id the setting refuses',
      { set: { 'appearance.colorThemeLight': 'Not An Id' } },
    ],
    ['a setting twice', { reset: ['editor.wordWrap', 'editor.wordWrap'] }],
    [
      'one setting in both fields',
      { set: { 'editor.wordWrap': true }, reset: ['editor.wordWrap'] },
    ],
    ['no setting', {}],
  ])('the change refuses a request that names %s', (_case, change) => {
    expect(accepted(update['~orpc'].inputSchemas?.[0], change)).toBe(false);
  });
});

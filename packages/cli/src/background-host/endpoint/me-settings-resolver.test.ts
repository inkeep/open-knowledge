import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  type SettingReading,
  type SettingsReading,
} from '@inkeep/openknowledge-core/settings';
import { describe, expect, test } from 'vitest';
import { copyAnswer, settingsToSendUp } from './me-settings-resolver.ts';

type Entry = SettingReading<unknown>;

function decision(allowed: boolean) {
  return { change: { allowed, reasons: allowed ? [] : ['future_policy'] } };
}

const defaultOf = (name: string): unknown =>
  ACCOUNT_SETTINGS.find((entry) => entry.name === name)?.default;

function everyDefault(canChange: boolean): Record<string, Entry> {
  return Object.fromEntries(
    ACCOUNT_SETTINGS.map((entry) => [
      entry.name,
      { value: entry.default, source: 'default', capabilities: decision(canChange) },
    ]),
  );
}

function account(entries: Record<string, Entry>): SettingsReading<AccountSettingsList> {
  return { settings: entries } as SettingsReading<AccountSettingsList>;
}

function here(entries: Record<string, Entry>): SettingsReading<AccountSettingsList>['settings'] {
  return entries as SettingsReading<AccountSettingsList>['settings'];
}

const chosen = (value: unknown, canChange = true): Entry => ({
  value,
  source: 'chosen',
  capabilities: decision(canChange),
});

test('a cached account answer from an earlier server gets complete agent settings and an empty theme list', () => {
  const cached = account({ 'agents.newChats': chosen({ sample: { contextWindow: 'largest' } }) });
  expect(copyAnswer(cached, undefined)).toEqual({
    settings: {
      'agents.newChats': chosen({
        sample: { contextWindow: 'largest', configOptions: {}, mode: null },
      }),
    },
    savedThemesInUse: [],
  });
});

test('marking a copy preserves unknown denials on recognized and future choices without mutating it', () => {
  const held = {
    settings: {
      'editor.wordWrap': { value: true, source: 'future', capabilities: decision(false) },
    },
    unrecognized: {
      'appearance.theme': { value: 'sepia', source: 'chosen', capabilities: decision(false) },
    },
  };
  const mark = { readAt: '2026-11-16T13:24:00.000Z' };
  const marked = copyAnswer(held, mark);
  expect(marked.cloudUnreachable).toEqual(mark);
  for (const name of ['editor.wordWrap', 'appearance.theme'] as const) {
    expect(marked.settings[name]?.capabilities.change).toEqual({
      allowed: false,
      reasons: ['future_policy', 'cloud_unreachable'],
    });
    expect(copyAnswer(held, undefined).settings[name]?.capabilities.change.reasons).toEqual([
      'future_policy',
    ]);
  }
});

describe('what goes up from this computer at a sign-in', () => {
  test('nothing goes up when this computer has chosen nothing', () => {
    expect(settingsToSendUp(account(everyDefault(true)), here(everyDefault(true)))).toEqual({});
  });

  test('a setting this computer chose that the account holds as its default goes up with this computer’s value', () => {
    expect(
      settingsToSendUp(
        account(everyDefault(true)),
        here({
          ...everyDefault(true),
          'appearance.theme': chosen('dark'),
          'editor.wordWrap': chosen(false),
        }),
      ),
    ).toEqual({ 'appearance.theme': 'dark', 'editor.wordWrap': false });
  });

  test('a choice here equal to the default still goes up: the source decides, not the value', () => {
    expect(
      settingsToSendUp(
        account(everyDefault(true)),
        here({
          ...everyDefault(true),
          'editor.previewTabs': chosen(defaultOf('editor.previewTabs')),
        }),
      ),
    ).toEqual({ 'editor.previewTabs': defaultOf('editor.previewTabs') });
  });

  test('a setting the account has chosen is never replaced, whatever this computer holds', () => {
    expect(
      settingsToSendUp(
        account({ ...everyDefault(true), 'appearance.theme': chosen('light') }),
        here({ ...everyDefault(true), 'appearance.theme': chosen('dark') }),
      ),
    ).toEqual({});
  });

  test.each([
    ['this computer holds a value it cannot use', 'here'],
    ['the account holds a value this build cannot use', 'there'],
  ] as const)('nothing goes up for a setting where %s', (_case, side) => {
    const unusable: Entry = {
      value: defaultOf('appearance.language'),
      source: 'unusable',
      capabilities: { change: { allowed: true, reasons: [] } },
    };
    const there = {
      ...everyDefault(true),
      ...(side === 'there' ? { 'appearance.language': unusable } : {}),
    };
    const mine = {
      ...everyDefault(true),
      'appearance.language': side === 'here' ? unusable : chosen('fr'),
    };
    expect(settingsToSendUp(account(there), here(mine))).toEqual({});
  });

  test('nothing goes up for a setting only one side answers', () => {
    const { 'editor.wordWrap': _absent, ...withoutWordWrap } = everyDefault(true);
    expect(
      settingsToSendUp(
        account(withoutWordWrap),
        here({ ...everyDefault(true), 'editor.wordWrap': chosen(false) }),
      ),
    ).toEqual({});
    expect(settingsToSendUp(account(everyDefault(true)), here(withoutWordWrap))).toEqual({});
  });

  test('nothing goes up from a settings file here that cannot be parsed, nor to an account whose settings cannot be changed', () => {
    expect(settingsToSendUp(account(everyDefault(true)), here(everyDefault(false)))).toEqual({});
    expect(
      settingsToSendUp(
        account(everyDefault(false)),
        here({ ...everyDefault(true), 'appearance.theme': chosen('dark') }),
      ),
    ).toEqual({});
  });

  test('a colour naming a confirmed theme follows its account id, and a built-in colour goes up', () => {
    expect(
      settingsToSendUp(
        account(everyDefault(true)),
        here({
          ...everyDefault(true),
          'appearance.colorThemeLight': chosen('saved-local-light'),
          'appearance.colorThemeDark': chosen('dracula'),
        }),
        new Map([['saved-local-light', 'saved-account-light']]),
      ),
    ).toEqual({
      'appearance.colorThemeLight': 'saved-account-light',
      'appearance.colorThemeDark': 'dracula',
    });
  });
});

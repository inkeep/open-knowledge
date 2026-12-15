import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import {
  ACCOUNT_SETTINGS,
  BRAIN_SETTINGS,
  DEVICE_BRAIN_SETTINGS,
  DEVICE_SETTINGS,
  SETTINGS,
  savedThemeIdsInUse,
  WINDOWS_TERMINAL_SHELL_CHOICES,
  WINDOWS_TERMINAL_SHELLS,
} from './list.ts';
import { settingsAnswerSchema, settingsChangeSchema } from './wire.ts';

describe('the settings each place keeps', () => {
  test('an account keeps the eight personal settings and nothing else', () => {
    expect(ACCOUNT_SETTINGS.map((entry) => entry.name)).toEqual([
      'appearance.theme',
      'appearance.language',
      'appearance.colorThemeLight',
      'appearance.colorThemeDark',
      'editor.wordWrap',
      'editor.previewTabs',
      'agents.newChats',
      'emails.subscribedToMarketing',
    ]);
  });

  test('this computer keeps the icon setting, off until someone turns it on', () => {
    expect(DEVICE_SETTINGS.find((entry) => entry.name === 'background.showIcon')).toMatchObject({
      default: false,
    });
  });

  test('a brain keeps its two settings and none of the personal ones', () => {
    expect(BRAIN_SETTINGS.map((entry) => entry.name)).toEqual([
      'validation.links',
      'content.attachmentFolderPath',
    ]);
  });
});

describe('the Windows terminal shell setting', () => {
  const NAME = 'terminal.windowsShell';
  const CHOICES = ['automatic', 'pwsh', 'windows_powershell', 'cmd', 'git_bash'];

  test('this computer keeps it, starting at automatic', () => {
    expect(DEVICE_SETTINGS.find((entry) => entry.name === NAME)).toMatchObject({
      per: ['device'],
      default: 'automatic',
    });
  });

  test('no brain, account or brain on this computer keeps it', () => {
    expect(SETTINGS.filter((entry) => entry.name === NAME)).toHaveLength(1);
    for (const list of [BRAIN_SETTINGS, ACCOUNT_SETTINGS, DEVICE_BRAIN_SETTINGS]) {
      expect(list.map((entry) => entry.name)).not.toContain(NAME);
    }
  });

  test('shares one id per offered shell, and automatic beside them', () => {
    expect(WINDOWS_TERMINAL_SHELLS).toEqual(['pwsh', 'windows_powershell', 'cmd', 'git_bash']);
    expect(WINDOWS_TERMINAL_SHELL_CHOICES).toEqual(CHOICES);
  });

  test('reads back only the two shell ids an earlier release spelled with a hyphen', () => {
    const entry = DEVICE_SETTINGS.find((candidate) => candidate.name === NAME);
    expect(entry?.renamedFrom).toEqual({
      'windows-powershell': 'windows_powershell',
      'git-bash': 'git_bash',
    });
  });

  test('publishes exactly automatic and the shell ids to agents that change it', () => {
    expect(z.toJSONSchema(settingsChangeSchema(DEVICE_SETTINGS), { io: 'input' })).toMatchObject({
      properties: { set: { properties: { [NAME]: { enum: CHOICES } } } },
    });
  });

  test.each([
    'C:\\Tools\\fish.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'bash.exe',
    'powershell',
    'Git Bash',
    '',
  ])('a change to %j is refused', (value) => {
    expect(
      settingsChangeSchema(DEVICE_SETTINGS).safeParse({ set: { [NAME]: value } }).success,
    ).toBe(false);
  });

  test.each(CHOICES)('a change to %s is accepted', (value) => {
    expect(
      settingsChangeSchema(DEVICE_SETTINGS).safeParse({ set: { [NAME]: value } }).success,
    ).toBe(true);
  });
});

describe('the Broken internal links setting', () => {
  const DESCRIPTION =
    'Whether editors highlight broken internal links. Write responses include `brokenLinks` regardless of this setting.';

  test('describes what it does on every host', () => {
    expect(BRAIN_SETTINGS.find((entry) => entry.name === 'validation.links')?.description).toBe(
      DESCRIPTION,
    );
  });

  test('publishes the same description to agents that change it', () => {
    expect(z.toJSONSchema(settingsChangeSchema(BRAIN_SETTINGS), { io: 'input' })).toMatchObject({
      properties: { set: { properties: { 'validation.links': { description: DESCRIPTION } } } },
    });
  });

  test('accepts only off and on from agents, and answers them as values that can grow', () => {
    expect(z.toJSONSchema(settingsChangeSchema(BRAIN_SETTINGS), { io: 'input' })).toMatchObject({
      properties: { set: { properties: { 'validation.links': { enum: ['off', 'on'] } } } },
    });
    expect(z.toJSONSchema(settingsAnswerSchema(BRAIN_SETTINGS), { io: 'output' })).toMatchObject({
      properties: {
        settings: {
          properties: {
            'validation.links': {
              properties: {
                value: { 'x-extensible-enum': ['off', 'on'], examples: ['off', 'on'] },
              },
            },
          },
        },
      },
    });
  });

  test('answers a value the setting does not declare, and still refuses to store it', () => {
    const reading = {
      value: 'errors-only',
      source: 'chosen',
      canChange: true,
      changeBlocked: null,
    };
    expect(
      settingsAnswerSchema(BRAIN_SETTINGS).parse({ settings: { 'validation.links': reading } }),
    ).toEqual({ settings: { 'validation.links': reading } });
    expect(
      settingsChangeSchema(BRAIN_SETTINGS).safeParse({ set: { 'validation.links': 'errors-only' } })
        .success,
    ).toBe(false);
  });

  test.each(['warning', 'error'])(
    'answers the retired level %s as on, keeping its source and whether it can change',
    (retired) => {
      expect(
        settingsAnswerSchema(BRAIN_SETTINGS).parse({
          settings: {
            'validation.links': {
              value: retired,
              source: 'chosen',
              canChange: false,
              changeBlocked: null,
            },
          },
        }),
      ).toEqual({
        settings: {
          'validation.links': {
            value: 'on',
            source: 'chosen',
            canChange: false,
            changeBlocked: null,
          },
        },
      });
    },
  );
});

describe('saved theme IDs in use', () => {
  const reading = (value: string) => ({
    value,
    source: 'chosen',
    canChange: true,
    changeBlocked: null,
  });

  test('an answer without colour settings names no saved themes', () => {
    expect(savedThemeIdsInUse({})).toEqual([]);
  });

  test('built-in colour settings name no saved themes', () => {
    expect(
      savedThemeIdsInUse({
        'appearance.colorThemeLight': reading('catppuccin-latte'),
        'appearance.colorThemeDark': reading('dracula'),
      }),
    ).toEqual([]);
  });

  test('the light colour setting names its saved theme', () => {
    expect(savedThemeIdsInUse({ 'appearance.colorThemeLight': reading('saved-dawn') })).toEqual([
      'saved-dawn',
    ]);
  });

  test('the dark colour setting names its saved theme', () => {
    expect(savedThemeIdsInUse({ 'appearance.colorThemeDark': reading('saved-midnight') })).toEqual([
      'saved-midnight',
    ]);
  });

  test('both colour settings naming the same saved theme yield it once', () => {
    expect(
      savedThemeIdsInUse({
        'appearance.colorThemeLight': reading('saved-shared'),
        'appearance.colorThemeDark': reading('saved-shared'),
      }),
    ).toEqual(['saved-shared']);
  });

  test('both colour settings naming different saved themes yield both', () => {
    expect(
      savedThemeIdsInUse({
        'appearance.colorThemeLight': reading('saved-dawn'),
        'appearance.colorThemeDark': reading('saved-midnight'),
      }),
    ).toEqual(['saved-dawn', 'saved-midnight']);
  });
});

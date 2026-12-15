import { describe, expect, test } from 'vitest';
import { BRAIN_SETTINGS, DEVICE_SETTINGS } from './list.ts';
import { readSettingsAnswer } from './wire.ts';

describe("reading a brain's settings from an answer", () => {
  test('takes each entry it knows by name, and the reason when the stored settings cannot be read', () => {
    const answer = {
      settings: {
        'validation.links': {
          value: 'on',
          source: 'default',
          canChange: false,
          changeBlocked: null,
        },
        'content.attachmentFolderPath': {
          value: './{{filename}}.assets',
          source: 'default',
          canChange: false,
          changeBlocked: null,
        },
      },
      unreadable: {
        message: 'The brain settings file /notes/config.yml is not valid YAML at line 1, column 4',
        file: '/notes/config.yml',
        line: 1,
        column: 4,
      },
    };
    expect(readSettingsAnswer(BRAIN_SETTINGS, answer)).toEqual(answer);
  });

  test('reads a setting from a server that leaves changeBlocked out as not blocked', () => {
    expect(
      readSettingsAnswer(BRAIN_SETTINGS, {
        settings: { 'validation.links': { value: 'off', source: 'chosen', canChange: true } },
      }).settings['validation.links'],
    ).toEqual({ value: 'off', source: 'chosen', canChange: true, changeBlocked: null });
  });

  test('reads a file problem with no place from a server that leaves line and column out as null', () => {
    const problem = {
      message: 'The brain settings file /notes/config.yml cannot be read',
      file: '/notes/config.yml',
    };
    const answer = {
      settings: {
        'validation.links': {
          value: 'on',
          source: 'default',
          canChange: false,
          changeBlocked: problem,
        },
      },
      unreadable: problem,
    };
    const read = readSettingsAnswer(BRAIN_SETTINGS, answer);
    expect(read.unreadable).toEqual({ ...problem, line: null, column: null });
    expect(read.settings['validation.links']?.changeBlocked).toEqual({
      ...problem,
      line: null,
      column: null,
    });
  });

  test('keeps a setting whose value it does not know apart from the settings it reads, with its value, source and permission', () => {
    const attachmentFolder = {
      value: './{{filename}}.assets',
      source: 'default',
      canChange: true,
      changeBlocked: null,
    };
    expect(
      readSettingsAnswer(BRAIN_SETTINGS, {
        settings: {
          'validation.links': {
            value: 'errors-only',
            source: 'chosen',
            canChange: true,
            changeBlocked: null,
          },
          'content.attachmentFolderPath': attachmentFolder,
        },
      }),
    ).toEqual({
      settings: { 'content.attachmentFolderPath': attachmentFolder },
      unrecognized: {
        'validation.links': {
          value: 'errors-only',
          source: 'chosen',
          canChange: true,
          changeBlocked: null,
        },
      },
    });
  });

  test('leaves out a list setting holding an entry it does not know, so a change cannot drop that entry', () => {
    expect(
      readSettingsAnswer(DEVICE_SETTINGS, {
        settings: {
          'agents.skipSetupPrompt': {
            value: ['cursor', 'future-agent'],
            source: 'chosen',
            canChange: true,
            changeBlocked: null,
          },
        },
      }),
    ).toEqual({ settings: {} });
  });
});

describe('reading a setting a server of an older version answers with an old spelling', () => {
  test('keeps a shell it does not know as unrecognized, not as a shell', () => {
    expect(
      readSettingsAnswer(DEVICE_SETTINGS, {
        settings: {
          'terminal.windowsShell': {
            value: 'git-zsh',
            source: 'chosen',
            canChange: true,
            changeBlocked: null,
          },
        },
      }),
    ).toEqual({
      settings: {},
      unrecognized: {
        'terminal.windowsShell': {
          value: 'git-zsh',
          source: 'chosen',
          canChange: true,
          changeBlocked: null,
        },
      },
    });
  });
});

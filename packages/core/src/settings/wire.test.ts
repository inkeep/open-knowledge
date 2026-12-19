import { describe, expect, test } from 'vitest';
import { ACCOUNT_SETTINGS, BRAIN_SETTINGS, DEVICE_SETTINGS } from './list.ts';
import { readSettingsAnswer, settingsAnswerIssues } from './public-readings.ts';

describe("reading a brain's settings from an answer", () => {
  test('takes each entry it knows by name, and the reason when the stored settings cannot be read', () => {
    const answer = {
      settings: {
        'validation.links': {
          value: 'on',
          source: 'unreadable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        },
        'content.attachmentFolderPath': {
          value: './{{filename}}.assets',
          source: 'unreadable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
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

  test('reads an editable setting with no group problem', () => {
    const row = {
      value: 'off',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    };
    const answer = { settings: { 'validation.links': row } };
    expect(readSettingsAnswer(BRAIN_SETTINGS, answer)).toEqual(answer);
  });

  test('reads file and group problems with unknown line and column', () => {
    const problem = {
      message: 'The brain settings file /notes/config.yml cannot be read',
      file: '/notes/config.yml',
      line: null,
      column: null,
    };
    const row = {
      value: 'on',
      source: 'unreadable',
      capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
    };
    const whole = { settings: { 'validation.links': row }, unreadable: problem };
    const group = { settings: { 'validation.links': { ...row, source: 'default', problem } } };
    expect(readSettingsAnswer(BRAIN_SETTINGS, whole)).toEqual(whole);
    expect(readSettingsAnswer(BRAIN_SETTINGS, group)).toEqual(group);
  });

  test('keeps a setting whose value it does not know apart from the settings it reads, with its value, source and permission', () => {
    const attachmentFolder = {
      value: './{{filename}}.assets',
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    };
    expect(
      readSettingsAnswer(BRAIN_SETTINGS, {
        settings: {
          'validation.links': {
            value: 'errors-only',
            source: 'future_source',
            capabilities: { change: { allowed: false, reasons: ['future_policy'] } },
          },
          'content.attachmentFolderPath': attachmentFolder,
        },
      }),
    ).toEqual({
      settings: { 'content.attachmentFolderPath': attachmentFolder },
      unrecognized: {
        'validation.links': {
          value: 'errors-only',
          source: 'future_source',
          capabilities: { change: { allowed: false, reasons: ['future_policy'] } },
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
            capabilities: { change: { allowed: true, reasons: [] } },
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
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      }),
    ).toEqual({
      settings: {},
      unrecognized: {
        'terminal.windowsShell': {
          value: 'git-zsh',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
  });
});

describe('naming the checks an answer fails', () => {
  test.for([
    ['file', BRAIN_SETTINGS],
    ['local-my', ACCOUNT_SETTINGS],
    ['cloud-account', ACCOUNT_SETTINGS],
  ] as const)('a %s answer with no settings record names that record', ([shape, list]) => {
    expect(
      settingsAnswerIssues(shape, list, { schemaVersion: 1, revision: 'r1', overrides: {} }),
    ).toEqual(['settings:invalid_type']);
  });
});

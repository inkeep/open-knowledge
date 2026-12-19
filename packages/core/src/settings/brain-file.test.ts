import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { brainSettingsFile, storedSettingsFromText } from './brain-file.ts';
import { ACCOUNT_SETTINGS, BRAIN_SETTINGS } from './list.ts';
import { createSettingsReader, settingsAnswerFromStore } from './service.ts';

const NAMES = ['validation.links', 'content.attachmentFolderPath'] as const;
const FILE = '/brains/notes/.openknowledge/config.yml';

describe('what a brain settings file stores, from its text', () => {
  test('answers what is stored under each name, unchecked, past comments, other settings and keys it does not know', () => {
    const text = [
      '# yaml-language-server: $schema=https://example.test/config.project.schema.json',
      '# Shared with the team.',
      'appearance:',
      '  theme: dark',
      'validation:',
      '  links: loud # not a level the app knows',
      '  headings: strict',
      'content:',
      "  attachmentFolderPath: './{{filename}}.files'",
      'later:',
      '  setting: [1, 2]',
      '',
    ].join('\n');
    expect(storedSettingsFromText(text, NAMES, FILE)).toEqual({
      kind: 'stored',
      values: {
        'validation.links': 'loud',
        'content.attachmentFolderPath': './{{filename}}.files',
      },
    });
  });

  test.each([
    ['no file', undefined],
    ['an empty file', ''],
    ['a file of comments only', '# Settings for this brain.\n# None chosen yet.\n'],
    ['groups with nothing in them', 'validation:\ncontent: {}\n'],
  ])('%s stores nothing', (_case, text) => {
    expect(storedSettingsFromText(text, NAMES, FILE)).toEqual({ kind: 'stored', values: {} });
  });

  test('a value written where a group of settings belongs makes its settings unusable', () => {
    expect(storedSettingsFromText('validation: 5\ncontent: [a]\n', NAMES, FILE)).toEqual({
      kind: 'stored',
      values: {},
      unusable: NAMES,
      changeBlocked: {
        'validation.links': {
          file: FILE,
          line: 1,
          column: 1,
          message: expect.stringContaining('"validation"'),
        },
        'content.attachmentFolderPath': {
          file: FILE,
          line: 2,
          column: 1,
          message: expect.stringContaining('"content"'),
        },
      },
    });
  });

  test.each([
    ['a value the setting accepts', "validation.links: 'off'\n"],
    ['a value the setting refuses', 'validation.links: loud\n'],
    ['a group of values', 'validation.links:\n  level: off\n'],
    [
      'its group present with nothing of the setting in it',
      'validation:\n  headings: strict\nvalidation.links: off\n',
    ],
    ['its group present and empty', 'validation:\nvalidation.links: off\n'],
  ])(
    "a top-level key spelled as a setting's whole name, with %s, is reported by that name and its value is not read",
    (_case, text) => {
      expect(storedSettingsFromText(text, NAMES, FILE)).toEqual({
        kind: 'stored',
        values: {},
        misplaced: ['validation.links'],
      });
    },
  );

  test('a setting written as one key does not change what is stored for the other setting', () => {
    expect(
      storedSettingsFromText(
        'content.attachmentFolderPath: /assets\nvalidation:\n  links: on\n',
        NAMES,
        FILE,
      ),
    ).toEqual({
      kind: 'stored',
      values: { 'validation.links': 'on' },
      misplaced: ['content.attachmentFolderPath'],
    });
  });

  test.each([
    [
      'a value',
      'validation:\n  links: on\nvalidation.links: off\n',
      { values: { 'validation.links': 'on' } },
    ],
    [
      'a value the setting refuses',
      'validation:\n  links: loud\nvalidation.links: off\n',
      { values: { 'validation.links': 'loud' } },
    ],
    [
      'a value where its group belongs',
      'validation: 5\nvalidation.links: off\n',
      {
        values: {},
        unusable: ['validation.links'],
        changeBlocked: {
          'validation.links': {
            file: FILE,
            line: 1,
            column: 1,
            message: expect.stringContaining('"validation"'),
          },
        },
      },
    ],
  ])(
    'a key spelled as the whole name beside the nested form holding %s is not reported',
    (_case, text, stored) => {
      expect(storedSettingsFromText(text, NAMES, FILE)).toEqual({ kind: 'stored', ...stored });
    },
  );

  test("a top-level key with dots that is no setting's name, or one not asked for, is not reported", () => {
    const text = 'validation.headings: strict\neditor.wordWrap: true\nvalidation.links: off\n';
    expect(storedSettingsFromText(text, ['content.attachmentFolderPath'], FILE)).toEqual({
      kind: 'stored',
      values: {},
    });
    expect(storedSettingsFromText(text, NAMES, FILE)).toEqual({
      kind: 'stored',
      values: {},
      misplaced: ['validation.links'],
    });
  });

  test('text that is not valid YAML, such as a setting written twice, cannot be read, and the answer gives the file and the place', () => {
    expect(storedSettingsFromText('validation:\n  links: off\n  links: on\n', NAMES, FILE)).toEqual(
      {
        kind: 'unreadable',
        unreadable: {
          message: `The brain settings file ${FILE} is not valid YAML at line 3, column 3`,
          file: FILE,
          line: 3,
          column: 3,
        },
      },
    );
  });

  test.each([
    ['an alias it does not define', 'validation:\n  links: *level\n'],
    ['a list in place of the settings', '- validation\n- content\n'],
    ['a single value in place of the settings', 'off\n'],
  ])('text with %s cannot be read', (_case, text) => {
    const read = storedSettingsFromText(text, NAMES, FILE);
    expect(read.kind).toBe('unreadable');
    if (read.kind === 'unreadable') {
      expect(read.unreadable.file).toBe(FILE);
      expect(read.unreadable.message).toContain(FILE);
    }
  });
});

describe("a folder brain's settings file", () => {
  let folder: string;

  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    folder = mkdtempSync(join(tmpdir(), 'ok-brain-settings-file-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  });

  function writeSettings(text: string): string {
    const directory = join(folder, '.openknowledge');
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'config.yml');
    writeFileSync(path, text);
    return path;
  }

  test('is read where the folder keeps it, again at each read, and is never written', async () => {
    const file = brainSettingsFile(folder);
    expect(await file.load(NAMES)).toEqual({ kind: 'stored', values: {} });
    expect(existsSync(file.path)).toBe(false);
    const path = writeSettings('validation:\n  links: on\n');
    expect(file.path).toBe(path);
    expect(await file.load(NAMES)).toEqual({
      kind: 'stored',
      values: { 'validation.links': 'on' },
    });
    writeSettings('validation:\n  links: off\n');
    expect(await file.load(NAMES)).toEqual({
      kind: 'stored',
      values: { 'validation.links': 'off' },
    });
  });

  test('reports the blocking group on each affected reading and preserves values read through aliases', async () => {
    const file = writeSettings(
      'palette: &palette { theme: dark }\nappearance: *palette\neditor: false\n',
    );
    const reader = createSettingsReader({
      settings: ACCOUNT_SETTINGS,
      source: brainSettingsFile(folder),
    });
    const { settings } = await reader.read();
    const alias = { file, line: 2, column: 1, message: expect.stringContaining('"appearance"') };
    const scalar = { file, line: 3, column: 1, message: expect.stringContaining('"editor"') };
    expect(settings['appearance.theme']).toEqual({
      value: 'dark',
      source: 'chosen',
      capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      problem: alias,
    });
    for (const name of [
      'appearance.language',
      'appearance.colorThemeLight',
      'appearance.colorThemeDark',
    ] as const)
      expect(settings[name]).toMatchObject({
        source: 'default',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        problem: alias,
      });
    for (const name of ['editor.wordWrap', 'editor.previewTabs'] as const)
      expect(settings[name]).toEqual({
        value: true,
        source: 'unusable',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        problem: scalar,
      });
    expect(settings['agents.newChats'].problem).toBeUndefined();
    expect(settings['agents.newChats'].capabilities.change).toEqual({ allowed: true, reasons: [] });
  });

  test.each(['warning', 'error'])(
    'a broken links level of %s written before the setting became on or off reads as on, chosen, and the file keeps its text',
    async (level) => {
      const text = `validation:\n  links: ${level}\n`;
      const path = writeSettings(text);
      const fromText = settingsAnswerFromStore(
        BRAIN_SETTINGS,
        storedSettingsFromText(text, NAMES, path),
      );
      expect(fromText.settings['validation.links']).toEqual({
        value: 'on',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
      const reader = createSettingsReader({
        settings: BRAIN_SETTINGS,
        source: brainSettingsFile(folder),
      });
      expect((await reader.read()).settings['validation.links']).toEqual({
        value: 'on',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
      expect(await reader.value('validation.links')).toBe('on');
      expect(readFileSync(path, 'utf8')).toBe(text);
    },
  );

  test('a file that cannot be read gives the file and no place', async () => {
    const path = join(folder, '.openknowledge', 'config.yml');
    mkdirSync(path, { recursive: true });
    const read = await brainSettingsFile(folder).load(NAMES);
    expect(read).toMatchObject({ kind: 'unreadable', unreadable: { file: path } });
    if (read.kind === 'unreadable') {
      expect(read.unreadable.line).toBeNull();
      expect(read.unreadable.column).toBeNull();
    }
  });
});

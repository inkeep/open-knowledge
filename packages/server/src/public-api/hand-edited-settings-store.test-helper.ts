import { readFile } from 'node:fs/promises';
import {
  ACCOUNT_SETTINGS,
  BRAIN_SETTINGS,
  createSettingsService,
  DEVICE_SETTINGS,
  type SettingsStore,
} from '@inkeep/openknowledge-core/settings';
import { expect, test } from 'vitest';

const LINKS = 'validation.links';
const FOLDER = 'content.attachmentFolderPath';

export function testHandEditedSettingsStore(
  open: (text: string) => Promise<SettingsStore & { readonly path: string }>,
): void {
  test('reads each setting under a scalar group as its default marked unusable', async () => {
    const store = await open('editor: false\n');
    const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

    expect(await service.read()).toMatchObject({
      settings: {
        'editor.wordWrap': {
          value: true,
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: store.path },
        },
        'editor.previewTabs': {
          value: true,
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: store.path },
        },
      },
    });
  });

  test.each([
    ['a set', { set: { 'editor.wordWrap': true } }],
    ['a reset', { reset: ['editor.previewTabs'] }],
    ['a mixed change', { set: { 'appearance.theme': 'dark' }, reset: ['editor.wordWrap'] }],
  ])('refuses %s under a malformed group before writing any bytes', async (_case, change) => {
    const text =
      '# Settings typed by hand\neditor: false # keep this\nappearance:\n  theme: light\n';
    const store = await open(text);
    const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

    expect.soft(await service.change(change)).toMatchObject({
      kind: 'unreadable',
      unreadable: {
        file: store.path,
        line: 2,
        column: 1,
        message: expect.stringContaining('"editor"'),
      },
    });
    expect(await readFile(store.path, 'utf8')).toBe(text);
  });

  test.each([
    ['block form', '  editor:   false    # typed by hand\n  appearance:\n    theme: light\n'],
    ['flow form', '{\n  editor:   false,\n  appearance: { theme: light }\n}\n'],
  ])(
    'stores a change outside a malformed group and preserves its line in %s',
    async (_form, text) => {
      const store = await open(text);
      const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

      expect(await service.change({ set: { 'appearance.theme': 'dark' } })).toMatchObject({
        kind: 'stored',
        answer: { settings: { 'appearance.theme': { value: 'dark', source: 'chosen' } } },
      });
      const groupLine = text.split('\n').find((line) => line.includes('editor:'));
      expect((await readFile(store.path, 'utf8')).split('\n')).toContain(groupLine);
    },
  );

  const aliasedGroup =
    '# Settings typed by hand\nshared: &shared\n  wordWrap: false\neditor: *shared # keep this\nappearance:\n  theme: light\n';

  test('reads each setting under a group written as an alias to a mapping from that mapping', async () => {
    const store = await open(aliasedGroup);
    const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

    expect(await service.read()).toMatchObject({
      settings: {
        'editor.wordWrap': {
          value: false,
          source: 'chosen',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: store.path },
        },
        'editor.previewTabs': {
          value: true,
          source: 'default',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: store.path },
        },
      },
    });
  });

  test.each([
    ['a set', { set: { 'editor.wordWrap': true } }],
    ['a reset', { reset: ['editor.wordWrap'] }],
    ['a mixed change', { set: { 'appearance.theme': 'dark' }, reset: ['editor.previewTabs'] }],
  ])(
    'refuses %s under a group written as an alias, saying so, before writing any bytes',
    async (_case, change) => {
      const store = await open(aliasedGroup);
      const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

      expect.soft(await service.change(change)).toMatchObject({
        kind: 'unreadable',
        unreadable: {
          file: store.path,
          line: 4,
          column: 1,
          message: expect.stringMatching(/an alias .*"editor" settings group/),
        },
      });
      expect(await readFile(store.path, 'utf8')).toBe(aliasedGroup);
    },
  );

  test('stores a change outside a group written as an alias and keeps the alias', async () => {
    const store = await open(aliasedGroup);
    const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

    expect(await service.change({ set: { 'appearance.theme': 'dark' } })).toMatchObject({
      kind: 'stored',
      answer: {
        settings: {
          'appearance.theme': { value: 'dark', source: 'chosen' },
          'editor.wordWrap': { value: false, source: 'chosen' },
        },
      },
    });
    expect(await readFile(store.path, 'utf8')).toContain('editor: *shared # keep this\n');
  });

  const anchoredGroup =
    '# Settings typed by hand\neditor: &shared\n  wordWrap: false\nmirror: *shared # keep this\n';

  test.each([
    ['a set', { set: { 'editor.wordWrap': true } }],
    ['a reset', { reset: ['editor.wordWrap'] }],
  ])(
    'refuses %s under an anchored group that an alias elsewhere names, at the alias, before writing any bytes',
    async (_case, change) => {
      const store = await open(anchoredGroup);
      const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });
      const place = { file: store.path, line: 4, column: 1 };

      expect.soft((await service.read()).settings['editor.wordWrap']).toMatchObject({
        value: false,
        source: 'chosen',
        problem: place,
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      });
      expect.soft(await service.change(change)).toMatchObject({
        kind: 'unreadable',
        unreadable: {
          ...place,
          message: expect.stringMatching(/an alias .*"mirror" settings group/),
        },
      });
      expect(await readFile(store.path, 'utf8')).toBe(anchoredGroup);
    },
  );

  test.each([
    [
      'a group holds an alias to itself',
      ACCOUNT_SETTINGS,
      'editor: &editor\n  wordWrap: false\n  mirror: *editor\n',
      { set: { 'editor.wordWrap': true } },
      3,
      3,
    ],
    [
      'an alias inside an anchored group names it and an alias elsewhere names that alias',
      BRAIN_SETTINGS,
      'validation: &shared\n  links: off\n  mirror: &mirror [*shared]\nsnapshot: *mirror\n',
      { set: { [LINKS]: 'on' } },
      3,
      20,
    ],
    [
      'an anchor sits inside the value and an alias elsewhere names it',
      DEVICE_SETTINGS,
      'spelling:\n  languages: [&language en-US]\nmirror: *language\n',
      { set: { 'spelling.languages': ['fr'] } },
      3,
      1,
    ],
    [
      'an anchor sits on a literal dotted key and an alias elsewhere names it',
      BRAIN_SETTINGS,
      'validation.links: &choice off\nmirror: *choice\n',
      { set: { [LINKS]: 'on' } },
      2,
      1,
    ],
    [
      'the document root carries an anchor and an alias inside it names the root',
      BRAIN_SETTINGS,
      '--- &root\nvalidation:\n  links: off\nmirror: *root\n',
      { set: { [LINKS]: 'on' } },
      4,
      1,
    ],
    [
      'an anchor sits on the key of a literal dotted name and an alias elsewhere names it',
      BRAIN_SETTINGS,
      '&choice validation.links: off\nmirror: *choice\n',
      { set: { [LINKS]: 'on' } },
      2,
      1,
    ],
    [
      'an anchor sits on the key of a setting a reset removes and an alias elsewhere names it',
      BRAIN_SETTINGS,
      'validation:\n  &choice links: off\nmirror: *choice\n',
      { reset: [LINKS] },
      3,
      1,
    ],
    [
      'a value holds an alias to itself and an alias elsewhere names it too',
      BRAIN_SETTINGS,
      'validation:\n  links: &value [*value]\nmirror: *value\n',
      { set: { [LINKS]: 'on' } },
      3,
      1,
    ],
  ] as const)(
    'when %s, a change that leaves the alias in place is refused at the alias before writing any bytes',
    async (_case, settings, text, change, line, column) => {
      const store = await open(text);
      const service = createSettingsService({ settings, store });
      const place = { file: store.path, line, column };
      const readings: Readonly<Record<string, unknown>> = (await service.read()).settings;
      const [name] = 'set' in change ? Object.keys(change.set) : change.reset;

      expect.soft(readings[name]).toMatchObject({
        problem: place,
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      });
      expect.soft(await service.change(change)).toMatchObject({
        kind: 'unreadable',
        unreadable: { ...place, message: expect.stringContaining('has an alias') },
      });
      expect(await readFile(store.path, 'utf8')).toBe(text);
    },
  );

  const groupAliasedToValue = 'flag: &flag false\neditor: *flag\n';

  test('treats a group written as an alias to a single value as a value where the group belongs', async () => {
    const store = await open(groupAliasedToValue);
    const service = createSettingsService({ settings: ACCOUNT_SETTINGS, store });

    expect(await service.read()).toMatchObject({
      settings: {
        'editor.wordWrap': {
          value: true,
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: store.path },
        },
      },
    });
    expect(await service.change({ set: { 'editor.wordWrap': false } })).toMatchObject({
      kind: 'unreadable',
      unreadable: {
        file: store.path,
        line: 2,
        column: 1,
        message: expect.stringContaining('has a value where the "editor" settings group belongs'),
      },
    });
    expect(await readFile(store.path, 'utf8')).toBe(groupAliasedToValue);
  });

  const unusableLinks = 'validation:\n  links: &value [*value] # typed by hand\n';

  test('keeps an unusable YAML value through another save and replaces it with a valid choice', async () => {
    const store = await open(unusableLinks);
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store });

    expect(await service.change({ set: { [FOLDER]: './assets' } })).toMatchObject({
      kind: 'stored',
      answer: {
        settings: {
          [LINKS]: { value: 'on', source: 'unusable' },
          [FOLDER]: { value: './assets', source: 'chosen' },
        },
      },
    });
    expect(await readFile(store.path, 'utf8')).toContain(unusableLinks);

    expect(await service.change({ set: { [LINKS]: 'on' } })).toMatchObject({
      kind: 'stored',
      answer: { settings: { [LINKS]: { value: 'on', source: 'chosen' } } },
    });
    expect(await store.load([LINKS])).toEqual({ kind: 'stored', values: { [LINKS]: 'on' } });
  });

  test('removes an unusable YAML value on reset', async () => {
    const store = await open(unusableLinks);
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store });

    expect((await service.read()).settings[LINKS].source).toBe('unusable');
    expect(await service.change({ reset: [LINKS] })).toMatchObject({
      kind: 'stored',
      answer: { settings: { [LINKS]: { value: 'on', source: 'default' } } },
    });
    expect(await store.load([LINKS])).toEqual({ kind: 'stored', values: {} });
  });
}

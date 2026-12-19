import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brainSettingsFile } from '@inkeep/openknowledge-core/server';
import {
  BRAIN_SETTINGS,
  createSettingsService,
  type StoredValues,
} from '@inkeep/openknowledge-core/settings';
import { afterEach, describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  type BrainSettingsFileStore,
  brainSettingsFileStore,
} from './brain-settings-file-store.ts';
import { testHandEditedSettingsStore } from './public-api/hand-edited-settings-store.test-helper.ts';
import { describeSettingsStoreContract } from './public-api/settings-store-contract.test-helper.ts';

const LINKS = 'validation.links';
const FOLDER = 'content.attachmentFolderPath';

function nested(stored: StoredValues): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(stored)) {
    const segments = name.split('.');
    let group = root;
    for (const segment of segments.slice(0, -1)) {
      group[segment] ??= {};
      group = group[segment] as Record<string, unknown>;
    }
    group[segments.at(-1) ?? name] = value;
  }
  return root;
}

function commentLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trimStart().startsWith('#'));
}

interface Opened {
  readonly folder: string;
  readonly store: BrainSettingsFileStore;
  dispose(): Promise<void>;
}

async function openFolder(text?: string): Promise<Opened> {
  const folder = await mkdtemp(join(tmpdir(), 'ok-brain-settings-store-'));
  const store = brainSettingsFileStore(folder);
  if (text !== undefined) {
    await mkdir(dirname(store.path), { recursive: true });
    await writeFile(store.path, text, 'utf8');
  }
  const stateRoot = dirname(dirname(store.path));
  return {
    folder,
    store,
    dispose: async () => {
      await rm(folder, { recursive: true, force: true });
      await rm(stateRoot, { recursive: true, force: true });
    },
  };
}

describeSettingsStoreContract('the brain settings file', async (stored) => {
  const opened = await openFolder(
    Object.keys(stored).length === 0 ? undefined : stringify(nested(stored)),
  );
  return { store: opened.store, dispose: opened.dispose };
});

describe('the brain settings file, as a person edits it', () => {
  const opened: Opened[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((each) => each.dispose()));
  });
  const open = async (text?: string) => {
    const each = await openFolder(text);
    opened.push(each);
    return {
      ...each,
      service: createSettingsService({ settings: BRAIN_SETTINGS, store: each.store }),
    };
  };

  testHandEditedSettingsStore(async (text) => (await open(text)).store);

  test('a change rewrites only the setting it names, keeping comments, key order, other settings and keys it does not know', async () => {
    const before = [
      '# Settings for this brain, kept by hand',
      'editor:',
      '  wordWrap: false # a key the brain settings do not declare',
      'validation:',
      '  # whether broken links are marked',
      '  links: on',
      'content:',
      '  attachmentFolderPath: ./assets',
      'later: { setting: kept }',
      'note: a long plain value that runs on past eighty columns so a serializer could be tempted to fold it',
      '',
    ].join('\n');
    const { store, service } = await open(before);
    const outcome = await service.change({ set: { [LINKS]: 'off' } });
    expect(outcome.kind).toBe('stored');
    expect(await readFile(store.path, 'utf8')).toBe(before.replace('  links: on', '  links: off'));
  });

  test('resetting a choice that was never saved leaves the folder untouched', async () => {
    const { folder, service } = await open();
    const before = await readdir(folder);
    expect(await service.change({ reset: [LINKS] })).toMatchObject({ kind: 'unchanged' });
    expect(await readdir(folder)).toEqual(before);
  });

  test('two first saves of different choices both land in the new file', async () => {
    const { service } = await open();
    const changes = await Promise.allSettled([
      service.change({ set: { [LINKS]: 'off' } }),
      service.change({ set: { [FOLDER]: './media' } }),
    ]);
    expect(changes).toMatchObject([
      { status: 'fulfilled', value: { kind: 'stored' } },
      { status: 'fulfilled', value: { kind: 'stored' } },
    ]);
    expect((await service.read()).settings).toMatchObject({
      [LINKS]: { value: 'off', source: 'chosen' },
      [FOLDER]: { value: './media', source: 'chosen' },
    });
  });

  test('a linked settings directory reads as defaults and refuses a save', async () => {
    const { folder, store, service } = await open();
    const target = await open('validation:\n  links: off\n');
    await symlink(dirname(target.store.path), dirname(store.path), 'junction');
    const before = await readdir(dirname(target.store.path));
    expect(await service.read()).toMatchObject({
      settings: {
        [LINKS]: {
          value: 'on',
          source: 'unreadable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        },
      },
      unreadable: { file: join(folder, '.openknowledge', 'config.yml') },
    });
    expect(await service.change({ set: { [LINKS]: 'off' } })).toMatchObject({
      kind: 'unreadable',
    });
    expect(await readFile(target.store.path, 'utf8')).toBe('validation:\n  links: off\n');
    expect(await readdir(dirname(target.store.path))).toEqual(before);
  });

  test.skipIf(process.platform === 'win32')(
    'a linked settings file reads as defaults, refuses a save and stays a link',
    async () => {
      const { folder, store, service } = await open();
      const target = await open('validation:\n  links: off\n');
      await mkdir(dirname(store.path), { recursive: true });
      await symlink(target.store.path, store.path);
      expect(await service.read()).toMatchObject({
        settings: {
          [LINKS]: {
            value: 'on',
            source: 'unreadable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          },
        },
        unreadable: { file: join(folder, '.openknowledge', 'config.yml') },
      });
      expect(await service.change({ set: { [LINKS]: 'off' } })).toMatchObject({
        kind: 'unreadable',
      });
      expect(await readFile(target.store.path, 'utf8')).toBe('validation:\n  links: off\n');
      expect((await lstat(store.path)).isSymbolicLink()).toBe(true);
    },
  );

  test('the first change that stores something creates the file, a choice equal to the default included', async () => {
    const { store, service } = await open();
    expect(existsSync(store.path)).toBe(false);
    const outcome = await service.change({ set: { [LINKS]: 'on' } });
    expect(outcome).toMatchObject({
      kind: 'stored',
      answer: { settings: { [LINKS]: { value: 'on', source: 'chosen' } } },
    });
    expect(parse(await readFile(store.path, 'utf8'))).toEqual({ validation: { links: 'on' } });
  });

  test('a reset of the last choice leaves the file in place without that setting, its comments kept', async () => {
    const { store, service } = await open('# kept by hand\nvalidation:\n  links: off\n');
    const outcome = await service.change({ reset: [LINKS] });
    expect(outcome).toMatchObject({
      kind: 'stored',
      answer: { settings: { [LINKS]: { value: 'on', source: 'default' } } },
    });
    const after = await readFile(store.path, 'utf8');
    expect(after).toContain('# kept by hand');
    expect(after).not.toContain('links');
  });

  test('a value chosen after a reset is written nested again, under the file’s comments', async () => {
    const before = '# kept by hand\nvalidation:\n  links: on\n';
    const { store, service } = await open(before);

    await service.change({ reset: [LINKS] });
    await service.change({ set: { [LINKS]: 'off' } });

    const after = await readFile(store.path, 'utf8');
    expect(commentLines(after)).toEqual(commentLines(before));
    expect(after.endsWith('\nvalidation:\n  links: off\n')).toBe(true);
  });

  test('a comment inside a group stays through a reset and the next choice', async () => {
    const before = ['validation:', '  # whether broken links are marked', '  links: on', ''].join(
      '\n',
    );
    const { store, service } = await open(before);

    await service.change({ reset: [LINKS] });
    expect(commentLines(await readFile(store.path, 'utf8'))).toEqual(commentLines(before));
    await service.change({ set: { [LINKS]: 'off' } });

    expect(await readFile(store.path, 'utf8')).toBe(before.replace('links: on', 'links: off'));
  });

  test('a reset removes a group it leaves empty and keeps one that still holds something', async () => {
    const emptied = await open(
      '# kept by hand\nvalidation:\n  links: on\ncontent:\n  attachmentFolderPath: ./assets\n',
    );
    await emptied.service.change({ reset: [LINKS] });
    expect(await readFile(emptied.store.path, 'utf8')).toBe(
      '# kept by hand\ncontent:\n  attachmentFolderPath: ./assets\n',
    );

    const held = await open('validation:\n  links: on\n  other: kept\n');
    await held.service.change({ reset: [LINKS] });
    expect(await readFile(held.store.path, 'utf8')).toBe('validation:\n  other: kept\n');
  });

  test('a change to one setting keeps the other setting’s unusable value as it was written', async () => {
    const { store, service } = await open(
      'content:\n  attachmentFolderPath: ../outside # typed by hand\n',
    );
    await service.change({ set: { [LINKS]: 'off' } });
    const after = await readFile(store.path, 'utf8');
    expect(after).toContain('  attachmentFolderPath: ../outside # typed by hand\n');
    expect((await service.read()).settings).toMatchObject({
      [LINKS]: { value: 'off', source: 'chosen' },
      [FOLDER]: { value: './{{filename}}.assets', source: 'unusable' },
    });
  });

  describe('a setting whose whole name is written as one key', () => {
    const before = [
      '# Settings for this brain, kept by hand',
      'editor:',
      '  wordWrap: false',
      'validation.links: off',
      'content:',
      '  attachmentFolderPath: ./media # mine',
      '',
    ].join('\n');
    const withoutKey = before.replace('validation.links: off\n', '');

    test('a choice for it writes the nested form and removes the key, leaving the rest of the file', async () => {
      const { store, service } = await open(before);
      expect((await service.read()).settings[LINKS]).toEqual({
        value: 'on',
        source: 'misplaced',
        capabilities: { change: { allowed: true, reasons: [] } },
      });

      expect(await service.change({ set: { [LINKS]: 'off' } })).toMatchObject({
        kind: 'stored',
        answer: { settings: { [LINKS]: { value: 'off', source: 'chosen' } } },
      });
      expect(await readFile(store.path, 'utf8')).toBe(`${withoutKey}validation:\n  links: off\n`);
    });

    test('a reset of it removes the key and leaves the rest of the file', async () => {
      const { store, service } = await open(before);

      expect(await service.change({ reset: [LINKS] })).toMatchObject({
        kind: 'stored',
        answer: { settings: { [LINKS]: { value: 'on', source: 'default' } } },
      });
      expect(await readFile(store.path, 'utf8')).toBe(withoutKey);
    });

    describe('with comments directly above it', () => {
      const underTheFilesComments = [
        '# Settings for this brain.',
        '# Each setting is nested under the parts of its name.',
        '',
        '# validation:',
        '#   links: on',
        'validation.links: off',
        '',
      ].join('\n');
      const betweenOtherKeys = [
        'editor:',
        '  wordWrap: false',
        '# off until the importer is fixed',
        'validation.links: off',
        '',
        '# where attachments go',
        'content:',
        '  attachmentFolderPath: ./media',
        '',
      ].join('\n');

      test('a choice for the first key in the file keeps every comment and writes the nested form', async () => {
        const { store, service } = await open(underTheFilesComments);

        await service.change({ set: { [LINKS]: 'off' } });
        const after = await readFile(store.path, 'utf8');
        expect(commentLines(after)).toEqual(commentLines(underTheFilesComments));
        expect(parse(after)).toEqual({ validation: { links: 'off' } });
      });

      test('a reset of the only key in the file keeps every comment', async () => {
        const { store, service } = await open(underTheFilesComments);

        await service.change({ reset: [LINKS] });
        const after = await readFile(store.path, 'utf8');
        expect(commentLines(after)).toEqual(commentLines(underTheFilesComments));
        expect(after).not.toContain(LINKS);
        expect((await service.read()).settings[LINKS].source).toBe('default');
      });

      test.each([
        ['a choice', { set: { [LINKS]: 'off' } }, { links: 'off' }],
        ['a reset', { reset: [LINKS] }, undefined],
      ] as const)(
        '%s for a key between other keys keeps its note between them',
        async (_what, change, validation) => {
          const { store, service } = await open(betweenOtherKeys);

          await service.change(change);
          const after = await readFile(store.path, 'utf8');
          expect(commentLines(after)).toEqual(commentLines(betweenOtherKeys));
          expect(after.indexOf('wordWrap')).toBeLessThan(after.indexOf('# off until'));
          expect(after.indexOf('# where attachments go')).toBeLessThan(after.indexOf('content:'));
          expect(parse(after)).toEqual({
            editor: { wordWrap: false },
            content: { attachmentFolderPath: './media' },
            ...(validation === undefined ? {} : { validation }),
          });
        },
      );

      test('a reset of the last key in the file keeps its note', async () => {
        const text =
          'editor:\n  wordWrap: false\n# off until the importer is fixed\nvalidation.links: off\n';
        const { store, service } = await open(text);

        await service.change({ reset: [LINKS] });
        const after = await readFile(store.path, 'utf8');
        expect(commentLines(after)).toEqual(['# off until the importer is fixed']);
        expect(parse(after)).toEqual({ editor: { wordWrap: false } });
      });
    });

    test('a change to the other setting leaves the key where it is', async () => {
      const { store, service } = await open(before);

      await service.change({ set: { [FOLDER]: './assets' } });
      expect(await readFile(store.path, 'utf8')).toBe(before.replace('./media', './assets'));
      expect((await service.read()).settings[LINKS].source).toBe('misplaced');
    });

    test('beside a nested value in effect, it is removed when that setting is next set', async () => {
      const { store, service } = await open('validation:\n  links: on\nvalidation.links: off\n');
      expect((await service.read()).settings[LINKS]).toMatchObject({
        value: 'on',
        source: 'chosen',
      });

      await service.change({ set: { [LINKS]: 'off' } });
      expect(await readFile(store.path, 'utf8')).toBe('validation:\n  links: off\n');
    });
  });

  test('a file that cannot be parsed refuses a change, names the place, and is left byte for byte', async () => {
    const text = 'validation:\n  links: [off\n';
    const { store, service } = await open(text);
    const outcome = await service.change({ set: { [FOLDER]: './media' } });
    expect(outcome).toMatchObject({
      kind: 'unreadable',
      unreadable: { file: store.path, line: expect.any(Number), column: expect.any(Number) },
    });
    expect(
      await store.apply([FOLDER], () => ({ set: { [FOLDER]: './media' }, reset: [] }), [
        LINKS,
        FOLDER,
      ]),
    ).toMatchObject({
      kind: 'unreadable',
      unreadable: { file: store.path },
    });
    expect(await readFile(store.path, 'utf8')).toBe(text);
  });

  test('a file that cannot be read refuses a change with the reason a read of it gives, and is left in place', async () => {
    const { folder, store, service } = await open();
    await mkdir(store.path, { recursive: true });
    const read = await brainSettingsFile(folder).load([LINKS, FOLDER]);
    if (read.kind !== 'unreadable')
      throw new Error(`expected an unreadable file, got ${read.kind}`);
    expect(read.code).toEqual(expect.any(String));
    expect(await service.change({ set: { [LINKS]: 'off' } })).toEqual({
      kind: 'unreadable',
      unreadable: read.unreadable,
    });
    expect(
      await store.apply([LINKS, FOLDER], () => ({ set: { [LINKS]: 'off' }, reset: [] }), [
        LINKS,
        FOLDER,
      ]),
    ).toEqual(read);
    expect((await stat(store.path)).isDirectory()).toBe(true);
  });
});

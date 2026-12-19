import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainKey, CloudBrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { BRAIN_SETTINGS, createSettingsService } from '@inkeep/openknowledge-core/settings';
import { beforeEach, expect, test } from 'vitest';
import { parseDocument } from 'yaml';
import { settingsFileStore } from './brain-settings-file-store.ts';

const key = brainKey(
  CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: 'https://settings.example',
    brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  }),
);
const links = 'validation.links';
const folder = 'content.attachmentFolderPath';
let path: string;
let service: ReturnType<typeof createSettingsService<typeof BRAIN_SETTINGS>>;

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-section-'));
  const paths = backgroundHostPaths({ userHomeDirName: 'settings' }, home);
  await mkdir(paths.stateRoot);
  const file = thisComputersSettingsFile(paths);
  path = file.path;
  service = createSettingsService({
    settings: BRAIN_SETTINGS,
    store: settingsFileStore(file, { sectionPath: ['brains', key] }),
  });
  return () => rm(home, { recursive: true, force: true });
});

test('set and reset address one literal brain key and preserve the bytes of sibling sections', async () => {
  const first =
    '    https%3A%2F%2Fsettings.example/b/3f2504e0-4f89-41d3-9a0c-0305e82c3302:   {validation: {links: on}} # first\n';
  const last =
    "    local/3f2504e0-4f89-41d3-9a0c-0305e82c3301: { validation:   {links: 'off'} } # last\n";
  const note = '        other:   "hand edited" # kept\n';
  const before = `validation.links: on\nbrains:\n${first}    ${key}:\n${note}        validation.links: off\n${last}`;
  await writeFile(path, before);
  expect((await service.read()).settings[links]).toMatchObject({
    value: 'on',
    source: 'misplaced',
  });
  expect(await service.change({ set: { [links]: 'off' } })).toMatchObject({ kind: 'stored' });
  expect((await service.read()).settings[links]).toMatchObject({
    value: 'off',
    source: 'chosen',
  });
  const chosen = await readFile(path, 'utf8');
  expect(parseDocument(chosen).getIn(['brains', key, 'validation', 'links'])).toBe('off');
  expect(chosen).toBe(
    before.replace(
      '        validation.links: off\n',
      '        validation:\n            links: off\n',
    ),
  );

  expect(await service.change({ reset: [links] })).toMatchObject({ kind: 'stored' });
  expect((await service.read()).settings[links]).toMatchObject({
    value: 'on',
    source: 'default',
  });
  const reset = await readFile(path, 'utf8');
  expect(parseDocument(reset).hasIn(['brains', key])).toBe(true);
  expect(reset).toBe(before.replace('        validation.links: off\n', ''));
});

test('the first choice creates a missing section and resetting its last choice removes it', async () => {
  const before = 'validation: {links:   off} # device choice\n';
  await writeFile(path, before);
  expect((await service.read()).settings[links]).toMatchObject({
    source: 'default',
    value: 'on',
  });
  expect(await service.change({ set: { [links]: 'off' } })).toMatchObject({ kind: 'stored' });
  expect(
    parseDocument(await readFile(path, 'utf8')).getIn(['brains', key, 'validation', 'links']),
  ).toBe('off');
  expect(await service.change({ reset: [links] })).toMatchObject({ kind: 'stored' });
  expect(await readFile(path, 'utf8')).toBe(before);
});

test('a reset keeps a section that still holds comments', async () => {
  const before = `brains:\n  ${key}:\n    validation.links: off # local note\n`;
  await writeFile(path, before);
  expect(await service.change({ reset: [links] })).toMatchObject({ kind: 'stored' });
  const after = await readFile(path, 'utf8');
  expect(parseDocument(after).getIn(['brains', key], true)).toBeDefined();
  expect(after).toContain('# local note');
  expect((await service.read()).settings[links].source).toBe('default');
});

test('an unusable value stays in its section through another save and can be replaced', async () => {
  const unusable = '    validation: {links:  7} # hand edited\n';
  const before = `brains:\n  ${key}:\n${unusable}`;
  await writeFile(path, before);
  expect((await service.read()).settings[links]).toMatchObject({
    source: 'unusable',
    value: 'on',
  });
  expect(await readFile(path, 'utf8')).toBe(before);
  expect(await service.change({ set: { [folder]: './assets' } })).toMatchObject({ kind: 'stored' });
  expect(await readFile(path, 'utf8')).toContain(unusable);
  expect(await service.change({ set: { [links]: 'off' } })).toMatchObject({ kind: 'stored' });
  expect((await service.read()).settings[links]).toMatchObject({
    source: 'chosen',
    value: 'off',
  });
});

test.each([
  ['a scalar instead of the brains group', 'brains: false\n', 1, 1, 'unusable', 'on'],
  ['a scalar instead of the brain section', `brains:\n  ${key}: false\n`, 2, 3, 'unusable', 'on'],
  [
    'a scalar instead of the setting group',
    `brains:\n  ${key}:\n    validation: false\n`,
    3,
    5,
    'unusable',
    'on',
  ],
  [
    'an alias for the brains group',
    `source: &source\n  ${key}: {validation: {links: off}}\nbrains: *source\n`,
    3,
    1,
    'chosen',
    'off',
  ],
  [
    'an alias for the brain section',
    `source: &source {validation: {links: off}}\nbrains:\n  ${key}: *source\n`,
    3,
    3,
    'chosen',
    'off',
  ],
  [
    'an alias for the setting group',
    `source: &source {links: off}\nbrains:\n  ${key}:\n    validation: *source\n`,
    4,
    5,
    'chosen',
    'off',
  ],
  [
    'an alias for a brains group with an empty section',
    `source: &source\n  ${key}:\nbrains: *source\n`,
    3,
    1,
    'default',
    'on',
  ],
] as const)(
  '%s identifies the place that blocks a change and leaves the file untouched',
  async (_case, before, line, column, source, value) => {
    await writeFile(path, before);
    const place = { file: path, line, column };
    expect((await service.read()).settings[links]).toMatchObject({
      source,
      value,
      problem: place,
      capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
    });
    expect(await service.change({ set: { [links]: 'on' } })).toMatchObject({
      kind: 'unreadable',
      unreadable: place,
    });
    expect(await readFile(path, 'utf8')).toBe(before);
  },
);

const otherKey = 'local/3f2504e0-4f89-41d3-9a0c-0305e82c3302';

test.each([
  [
    'the brain section is anchored and another brain aliases it',
    `brains:\n  ${key}: &shared\n    validation:\n      links: off\n  ${otherKey}: *shared\n`,
    5,
    3,
  ],
  [
    'a setting is anchored and another brain aliases it',
    `brains:\n  ${key}:\n    validation:\n      links: &choice off\n  ${otherKey}:\n    validation:\n      links: *choice\n`,
    7,
    7,
  ],
  [
    'the brains group is anchored and the root aliases it',
    `brains: &all\n  ${key}:\n    validation:\n      links: off\nmirror: *all\n`,
    5,
    1,
  ],
] as const)(
  'when %s, a set or reset is refused at the alias and the file is untouched',
  async (_case, before, line, column) => {
    await writeFile(path, before);
    const place = { file: path, line, column };
    expect((await service.read()).settings[links]).toMatchObject({
      source: 'chosen',
      value: 'off',
      problem: place,
      capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
    });
    expect(await service.change({ set: { [links]: 'on' } })).toMatchObject({
      kind: 'unreadable',
      unreadable: place,
    });
    expect(await service.change({ reset: [links] })).toMatchObject({
      kind: 'unreadable',
      unreadable: place,
    });
    expect(await readFile(path, 'utf8')).toBe(before);
  },
);

test('an anchor in the section that no alias names stays writable', async () => {
  const before = `brains:\n  ${key}: &solo\n    validation:\n      links: off\n`;
  await writeFile(path, before);
  const read = (await service.read()).settings[links];
  expect(read).toMatchObject({ source: 'chosen', value: 'off' });
  expect(read.problem).toBeUndefined();
  expect(await service.change({ set: { [links]: 'on' } })).toMatchObject({ kind: 'stored' });
  expect((await service.read()).settings[links]).toMatchObject({
    source: 'chosen',
    value: 'on',
  });
});

test('a syntax error outside the section makes its saved choices unreadable and refuses changes', async () => {
  const valid = `brains:\n  ${key}:\n    validation: {links: off}\n    content: {attachmentFolderPath: ./media}\n`;
  await writeFile(path, valid);
  expect((await service.read()).settings[links].value).toBe('off');
  const broken = `${valid}other: [\n`;
  await writeFile(path, broken);
  expect(await service.read()).toMatchObject({
    settings: {
      [links]: {
        value: 'on',
        source: 'unreadable',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      },
      [folder]: {
        value: './{{filename}}.assets',
        source: 'unreadable',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      },
    },
    unreadable: { file: path },
  });
  expect(await service.change({ reset: [links] })).toMatchObject({
    kind: 'unreadable',
    unreadable: { file: path },
  });
  expect(await readFile(path, 'utf8')).toBe(broken);
});

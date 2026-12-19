import { describe, expect, test, vi } from 'vitest';
import * as z from 'zod';
import { brainSettingCapabilities } from '../public-api/capabilities.ts';
import { currentSettingValues, defineSetting } from './entry.ts';
import { BRAIN_SETTINGS, DEVICE_BRAIN_SETTINGS } from './list.ts';
import {
  createSettingsService,
  type SettingsStore,
  type StoredSettings,
  type StoredSettingsChange,
  type StoredValues,
} from './service.ts';
import type { UnreadableSettings } from './wire.ts';

function storeHolding(initial: StoredSettings) {
  let held = initial;
  const told: StoredSettingsChange[] = [];
  const asked = (values: StoredValues, names: readonly string[]) =>
    Object.fromEntries(
      names.filter((name) => Object.hasOwn(values, name)).map((name) => [name, values[name]]),
    );
  const misplacedOf = (names: readonly string[]) => {
    if (held.kind === 'unreadable') return [];
    return (held.misplaced ?? []).filter((name) => names.includes(name));
  };
  const store: SettingsStore = {
    async load(names) {
      if (held.kind === 'unreadable') return held;
      const misplaced = misplacedOf(names);
      return {
        kind: 'stored',
        values: asked(held.values, names),
        ...(misplaced.length === 0 ? {} : { misplaced }),
      };
    },
    async apply(names, decide, snapshot) {
      if (held.kind === 'unreadable') return held;
      const misplaced = misplacedOf(names);
      const capture = (stored: Extract<StoredSettings, { kind: 'stored' }>) => {
        const stray = misplacedOf(snapshot);
        return {
          kind: 'stored' as const,
          values: asked(stored.values, snapshot),
          ...(stray.length === 0 ? {} : { misplaced: stray }),
        };
      };
      const toStore =
        misplaced.length === 0
          ? decide(asked(held.values, names))
          : decide(asked(held.values, names), misplaced);
      if (toStore === undefined) return { kind: 'unchanged', stored: capture(held) };
      told.push(toStore);
      const named = [...Object.keys(toStore.set), ...toStore.reset];
      const stray = (held.misplaced ?? []).filter((name) => !named.includes(name));
      held = {
        kind: 'stored',
        values: Object.fromEntries(
          Object.entries({ ...held.values, ...toStore.set }).filter(
            ([name]) => !toStore.reset.includes(name),
          ),
        ),
        ...(stray.length === 0 ? {} : { misplaced: stray }),
      };
      return { kind: 'stored', stored: capture(held) };
    },
  };
  return { store, held: () => held, told: () => told };
}

function serviceOver(values: Record<string, unknown>) {
  const holding = storeHolding({ kind: 'stored', values });
  const onUnusable = vi.fn<(name: string) => void>();
  return {
    ...holding,
    onUnusable,
    service: createSettingsService({ settings: BRAIN_SETTINGS, store: holding.store, onUnusable }),
  };
}

const UNREADABLE: UnreadableSettings = {
  message:
    'The brain settings file /brains/notes/.openknowledge/config.yml is not valid YAML at line 2, column 9',
  file: '/brains/notes/.openknowledge/config.yml',
  line: 2,
  column: 9,
};

const REFUSED_ATTACHMENT_FOLDERS = [
  ['a parent segment', '../outside'],
  ['only a parent segment', '..'],
  ['a parent segment after a folder', 'good/../../../etc'],
  ['a NUL byte', 'attach\0ments'],
  ['a backslash', 'files\\here'],
  ['a drive letter', 'C:/files'],
  ['a drive letter with no slash', 'D:attachments'],
  ["a folder inside the brain's own state folder", '/.openknowledge/media'],
  ['a folder inside the git folder', '/.git/media'],
  ['a folder inside the retired state folder beside the page', './.ok/media'],
  ['an unknown variable', 'files/{{page}}'],
  ['a variable used twice in one folder name', '{{filename}}-{{filename}}'],
  ['an unclosed variable', 'files/{{filename'],
  ['only spaces', '   '],
  ['nothing at all', ''],
] as const;

describe("reading a brain's settings", () => {
  test('a stored value its setting accepts is in effect as chosen', async () => {
    const { service } = serviceOver({
      'validation.links': 'off',
      'content.attachmentFolderPath': '/attachments',
    });
    expect(await service.read()).toEqual({
      settings: {
        'validation.links': {
          value: 'off',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'content.attachmentFolderPath': {
          value: '/attachments',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
  });

  test('a setting with nothing stored reads as its default', async () => {
    const { service } = serviceOver({});
    expect(await service.read()).toEqual({
      settings: {
        'validation.links': {
          value: 'on',
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'content.attachmentFolderPath': {
          value: './{{filename}}.assets',
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
  });

  test('a stored value its setting cannot use reads as the default, marked unusable, and leaves the other setting as stored', async () => {
    const { service } = serviceOver({
      'validation.links': 'loud',
      'content.attachmentFolderPath': '/attachments',
    });
    expect((await service.read()).settings).toEqual({
      'validation.links': {
        value: 'on',
        source: 'unusable',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'content.attachmentFolderPath': {
        value: '/attachments',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    });
  });

  test.each(['warning', 'error'])(
    'a broken links level of %s stored before the setting became on or off reads as on, chosen, and is not reported unusable',
    async (level) => {
      const { service, onUnusable, held } = serviceOver({ 'validation.links': level });
      expect((await service.read()).settings['validation.links']).toEqual({
        value: 'on',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
      expect(await service.value('validation.links')).toBe('on');
      expect(onUnusable).not.toHaveBeenCalled();
      expect(held()).toEqual({ kind: 'stored', values: { 'validation.links': level } });
    },
  );

  test("each entry says whether the caller may change it, as the caller's admission says", async () => {
    const { service } = serviceOver({ 'validation.links': 'off' });
    const viewer = await service.read((facts) =>
      brainSettingCapabilities({
        ...facts,
        kind: 'role',
        role: 'viewer',
        workspaceReadOnly: false,
      }),
    );
    expect(viewer.settings['validation.links'].capabilities.change).toEqual({
      allowed: false,
      reasons: ['insufficient_role'],
    });
    expect(viewer.settings['content.attachmentFolderPath'].capabilities.change).toEqual({
      allowed: false,
      reasons: ['insufficient_role'],
    });
    const editor = await service.read((facts) =>
      brainSettingCapabilities({
        ...facts,
        kind: 'role',
        role: 'editor',
        workspaceReadOnly: false,
      }),
    );
    expect(editor.settings['validation.links'].capabilities.change).toEqual({
      allowed: true,
      reasons: [],
    });
    expect(editor.settings['content.attachmentFolderPath'].capabilities.change).toEqual({
      allowed: true,
      reasons: [],
    });
  });

  test('a feature reading one setting by name always gets its value in effect', async () => {
    const { service } = serviceOver({
      'validation.links': 'off',
      'content.attachmentFolderPath': 'files/{{page}}',
    });
    expect(await service.value('validation.links')).toBe('off');
    expect(await service.value('content.attachmentFolderPath')).toBe('./{{filename}}.assets');
  });

  test("reports each stored value it cannot use by the setting's name alone, for the settings it read", async () => {
    const { service, onUnusable } = serviceOver({
      'validation.links': 'loud',
      'content.attachmentFolderPath': '../outside',
    });
    await service.value('validation.links');
    expect(onUnusable.mock.calls).toEqual([['validation.links']]);
    await service.read();
    expect(onUnusable.mock.calls).toEqual([
      ['validation.links'],
      ['validation.links'],
      ['content.attachmentFolderPath'],
    ]);
  });
});

describe("changing a brain's settings", () => {
  test('sets and resets in one change, and answers the settings as read after it', async () => {
    const { service, held } = serviceOver({ 'content.attachmentFolderPath': '/attachments' });
    const outcome = await service.change({
      set: { 'validation.links': 'off' },
      reset: ['content.attachmentFolderPath'],
    });
    expect(outcome).toEqual({
      kind: 'stored',
      answer: {
        settings: {
          'validation.links': {
            value: 'off',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'content.attachmentFolderPath': {
            value: './{{filename}}.assets',
            source: 'default',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      },
    });
    expect(held()).toEqual({ kind: 'stored', values: { 'validation.links': 'off' } });
  });

  test('stores a choice equal to the default, which then reads back as chosen until it is reset', async () => {
    const { service } = serviceOver({});
    expect(await service.change({ set: { 'validation.links': 'on' } })).toMatchObject({
      kind: 'stored',
    });
    expect((await service.read()).settings['validation.links']).toEqual({
      value: 'on',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    await service.change({ reset: ['validation.links'] });
    expect((await service.read()).settings['validation.links'].source).toBe('default');
  });

  test('a set replaces, and a reset removes, a stored value that could not be used', async () => {
    const { service, held } = serviceOver({
      'validation.links': 'loud',
      'content.attachmentFolderPath': 7,
    });
    await service.change({
      set: { 'validation.links': 'off' },
      reset: ['content.attachmentFolderPath'],
    });
    expect(held()).toEqual({ kind: 'stored', values: { 'validation.links': 'off' } });
    expect((await service.read()).settings).toEqual({
      'validation.links': {
        value: 'off',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'content.attachmentFolderPath': {
        value: './{{filename}}.assets',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    });
  });

  test('a change to one setting keeps a stored value the other setting cannot use, as it was', async () => {
    const { service, held } = serviceOver({ 'validation.links': ['not', 'a', 'level'] });
    await service.change({ set: { 'content.attachmentFolderPath': './' } });
    expect(held()).toEqual({
      kind: 'stored',
      values: {
        'validation.links': ['not', 'a', 'level'],
        'content.attachmentFolderPath': './',
      },
    });
    expect((await service.read()).settings['validation.links'].source).toBe('unusable');
  });

  test('setting a value a setting already has, or resetting one with nothing stored, succeeds and stores nothing', async () => {
    const holding = storeHolding({ kind: 'stored', values: { 'validation.links': 'off' } });
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store: holding.store });
    const outcome = await service.change({
      set: { 'validation.links': 'off' },
      reset: ['content.attachmentFolderPath'],
    });
    expect(outcome).toEqual({
      kind: 'unchanged',
      answer: {
        settings: {
          'validation.links': {
            value: 'off',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'content.attachmentFolderPath': {
            value: './{{filename}}.assets',
            source: 'default',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      },
    });
    expect(holding.held()).toEqual({ kind: 'stored', values: { 'validation.links': 'off' } });
  });

  test('a change with any part that differs from what is stored is stored, and answers the settings with that part', async () => {
    const { service, held } = serviceOver({ 'validation.links': 'off' });
    const outcome = await service.change({
      set: { 'validation.links': 'off', 'content.attachmentFolderPath': '/attachments' },
    });
    expect(outcome).toEqual({
      kind: 'stored',
      answer: {
        settings: {
          'validation.links': {
            value: 'off',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'content.attachmentFolderPath': {
            value: '/attachments',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      },
    });
    expect(held()).toEqual({
      kind: 'stored',
      values: { 'validation.links': 'off', 'content.attachmentFolderPath': '/attachments' },
    });
  });

  test.each(['warning', 'error'])(
    'a change that sets the retired broken links level %s is stored as on, which reads back as chosen',
    async (level) => {
      const { service, held } = serviceOver({ 'validation.links': 'off' });
      const outcome = await service.change({ set: { 'validation.links': level } });
      expect(outcome.kind).toBe('stored');
      expect(held()).toEqual({ kind: 'stored', values: { 'validation.links': 'on' } });
      expect((await service.read()).settings['validation.links']).toEqual({
        value: 'on',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
    },
  );

  test.each([
    ['names a setting this place does not serve in set', { set: { 'editor.wordWrap': true } }],
    ['names a setting this place does not serve in reset', { reset: ['editor.wordWrap'] }],
    ['gives a value the setting refuses', { set: { 'validation.links': 'loud' } }],
    ['names a setting twice', { reset: ['validation.links', 'validation.links'] }],
    [
      'names one setting in both set and reset',
      { set: { 'validation.links': 'off' }, reset: ['validation.links'] },
    ],
  ])('refuses the whole change, valid parts included, when it %s', async (_case, request) => {
    const before = { 'validation.links': 'off' };
    const { service, held } = serviceOver(before);
    const outcome = await service.change({
      ...request,
      set: { 'content.attachmentFolderPath': '/assets', ...('set' in request ? request.set : {}) },
    });
    expect(outcome.kind).toBe('invalid');
    expect(held()).toEqual({ kind: 'stored', values: before });
  });

  test('refuses a change that names nothing, without anything else in it', async () => {
    const { service, held } = serviceOver({});
    expect((await service.change({})).kind).toBe('invalid');
    expect((await service.change({ set: {}, reset: [] })).kind).toBe('invalid');
    expect(held()).toEqual({ kind: 'stored', values: {} });
  });

  test('names the setting whose value it refuses', async () => {
    const { service } = serviceOver({});
    const outcome = await service.change({ set: { 'content.attachmentFolderPath': '../outside' } });
    if (outcome.kind !== 'invalid') throw new Error(`expected a refusal, got ${outcome.kind}`);
    expect(outcome.issues.map((issue) => issue.path)).toContainEqual([
      'set',
      'content.attachmentFolderPath',
    ]);
  });

  test.each(REFUSED_ATTACHMENT_FOLDERS)(
    'an attachment folder with %s is refused by a change and reads as unusable when stored',
    async (_case, folder) => {
      const refusing = serviceOver({});
      const outcome = await refusing.service.change({
        set: { 'content.attachmentFolderPath': folder },
      });
      if (outcome.kind !== 'invalid') throw new Error(`expected a refusal, got ${outcome.kind}`);
      expect(outcome.issues.map((issue) => issue.path)).toContainEqual([
        'set',
        'content.attachmentFolderPath',
      ]);
      expect(refusing.held()).toEqual({ kind: 'stored', values: {} });
      const holding = serviceOver({ 'content.attachmentFolderPath': folder });
      expect((await holding.service.read()).settings['content.attachmentFolderPath']).toEqual({
        value: './{{filename}}.assets',
        source: 'unusable',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
    },
  );
});

describe('stored settings that cannot be read as a whole', () => {
  test('every setting reads as its default and cannot be changed, and the answer says why with the file and the place', async () => {
    const { store } = storeHolding({ kind: 'unreadable', unreadable: UNREADABLE });
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store });
    expect(await service.read()).toEqual({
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
      unreadable: UNREADABLE,
    });
    expect(await service.value('content.attachmentFolderPath')).toBe('./{{filename}}.assets');
  });

  test('reports the unreadable store once for each read and each value taken from it', async () => {
    const stored: StoredSettings = { kind: 'unreadable', unreadable: UNREADABLE, code: 'EACCES' };
    const { store } = storeHolding(stored);
    const onUnreadable = vi.fn<(found: StoredSettings) => void>();
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store, onUnreadable });
    await service.value('validation.links');
    expect(onUnreadable.mock.calls).toEqual([[stored]]);
    await service.read();
    expect(onUnreadable.mock.calls).toEqual([[stored], [stored]]);
  });

  test('a change is refused with the reason the store gives', async () => {
    const { store } = storeHolding({
      kind: 'unreadable',
      unreadable: UNREADABLE,
      code: 'EACCES',
    });
    const service = createSettingsService({ settings: BRAIN_SETTINGS, store });
    expect(await service.change({ set: { 'validation.links': 'off' } })).toEqual({
      kind: 'unreadable',
      unreadable: UNREADABLE,
    });
  });
});

describe("a setting's name written as one key", () => {
  function serviceOverMisplaced(values: StoredValues, misplaced: readonly string[]) {
    const holding = storeHolding({ kind: 'stored', values, misplaced });
    return {
      ...holding,
      service: createSettingsService({ settings: BRAIN_SETTINGS, store: holding.store }),
    };
  }

  test('reads as the default, marked misplaced, and leaves the other setting as stored', async () => {
    const { service } = serviceOverMisplaced({ 'content.attachmentFolderPath': '/attachments' }, [
      'validation.links',
    ]);
    expect(
      (
        await service.read((facts) =>
          brainSettingCapabilities({
            ...facts,
            kind: 'role',
            role: 'viewer',
            workspaceReadOnly: false,
          }),
        )
      ).settings,
    ).toEqual({
      'validation.links': {
        value: 'on',
        source: 'misplaced',
        capabilities: { change: { allowed: false, reasons: ['insufficient_role'] } },
      },
      'content.attachmentFolderPath': {
        value: '/attachments',
        source: 'chosen',
        capabilities: { change: { allowed: false, reasons: ['insufficient_role'] } },
      },
    });
    expect(await service.value('validation.links')).toBe('on');
  });

  test('a reset is a change: the store is told to reset the setting, and it then reads as nothing stored', async () => {
    const { service, told } = serviceOverMisplaced({}, ['validation.links']);
    const outcome = await service.change({ reset: ['validation.links'] });
    expect(told()).toEqual([{ set: {}, reset: ['validation.links'] }]);
    expect(outcome).toMatchObject({
      kind: 'stored',
      answer: { settings: { 'validation.links': { value: 'on', source: 'default' } } },
    });
  });

  test('a set tells the store to set the setting, which then reads as chosen', async () => {
    const { service, told } = serviceOverMisplaced({}, ['validation.links']);
    const outcome = await service.change({ set: { 'validation.links': 'on' } });
    expect(told()).toEqual([{ set: { 'validation.links': 'on' }, reset: [] }]);
    expect(outcome).toMatchObject({
      kind: 'stored',
      answer: { settings: { 'validation.links': { value: 'on', source: 'chosen' } } },
    });
  });

  test('a reset of another setting with nothing stored for it stores nothing and leaves the key written as one where it is', async () => {
    const { service, told, held } = serviceOverMisplaced({}, ['validation.links']);
    expect((await service.change({ reset: ['content.attachmentFolderPath'] })).kind).toBe(
      'unchanged',
    );
    expect(told()).toEqual([]);
    expect(held()).toEqual({ kind: 'stored', values: {}, misplaced: ['validation.links'] });
  });
});

describe('a Files tree sort order stored with its spelling from before snake_case', () => {
  const RENAMED = [
    ['filesFirst', 'files_first'],
    ['foldersNestsFiles', 'folders_nests_files'],
  ] as const;

  function deviceBrainServiceOver(values: Record<string, unknown>) {
    const holding = storeHolding({ kind: 'stored', values });
    const onUnusable = vi.fn<(name: string) => void>();
    return {
      ...holding,
      onUnusable,
      service: createSettingsService({
        settings: DEVICE_BRAIN_SETTINGS,
        store: holding.store,
        onUnusable,
      }),
    };
  }

  test.each(RENAMED)(
    '%s reads as %s, chosen, is not reported unusable, and stays stored as written',
    async (stored, current) => {
      const { service, onUnusable, held } = deviceBrainServiceOver({ 'files.sortOrder': stored });
      expect((await service.read()).settings['files.sortOrder']).toEqual({
        value: current,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
      expect(await service.value('files.sortOrder')).toBe(current);
      expect(onUnusable).not.toHaveBeenCalled();
      expect(held()).toEqual({ kind: 'stored', values: { 'files.sortOrder': stored } });
    },
  );

  test('a sort order with one spelling is stored as it is', async () => {
    const { service, held } = deviceBrainServiceOver({ 'files.sortOrder': 'default' });
    await service.change({ set: { 'files.sortOrder': 'modified' } });
    expect(held()).toEqual({ kind: 'stored', values: { 'files.sortOrder': 'modified' } });
  });

  test.each(RENAMED)(
    'a sort order stored as %s is stored as %s the next time it is set',
    async (stored, current) => {
      const { service, held } = deviceBrainServiceOver({ 'files.sortOrder': stored });
      expect(await service.change({ set: { 'files.sortOrder': current } })).toMatchObject({
        kind: 'stored',
        answer: { settings: { 'files.sortOrder': { value: current, source: 'chosen' } } },
      });
      expect(held()).toEqual({ kind: 'stored', values: { 'files.sortOrder': current } });
    },
  );

  test.each(RENAMED)('a change that sends %s is refused', async (sent) => {
    const { service, held } = deviceBrainServiceOver({ 'files.sortOrder': 'type' });
    expect((await service.change({ set: { 'files.sortOrder': sent } })).kind).toBe('invalid');
    expect(held()).toEqual({ kind: 'stored', values: { 'files.sortOrder': 'type' } });
  });

  test('a sort order no release has spelled still reads as the default, marked unusable', async () => {
    const { service, onUnusable } = deviceBrainServiceOver({ 'files.sortOrder': 'FilesFirst' });
    expect((await service.read()).settings['files.sortOrder']).toEqual({
      value: 'default',
      source: 'unusable',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(onUnusable).toHaveBeenCalledWith('files.sortOrder');
  });
});

describe('a value stored under the spelling an older version wrote', () => {
  const RENAMED = [
    defineSetting({
      name: 'shape.corners',
      per: ['device'],
      schema: z.enum(['rounded_off', 'square']),
      default: 'square',
      renamedFrom: { 'rounded-off': 'rounded_off' },
      description: 'How corners are drawn.',
    }),
  ] as const;

  function renamedOver(values: Record<string, unknown>) {
    const holding = storeHolding({ kind: 'stored', values });
    const onUnusable = vi.fn<(name: string) => void>();
    return {
      ...holding,
      onUnusable,
      service: createSettingsService({ settings: RENAMED, store: holding.store, onUnusable }),
    };
  }

  test('reads as the value it now spells, chosen, not as the default', async () => {
    const { service, onUnusable } = renamedOver({ 'shape.corners': 'rounded-off' });
    expect((await service.read()).settings['shape.corners']).toEqual({
      value: 'rounded_off',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(await service.value('shape.corners')).toBe('rounded_off');
    expect(onUnusable).not.toHaveBeenCalled();
  });

  test('choosing the value already stored in the old spelling stores it in the new one', async () => {
    const { service, told } = renamedOver({ 'shape.corners': 'rounded-off' });
    expect((await service.change({ set: { 'shape.corners': 'rounded_off' } })).kind).toBe('stored');
    expect(told()).toEqual([{ set: { 'shape.corners': 'rounded_off' }, reset: [] }]);
  });

  test('a stored record migrates only the settings that declare the spelling it holds, and is kept as it is when none does', () => {
    const stored = { 'shape.corners': 'rounded-off', other: 'rounded-off' };
    expect(currentSettingValues(RENAMED, stored)).toEqual({
      'shape.corners': 'rounded_off',
      other: 'rounded-off',
    });
    const current = { 'shape.corners': 'square' };
    expect(currentSettingValues(RENAMED, current)).toBe(current);
  });

  test('a value with no old spelling is stored as sent', async () => {
    const { service, told } = renamedOver({});
    await service.change({ set: { 'shape.corners': 'square' } });
    expect(told()).toEqual([{ set: { 'shape.corners': 'square' }, reset: [] }]);
  });

  test('a value that is neither spelling still reads as the default, marked unusable', async () => {
    const { service, onUnusable } = renamedOver({ 'shape.corners': 'rounded off' });
    expect((await service.read()).settings['shape.corners']).toEqual({
      value: 'square',
      source: 'unusable',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(onUnusable).toHaveBeenCalledWith('shape.corners');
  });
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
  LOCAL_ENDPOINT_EVENT_TYPES,
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalMySettingsSchema,
} from '@inkeep/openknowledge-core/local-api';
import { brainKey, DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import {
  accountSettingsCopyPath,
  type BackgroundHostPaths,
  backgroundHostPaths,
  readSettingsAtStart,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_SETTINGS,
  BRAIN_SETTINGS,
  createSettingsService,
  DEVICE_BRAIN_SETTINGS,
  DEVICE_SETTINGS,
} from '@inkeep/openknowledge-core/settings';
import { brainSettingsFileStore, settingsFileStore } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  SAVED_THEME_DIRECTORY_ENTRY_CAP,
  savedThemesDir,
} from '../../../../server/src/saved-themes-store.ts';
import { createDeviceBrainSettings } from './device-brain-settings.ts';
import {
  BRAIN_SETTING,
  brainSettingsRequest,
  CLOUD_KEY,
  DEVICE_SETTING,
  deviceRequest,
  LOCAL_KEY,
} from './device-settings.test-helper.ts';
import { createDeviceSettings } from './device-settings.ts';
import {
  type LocalEndpoint,
  type LocalEndpointLogEvent,
  MY_SETTINGS_CHANGE_BODY_BYTES,
  startLocalEndpoint,
} from './local-endpoint.ts';
import {
  changeMySettings,
  mySettingsOf,
  openSettingsStream,
  readMySettings,
  type SettingsStream,
} from './me-settings.test-helper.ts';
import { createThisComputersSettings, type ThisComputersSettings } from './me-settings.ts';
import { openPageSession, type PageSession } from './page-stand-in.test-helper.ts';
import {
  expectTheFamilysThemeAnswers,
  expectThemePages,
  savedThemesThroughTheEndpoint,
  THIS_COMPUTERS_THEME_RECORDS,
  themeInput,
  themeScheme,
} from './saved-themes-scenarios.test-helper.ts';

const SETTINGS_FILE = 'settings.yml';

let home: string;
let paths: BackgroundHostPaths;
let settingsPath: string;
let thisComputers: ThisComputersSettings;
let endpoint: LocalEndpoint;
let events: LocalEndpointLogEvent[];
let sessions: PageSession[];
let streams: SettingsStream[];

beforeEach(async () => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-me-settings-')));
  paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.stateRoot, { recursive: true, mode: 0o700 });
  settingsPath = join(paths.stateRoot, SETTINGS_FILE);
  events = [];
  sessions = [];
  streams = [];
  let started: LocalEndpoint | undefined;
  const changed = () => started?.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.settingsChanged);
  const store = settingsFileStore(thisComputersSettingsFile(paths));
  thisComputers = createThisComputersSettings({
    store,
    paths,
    changed,
    event: (fields) => events.push(fields),
  });
  started = await startLocalEndpoint({
    event: (fields) => events.push(fields),
    listBrains: async () => [],
    deviceSettings: createDeviceSettings({ settings: [DEVICE_SETTING], store, changed }),
    deviceBrainSettings: createDeviceBrainSettings({
      settings: [BRAIN_SETTING],
      file: thisComputersSettingsFile(paths),
      changed,
    }),
    mySettings: thisComputers,
  });
  endpoint = started;
});

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.socket.terminate();
  for (const session of sessions.splice(0)) await session.close();
  await endpoint.close();
  thisComputers.close();
  rmSync(home, { recursive: true, force: true });
});

async function page(): Promise<PageSession> {
  const session = await openPageSession(endpoint.value);
  sessions.push(session);
  return session;
}

async function stream(): Promise<SettingsStream> {
  const opened = await openSettingsStream(endpoint.value);
  streams.push(opened);
  return opened;
}

const defaultOf = (name: string): unknown =>
  ACCOUNT_SETTINGS.find((entry) => entry.name === name)?.default;

const allDefaults = (readable: boolean) =>
  Object.fromEntries(
    ACCOUNT_SETTINGS.map((entry) => [
      entry.name,
      {
        value: entry.default,
        source: readable ? 'default' : 'unreadable',
        capabilities: {
          change: { allowed: readable, reasons: readable ? [] : ['settings_unreadable'] },
        },
      },
    ]),
  );

describe('your settings on this computer, with nobody signed in and no Cloud part', () => {
  test('a read answers this computer’s own settings from settings.yml at the root of the product’s home', async () => {
    writeFileSync(settingsPath, 'appearance:\n  theme: dark\neditor:\n  wordWrap: false\n');

    const answer = await readMySettings(await page());

    expect(answer.status).toBe(200);
    expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(LocalMySettingsSchema.parse(answer.json)).toEqual({
      settings: {
        ...allDefaults(true),
        'appearance.theme': {
          value: 'dark',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'editor.wordWrap': {
          value: false,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
      savedThemesInUse: [],
    });
  });

  test('a value in settings.yml its setting cannot use reads as that setting’s default with the source unusable, beside the values it can use', async () => {
    writeFileSync(settingsPath, 'appearance:\n  theme: purple\neditor:\n  wordWrap: false\n');

    const answer = await readMySettings(await page());

    expect(answer.status).toBe(200);
    expect(LocalMySettingsSchema.parse(answer.json)).toEqual({
      settings: {
        ...allDefaults(true),
        'appearance.theme': {
          value: defaultOf('appearance.theme'),
          source: 'unusable',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'editor.wordWrap': {
          value: false,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
      savedThemesInUse: [],
    });
  });

  test('agent defaults are explicit on reads and writes but stay absent from the file', async () => {
    const window = await page();
    const chats = { sample: { mode: 'plan' }, second: { configOptions: { a: true } } };
    const change = await changeMySettings(
      window,
      JSON.stringify({ set: { 'agents.newChats': chats } }),
    );
    for (const answer of [change, await readMySettings(window)]) {
      expect(answer.status).toBe(200);
      expect(answer.json).toMatchObject({
        settings: {
          'agents.newChats': {
            value: {
              sample: expect.objectContaining({
                mode: 'plan',
                contextWindow: null,
                configOptions: {},
              }),
              second: expect.objectContaining({
                mode: null,
                contextWindow: null,
                configOptions: { a: true },
              }),
            },
          },
        },
        savedThemesInUse: [],
      });
    }
    expect(parseYaml(readFileSync(settingsPath, 'utf8')).agents.newChats).toEqual(chats);
  });

  test('a change applies to the file, keeps what it did not name, comments and names the list does not know included, and answers the settings as read after it', async () => {
    writeFileSync(
      settingsPath,
      '# my own note\nappearance:\n  theme: dark # kept dark on purpose\n  language: es\nlater:\n  setting: true\n',
    );
    const window = await page();

    const answer = await changeMySettings(
      window,
      JSON.stringify({ set: { 'editor.previewTabs': false }, reset: ['appearance.theme'] }),
    );

    expect(answer.status).toBe(200);
    expect(LocalMySettingsSchema.parse(answer.json).settings).toMatchObject({
      'appearance.theme': {
        value: defaultOf('appearance.theme'),
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'appearance.language': {
        value: 'es',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'editor.previewTabs': {
        value: false,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    });
    const text = readFileSync(settingsPath, 'utf8');
    expect(text).toContain('# my own note');
    expect(text).toContain('language: es');
    expect(text).toMatch(/later:\n {2}setting: true/);
    expect(text).toMatch(/editor:\n {2}previewTabs: false/);
    expect(text).not.toContain('theme:');
    expect((await mySettingsOf(window)).settings['editor.previewTabs']).toEqual({
      value: false,
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
  });

  test.each([
    ['names a setting kept for a brain', JSON.stringify({ set: { 'validation.links': 'off' } })],
    ['gives a value the setting refuses', JSON.stringify({ set: { 'appearance.theme': 'sepia' } })],
    ['names no setting', JSON.stringify({})],
    ['has no body', ''],
    ['is not JSON', '{"set":'],
    [
      'is larger than any change',
      `${JSON.stringify({ set: { 'appearance.theme': 'dark' } })}${' '.repeat(70_000)}`,
    ],
  ])(
    'a request that %s answers 400 from the endpoint and leaves the file byte for byte',
    async (_case, body) => {
      const before = '# untouched\nappearance:\n  theme: light\n';
      writeFileSync(settingsPath, before);

      const answer = await changeMySettings(await page(), body);

      expect(answer.status).toBe(400);
      expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
      expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
      expect(answer.json).toMatchObject({ code: 'BAD_REQUEST' });
      expect(readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  test('personal settings name the alias that prevents changing a chosen value', async () => {
    writeFileSync(settingsPath, 'palette: &palette { theme: dark }\nappearance: *palette\n');
    const read = await mySettingsOf(await page());
    expect(read.settings['appearance.theme']).toMatchObject({
      value: 'dark',
      source: 'chosen',
      capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      problem: { file: settingsPath, line: 2, column: 1 },
    });
  });

  test('a file that cannot be parsed reads as defaults, none changeable, naming the file as the personal settings file; a change is refused and the file stays byte for byte', async () => {
    const broken = 'appearance:\n  theme: [dark\n';
    writeFileSync(settingsPath, broken);
    const window = await page();

    const read = await mySettingsOf(window);
    const change = await changeMySettings(
      window,
      JSON.stringify({ set: { 'appearance.theme': 'light' } }),
    );

    expect(read.settings).toEqual(allDefaults(false));
    expect(read.unreadable?.file).toBe(settingsPath);
    expect(read.unreadable?.message).toMatch(/^The personal settings file .* is not valid YAML/);
    expect(change.status).toBe(409);
    expect(change.json).toMatchObject({
      code: 'SETTINGS_UNREADABLE',
    });
    expect(change.json).toEqual({
      code: 'SETTINGS_UNREADABLE',
      message: read.unreadable?.message,
      data: {
        location: { file: settingsPath, line: 3, column: 1 },
        reasons: ['settings_unreadable'],
      },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(broken);
  });

  test('settings is sent after a change, and a read made when it arrives shows the change', async () => {
    const window = await page();
    const heard = (await stream()).next();

    await changeMySettings(window, JSON.stringify({ set: { 'appearance.language': 'fr' } }));
    await heard;

    expect((await mySettingsOf(window)).settings['appearance.language']).toEqual({
      value: 'fr',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
  });

  test.each([
    ['written in place', (text: string) => writeFileSync(settingsPath, text)],
    [
      'replaced by a rename',
      (text: string) => {
        const aside = `${settingsPath}.editor-swap`;
        writeFileSync(aside, text);
        renameSync(aside, settingsPath);
      },
    ],
  ])(
    'a hand edit %s sends settings, and a read made when it arrives shows it',
    async (_how, edit) => {
      writeFileSync(settingsPath, 'appearance:\n  theme: dark\n');
      const window = await page();
      expect((await mySettingsOf(window)).settings['appearance.theme']?.value).toBe('dark');
      const heard = (await stream()).next();

      edit(
        `appearance:\n  theme: light\nbrains:\n  ${LOCAL_KEY}: { example: { enabled: true } }\n`,
      );
      await heard;

      expect(await brainSettingsRequest(window, LOCAL_KEY)).toMatchObject({
        status: 200,
        json: { settings: { [BRAIN_SETTING.name]: { value: true, source: 'chosen' } } },
      });
      expect((await mySettingsOf(window)).settings['appearance.theme']).toEqual({
        value: 'light',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
    },
  );
});

test('startup reads device values from the file alongside the account copy and reports file-wide failure', async () => {
  const names = ['appearance.theme', 'spelling.checkWhileTyping', 'spelling.languages'] as const;
  const missing = readSettingsAtStart(paths, names);
  expect(missing.device.unreadable).toBeUndefined();
  expect(missing.device.settings['spelling.checkWhileTyping']).toEqual({
    value: true,
    source: 'default',
    capabilities: { change: { allowed: true, reasons: [] } },
  });
  const device = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  expect(
    (
      await device.change({
        set: {
          'spelling.checkWhileTyping': false,
          'spelling.languages': ['vi', 'en-US'],
        },
      })
    ).kind,
  ).toBe('stored');
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    accountSettingsCopyPath(paths),
    JSON.stringify({
      accountId: 'usr_startupreader',
      readAt: '2026-11-17T09:30:00.000Z',
      answer: {
        settings: {
          'appearance.theme': {
            value: 'dark',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'spelling.checkWhileTyping': {
            value: true,
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'spelling.languages': {
            value: ['de'],
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      },
    }),
  );
  const spelling = { 'spelling.checkWhileTyping': false, 'spelling.languages': ['vi', 'en-US'] };
  expect(readSettingsAtStart(paths, names).values).toEqual({
    'appearance.theme': 'dark',
    ...spelling,
  });
  rmSync(accountSettingsCopyPath(paths));
  expect(readSettingsAtStart(paths, names).values).toEqual({
    'appearance.theme': 'system',
    ...spelling,
  });
  writeFileSync(settingsPath, 'spelling: [');
  expect(readSettingsAtStart(paths, names).device.unreadable?.file).toBe(settingsPath);
});

describe('the Windows terminal shell on this computer', () => {
  const NAME = 'terminal.windowsShell';
  const thisComputersShell = () =>
    createDeviceSettings({
      settings: DEVICE_SETTINGS,
      store: settingsFileStore(thisComputersSettingsFile(paths)),
      changed() {},
    });

  test('a chosen shell is kept in settings.yml and read back, by the start-up read too', async () => {
    expect((await thisComputersShell().change({ set: { [NAME]: 'git_bash' } })).kind).toBe(
      'stored',
    );
    expect(parseYaml(readFileSync(settingsPath, 'utf8'))).toEqual({
      terminal: { windowsShell: 'git_bash' },
    });
    expect((await thisComputersShell().read()).settings[NAME]).toEqual({
      value: 'git_bash',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    const atStart = readSettingsAtStart(paths, [NAME]);
    expect(atStart.values).toEqual({ [NAME]: 'git_bash' });
    expect(atStart.problems).toEqual([]);
  });

  test.each([
    ['git-bash', 'git_bash'],
    ['windows-powershell', 'windows_powershell'],
  ])(
    'a settings.yml holding %s, the spelling every release reads, reads back as %s',
    async (written, current) => {
      writeFileSync(settingsPath, `terminal:\n  windowsShell: ${written}\n`);
      expect((await thisComputersShell().read()).settings[NAME]).toEqual({
        value: current,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      });
      const atStart = readSettingsAtStart(paths, [NAME]);
      expect(atStart.values).toEqual({ [NAME]: current });
      expect(atStart.problems).toEqual([]);
    },
  );

  test('a change naming a program path is refused and the stored shell stays', async () => {
    const device = thisComputersShell();
    expect((await device.change({ set: { [NAME]: 'cmd' } })).kind).toBe('stored');
    const before = readFileSync(settingsPath, 'utf8');
    expect((await device.change({ set: { [NAME]: 'C:\\Tools\\fish.exe' } })).kind).toBe('invalid');
    expect(readFileSync(settingsPath, 'utf8')).toBe(before);
    expect((await device.read()).settings[NAME]).toMatchObject({ value: 'cmd', source: 'chosen' });
    expect(readSettingsAtStart(paths, [NAME]).values).toEqual({ [NAME]: 'cmd' });
  });

  test('a program path written into settings.yml by hand reads as automatic, reported unusable', async () => {
    writeFileSync(settingsPath, 'terminal:\n  windowsShell: C:\\Tools\\fish.exe\n');
    expect((await thisComputersShell().read()).settings[NAME]).toMatchObject({
      value: 'automatic',
      source: 'unusable',
    });
    const atStart = readSettingsAtStart(paths, [NAME]);
    expect(atStart.values).toEqual({ [NAME]: 'automatic' });
    expect(atStart.problems).toEqual([`${settingsPath}: ${NAME} has an invalid value`]);
  });

  test('a brain folder that names a terminal shell neither sets nor changes this computer’s shell', async () => {
    const folder = join(home, 'brain');
    const brainConfig = 'terminal:\n  shell: C:\\Git\\bin\\bash.exe\n  windowsShell: git-bash\n';
    const committed = join(folder, '.openknowledge', 'config.yml');
    const local = join(folder, '.openknowledge', 'local', 'config.yml');
    mkdirSync(join(folder, '.openknowledge', 'local'), { recursive: true });
    writeFileSync(committed, brainConfig);
    writeFileSync(local, brainConfig);
    const brain = createSettingsService({
      settings: BRAIN_SETTINGS,
      store: brainSettingsFileStore(folder),
    });
    expect(Object.keys((await brain.read()).settings)).not.toContain(NAME);
    expect((await brain.change({ set: { [NAME]: 'git_bash' } })).kind).toBe('invalid');
    expect((await thisComputersShell().read()).settings[NAME]).toEqual({
      value: 'automatic',
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(readSettingsAtStart(paths, [NAME]).values).toEqual({ [NAME]: 'automatic' });
    expect((await thisComputersShell().change({ set: { [NAME]: 'cmd' } })).kind).toBe('stored');
    expect(readSettingsAtStart(paths, [NAME]).values).toEqual({ [NAME]: 'cmd' });
    expect([readFileSync(committed, 'utf8'), readFileSync(local, 'utf8')]).toEqual([
      brainConfig,
      brainConfig,
    ]);
  });
});

describe('the start-up read, with no copy of an account’s settings', () => {
  test('answers this computer’s own values as the family wrote them', async () => {
    await changeMySettings(
      await page(),
      JSON.stringify({ set: { 'appearance.theme': 'dark', 'appearance.language': 'ko' } }),
    );

    expect(readSettingsAtStart(paths, ['appearance.theme', 'appearance.language']).values).toEqual({
      'appearance.theme': 'dark',
      'appearance.language': 'ko',
    });
  });

  test('reads a copy of an account’s settings that cannot be decoded as not there, and answers this computer’s own values', async () => {
    writeFileSync(settingsPath, 'appearance:\n  theme: dark\n');
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(accountSettingsCopyPath(paths), '{"accountId":');

    expect(readSettingsAtStart(paths, ['appearance.theme']).values).toEqual({
      'appearance.theme': 'dark',
    });
  });

  test('answers the defaults for a file that cannot be parsed, and for a value it cannot use', async () => {
    writeFileSync(settingsPath, 'appearance:\n  theme: sepia\n  language: [ko\n');
    expect(readSettingsAtStart(paths, ['appearance.theme']).values).toEqual({
      'appearance.theme': defaultOf('appearance.theme'),
    });
    writeFileSync(settingsPath, 'appearance:\n  theme: sepia\n  language: ko\n');
    expect(readSettingsAtStart(paths, ['appearance.theme', 'appearance.language']).values).toEqual({
      'appearance.theme': defaultOf('appearance.theme'),
      'appearance.language': 'ko',
    });
  });
});

describe('the start-up read with a copy of an account’s settings', () => {
  test('answers the copy’s values, and the default for a setting the copy does not hold, never this computer’s', () => {
    writeFileSync(settingsPath, 'appearance:\n  theme: light\n  language: ko\n');
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      accountSettingsCopyPath(paths),
      JSON.stringify({
        accountId: 'usr_startupreader',
        readAt: '2026-11-17T09:30:00.000Z',
        answer: {
          settings: {
            'appearance.theme': {
              value: 'dark',
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        },
      }),
    );

    expect(readSettingsAtStart(paths, ['appearance.theme', 'appearance.language']).values).toEqual({
      'appearance.theme': 'dark',
      'appearance.language': defaultOf('appearance.language'),
    });
  });
});

describe('when the watch on this computer’s file could not start', () => {
  test('a change through the endpoint still sends settings, and the failure is logged', async () => {
    const unwatchedPaths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, join(home, 'not-made-yet'));
    const seen: LocalEndpointLogEvent[] = [];
    let own: LocalEndpoint | undefined;
    const store = settingsFileStore(thisComputersSettingsFile(unwatchedPaths));
    const changed = () => own?.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.settingsChanged);
    const unwatched = createThisComputersSettings({
      store,
      paths: unwatchedPaths,
      changed,
      event: (fields) => seen.push(fields),
    });
    let session: PageSession | undefined;
    let opened: SettingsStream | undefined;
    try {
      own = await startLocalEndpoint({
        event: () => undefined,
        listBrains: async () => [],
        deviceSettings: createDeviceSettings({ settings: [DEVICE_SETTING], store, changed }),
        deviceBrainSettings: createDeviceBrainSettings({
          settings: [BRAIN_SETTING],
          file: thisComputersSettingsFile(unwatchedPaths),
          changed,
        }),
        mySettings: unwatched,
      });
      session = await openPageSession(own.value);
      opened = await openSettingsStream(own.value);
      const heard = opened.next();

      const answer = await changeMySettings(
        session,
        JSON.stringify({ set: { 'appearance.theme': 'dark' } }),
      );
      await heard;

      expect(answer.status).toBe(200);
      expect(seen).toContainEqual({
        event: 'local-endpoint.settings-unwatched',
        failure: 'ENOENT',
      });
      const deviceHeard = opened.next();
      expect((await deviceRequest(session, { set: { [DEVICE_SETTING.name]: true } })).status).toBe(
        200,
      );
      await deviceHeard;
      await Promise.all([
        opened.next(),
        brainSettingsRequest(session, LOCAL_KEY, { set: { [BRAIN_SETTING.name]: true } }).then(
          (answer) => expect(answer.status).toBe(200),
        ),
      ]);
    } finally {
      opened?.socket.terminate();
      await session?.close();
      await own?.close();
      unwatched.close();
    }
  });
});

describe('your custom themes on this computer, with nobody signed in and no Cloud part', () => {
  const themesDir = () => savedThemesDir(home);

  test('the theme operations act on the themes folder under the home the process was given and answer the family’s own answers', async () => {
    await expectTheFamilysThemeAnswers(
      savedThemesThroughTheEndpoint(await page()),
      THIS_COMPUTERS_THEME_RECORDS,
    );

    const created = await savedThemesThroughTheEndpoint(await page()).create(
      themeInput('Kept Here'),
    );

    expect(created.status).toBe(201);
    expect(readdirSync(themesDir())).toEqual(['kept-here.yaml']);
  });

  test('with no themes folder the list is empty, and a create makes the folder', async () => {
    const themes = savedThemesThroughTheEndpoint(await page());

    expect(await themes.list()).toMatchObject({
      status: 200,
      json: { items: [], unusable: [], nextCursor: null },
    });
    expect((await themes.create(themeInput('First Light'))).status).toBe(201);
    expect(readdirSync(themesDir())).toEqual(['first-light.yaml']);
  });

  test('a conditional theme replacement or delete returns the current etag on a header mismatch', async () => {
    const window = await page();
    const themes = savedThemesThroughTheEndpoint(window);
    const created = await themes.create(themeInput('Harbour'));
    const { id, etag } = created.json as { id: string; etag: string };
    const remove = (condition: string) =>
      window.request({
        method: 'DELETE',
        path: `/v1/local/me/settings/themes/${id}?ifMatch=${encodeURIComponent(etag)}`,
        headers: { 'if-match': condition },
      });
    const update = (ifMatch: string) =>
      window.request({
        method: 'PUT',
        path: `/v1/local/me/settings/themes/${id}`,
        headers: { 'if-match': '"stale"', 'content-type': 'application/json' },
        body: JSON.stringify({ schemaVersion: 1, ifMatch, scheme: themeScheme('Changed') }),
      });
    for (const answer of [await update(etag), await update('"old"'), await remove('"stale"')]) {
      expect(answer.status).toBe(412);
      expect(JSON.parse(answer.body)).toMatchObject({
        code: 'PRECONDITION_FAILED',
        data: { etag, type: 'urn:openknowledge:error:precondition-failed' },
      });
    }
    expect((await remove(`"old", ${etag}`)).status).toBe(200);
    expect((await remove('"stale"')).status).toBe(404);
  });

  test('each refusal of the themes folder answers with the family’s status and envelope', async () => {
    mkdirSync(themesDir(), { recursive: true });
    writeFileSync(join(themesDir(), 'broken.yaml'), 'name: [unclosed\n');
    const themes = savedThemesThroughTheEndpoint(await page());
    const created = await themes.create(themeInput('Harbour'));
    const harbour = created.json as { id: string; etag: string };
    const fromTheEndpoint = async (method: string, path: string, body?: unknown) => {
      const answer = await (await page()).request({
        method,
        path: `/v1/local${path.slice('/v1'.length)}`,
        ...(body === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const { message: _message, ...json } = JSON.parse(answer.body);
      return {
        status: answer.status,
        retryAfter: answer.headers['retry-after'] ?? null,
        json,
      };
    };
    const stale = '"stale"';
    const cases: [string, string, unknown][] = [
      ['GET', '/v1/me/settings/themes', undefined],
      ['POST', '/v1/me/settings/themes', themeInput('Harbour')],
      [
        'PUT',
        `/v1/me/settings/themes/${harbour.id}`,
        { schemaVersion: 1, ifMatch: stale, scheme: themeScheme('Harbour 2') },
      ],
      [
        'DELETE',
        `/v1/me/settings/themes/${harbour.id}?ifMatch=${encodeURIComponent(stale)}`,
        undefined,
      ],
      [
        'DELETE',
        `/v1/me/settings/themes/saved-nowhere?ifMatch=${encodeURIComponent(stale)}`,
        undefined,
      ],
      [
        'PUT',
        '/v1/me/settings/themes/saved-broken',
        { schemaVersion: 1, ifMatch: stale, scheme: themeScheme('Broken') },
      ],
    ];

    const endpointAnswers = [];
    for (const [method, path, body] of cases) {
      endpointAnswers.push(await fromTheEndpoint(method, path, body));
    }

    expect(endpointAnswers).toEqual([
      {
        status: 200,
        retryAfter: null,
        json: {
          items: [created.json],
          unusable: [{ id: 'saved-broken', reason: 'invalid', createdAt: null }],
          nextCursor: null,
        },
      },
      {
        status: 409,
        retryAfter: null,
        json: { code: 'NAME_TAKEN' },
      },
      ...[412, 412].map((status) => ({
        status,
        retryAfter: null,
        json: {
          code: 'PRECONDITION_FAILED',
          data: {
            etag: harbour.etag,
            type: 'urn:openknowledge:error:precondition-failed',
          },
        },
      })),
      {
        status: 404,
        retryAfter: null,
        json: {
          code: 'NOT_FOUND',
          data: { type: 'urn:openknowledge:error:not-found' },
        },
      },
      {
        status: 409,
        retryAfter: null,
        json: { code: 'SETTINGS_UNREADABLE' },
      },
    ]);
  });

  test('a single theme read answers that theme’s row of the list, 409 for a theme the list names unusable, 404 for one it does not hold and 400 for an ID no theme can have', async () => {
    mkdirSync(themesDir(), { recursive: true });
    writeFileSync(join(themesDir(), 'broken.yaml'), 'name: [unclosed\n');
    const themes = savedThemesThroughTheEndpoint(await page());
    await themes.create(themeInput('Harbour'));
    await themes.create(themeInput('Lighthouse'));
    const listed = THIS_COMPUTERS_THEME_RECORDS.list.parse((await themes.list()).json);

    const reads = [];
    for (const { id } of listed.items) reads.push(await themes.get(id));
    const refusals = [];
    for (const themeId of ['saved-broken', 'saved-nowhere', 'not-a-theme-id']) {
      const { status, state, json } = await themes.get(themeId);
      const { code, data } = json as { code: string; data?: unknown };
      refusals.push({ status, state, code, data });
    }

    expect(listed.items.map(({ id }) => id).sort()).toEqual(['saved-harbour', 'saved-lighthouse']);
    expect(listed.unusable).toEqual([{ id: 'saved-broken', reason: 'invalid', createdAt: null }]);
    expect(reads).toEqual(
      listed.items.map((item) => ({ status: 200, state: undefined, json: item })),
    );
    expect(refusals).toEqual([
      {
        status: 409,
        state: undefined,
        code: 'SETTINGS_UNREADABLE',
        data: undefined,
      },
      {
        status: 404,
        state: undefined,
        code: 'NOT_FOUND',
        data: { type: 'urn:openknowledge:error:not-found' },
      },
      {
        status: 400,
        state: undefined,
        code: 'BAD_REQUEST',
        data: expect.objectContaining({
          issues: [expect.objectContaining({ path: ['themeId'] })],
        }),
      },
    ]);
  });

  test('pages through the themes folder by ID descending, and a theme past the first page reads back by its ID as the create answered it', async () => {
    mkdirSync(themesDir(), { recursive: true });
    const stored = Array.from({ length: 120 }, (_, index) => String(index).padStart(4, '0'));
    for (const index of stored)
      writeFileSync(
        join(themesDir(), `stored-${index}.yaml`),
        JSON.stringify(themeScheme(`Stored ${index}`)),
      );
    const themes = savedThemesThroughTheEndpoint(await page());

    const created = await themes.create(themeInput('Aardvark'));
    const firstPage = THIS_COMPUTERS_THEME_RECORDS.list.parse((await themes.list()).json);
    const read = await themes.get('saved-aardvark');

    expect(created.status).toBe(201);
    expect(firstPage.items).toHaveLength(50);
    expect(firstPage.items.some(({ id }) => id === 'saved-aardvark')).toBe(false);
    expect(read).toEqual({ status: 200, state: undefined, json: created.json });
    await expectThemePages(themes, THIS_COMPUTERS_THEME_RECORDS, [
      ...stored.map((index) => `saved-stored-${index}`).reverse(),
      'saved-aardvark',
    ]);
  });

  test('includeTotalCount counts exactly the usable themes a full cursor walk lists, on every page and with two limits, leaving out a stored theme that cannot be used', async () => {
    mkdirSync(themesDir(), { recursive: true });
    for (const name of ['Amber', 'Birch', 'Cedar', 'Dune', 'Ember'])
      writeFileSync(
        join(themesDir(), `${name.toLowerCase()}.yaml`),
        JSON.stringify(themeScheme(name)),
      );
    writeFileSync(join(themesDir(), 'broken.yaml'), 'name: [unclosed\n');
    const themes = savedThemesThroughTheEndpoint(await page());
    const walk = async (query: Readonly<Record<string, string>>) => {
      const pages = [];
      let cursor: string | undefined;
      do {
        const answer = await themes.list({ ...query, ...(cursor === undefined ? {} : { cursor }) });
        expect(answer.status).toBe(200);
        const listed = THIS_COMPUTERS_THEME_RECORDS.list.parse(answer.json);
        pages.push(listed);
        cursor = listed.nextCursor ?? undefined;
      } while (cursor !== undefined);
      return pages;
    };

    for (const limit of ['2', '3']) {
      const pages = await walk({ limit, includeTotalCount: 'true' });
      const walked = pages.flatMap((listed) => listed.items.map(({ id }) => id));
      expect(walked).toEqual([
        'saved-ember',
        'saved-dune',
        'saved-cedar',
        'saved-birch',
        'saved-amber',
      ]);
      expect(pages.flatMap((listed) => listed.unusable.map(({ id }) => id))).toEqual([
        'saved-broken',
      ]);
      expect(pages.map((listed) => listed.totalCount)).toEqual(pages.map(() => walked.length));
    }
    for (const query of [{ limit: '2' }, { limit: '2', includeTotalCount: 'false' }])
      for (const listed of await walk(query)) expect(listed).not.toHaveProperty('totalCount');
  });

  test('a themes folder holding too many files to list answers 503 for the list', async () => {
    mkdirSync(themesDir(), { recursive: true });
    for (let index = 0; index <= SAVED_THEME_DIRECTORY_ENTRY_CAP; index += 1) {
      writeFileSync(join(themesDir(), `note-${index}.txt`), '');
    }

    const listed = await savedThemesThroughTheEndpoint(await page()).list();

    expect(listed).toMatchObject({
      status: 503,
      state: undefined,
      json: { code: 'SERVICE_UNAVAILABLE' },
    });
  });

  test('a themes folder holding too many files to find a theme answers 503 for a single read, not 404', async () => {
    mkdirSync(themesDir(), { recursive: true });
    for (let index = 0; index <= SAVED_THEME_DIRECTORY_ENTRY_CAP; index += 1) {
      writeFileSync(join(themesDir(), `note-${index}.txt`), '');
    }

    const read = await savedThemesThroughTheEndpoint(await page()).get('saved-nowhere');

    expect(read).toMatchObject({
      status: 503,
      state: undefined,
      json: { code: 'SERVICE_UNAVAILABLE' },
    });
  });

  test('a themes folder that cannot be read answers the family’s 503 with no retry hint or endpoint state', async () => {
    mkdirSync(join(themesDir(), '..'), { recursive: true });
    writeFileSync(themesDir(), 'not a folder');

    const listed = await (await page()).request({ path: '/v1/local/me/settings/themes' });
    const read = await (await page()).request({
      path: '/v1/local/me/settings/themes/saved-harbour',
    });

    for (const answer of [listed, read]) {
      expect(answer.status).toBe(503);
      expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
      expect(answer.headers['retry-after']).toBeUndefined();
      const { message: _message, ...refusal } = JSON.parse(answer.body);
      expect(refusal).toEqual({
        code: 'SERVICE_UNAVAILABLE',
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      });
    }
    expect((await readMySettings(await page())).status).toBe(200);
  });

  test('a request that is not a valid request of the family answers 400 before anything is written', async () => {
    const window = await page();
    const send = (method: string, path: string, body: string) =>
      window.request({ method, path, headers: { 'content-type': 'application/json' }, body });
    const ifMatch = '"stale"';

    const answers = [
      await send('POST', '/v1/local/me/settings/themes', '{"schemaVersion":'),
      await send('POST', '/v1/local/me/settings/themes', JSON.stringify({ name: 'No scheme' })),
      await send(
        'POST',
        '/v1/local/me/settings/themes',
        JSON.stringify({ ...themeInput('Ocean'), name: '\u0085' }),
      ),
      await send(
        'POST',
        '/v1/local/me/settings/themes',
        `${JSON.stringify(themeInput('Big'))}${' '.repeat(MY_SETTINGS_CHANGE_BODY_BYTES)}`,
      ),
      await send(
        'PUT',
        '/v1/local/me/settings/themes/saved-harbour',
        JSON.stringify({ schemaVersion: 1, ifMatch: 'unquoted', scheme: themeScheme('X') }),
      ),
      await send('DELETE', '/v1/local/me/settings/themes/saved-harbour', '{}'),
      await send(
        'DELETE',
        `/v1/local/me/settings/themes/saved-harbour?ifMatch=${encodeURIComponent(ifMatch)}`,
        JSON.stringify({ ifMatch }),
      ),
    ];

    expect(answers.map(({ status }) => status)).toEqual(Array(7).fill(400));
    expect(answers.map(({ body }) => JSON.parse(body).code)).toEqual(Array(7).fill('BAD_REQUEST'));
    expect(existsSync(themesDir())).toBe(false);
  });

  test('the settings read carries the saved themes its colour settings name, each once, and none for a theme the folder does not hold or cannot use', async () => {
    const themes = savedThemesThroughTheEndpoint(await page());
    const created = await themes.create(themeInput('Harbour'));
    mkdirSync(themesDir(), { recursive: true });
    writeFileSync(join(themesDir(), 'broken.yaml'), 'name: [unclosed\n');
    writeFileSync(
      settingsPath,
      'appearance:\n  colorThemeLight: saved-harbour\n  colorThemeDark: saved-harbour\n',
    );

    const both = await mySettingsOf(await page());
    writeFileSync(
      settingsPath,
      'appearance:\n  colorThemeLight: saved-nowhere\n  colorThemeDark: saved-broken\n',
    );
    const neither = await mySettingsOf(await page());

    expect(both.savedThemesInUse).toEqual([created.json]);
    expect(neither.savedThemesInUse).toEqual([]);
  });

  test('a change’s answer carries the saved themes its colour settings name', async () => {
    const created = await savedThemesThroughTheEndpoint(await page()).create(themeInput('Harbour'));

    const changed = await changeMySettings(
      await page(),
      JSON.stringify({ set: { 'appearance.colorThemeDark': 'saved-harbour' } }),
    );

    expect(changed.status).toBe(200);
    expect(LocalMySettingsSchema.parse(changed.json).savedThemesInUse).toEqual([created.json]);
  });

  test('settings is sent after each theme write of a theme no colour setting names, and a list made when it arrives shows the write', async () => {
    const themes = savedThemesThroughTheEndpoint(await page());
    const opened = await stream();

    const createHeard = opened.next();
    const created = await themes.create(themeInput('Harbour'));
    await createHeard;
    const afterCreate = await themes.list();
    const theme = created.json as { id: string; etag: string };

    const updateHeard = opened.next();
    const updated = await themes.update(theme.id, {
      schemaVersion: 1,
      ifMatch: theme.etag,
      scheme: themeScheme('Harbour Night'),
    });
    await updateHeard;
    const afterUpdate = await themes.list();

    const deleteHeard = opened.next();
    await themes.delete(theme.id, (updated.json as { etag: string }).etag);
    await deleteHeard;
    const afterDelete = await themes.list();

    expect(afterCreate).toMatchObject({ json: { items: [created.json] } });
    expect(afterUpdate).toMatchObject({ json: { items: [updated.json] } });
    expect(afterDelete).toMatchObject({ json: { items: [] } });
  });
});

test('a stored or unchanged device choice answers the chosen value from this computer', async () => {
  const window = await page();
  const change = { set: { [DEVICE_SETTING.name]: true } };
  const chosen = {
    status: 200,
    json: {
      settings: {
        [DEVICE_SETTING.name]: {
          value: true,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    },
  };
  expect(await deviceRequest(window, change)).toEqual(chosen);
  expect(await deviceRequest(window, change)).toEqual(chosen);
  expect(await deviceRequest(window)).toEqual(chosen);
});

test.each([
  { text: 'appearance: [\n', source: 'unreadable', reason: 'not valid YAML' },
  {
    text: 'appearance: broken\n',
    source: 'unusable',
    reason: 'appearance',
  },
])(
  'a device change preserves the file when the reading is $source',
  async ({ text, source, reason }) => {
    writeFileSync(settingsPath, text);
    const window = await page();
    const read = await deviceRequest(window);
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({
      settings: {
        [DEVICE_SETTING.name]: {
          value: DEVICE_SETTING.default,
          source,
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          ...(source === 'unusable' ? { problem: { file: settingsPath, line: 1, column: 1 } } : {}),
        },
      },
      ...(source === 'unusable'
        ? {}
        : { unreadable: { file: settingsPath, message: expect.stringContaining(reason) } }),
    });
    const invalid = await deviceRequest(window, { set: { [DEVICE_SETTING.name]: 'wrong type' } });
    expect(invalid.status).toBe(400);
    expect(readFileSync(settingsPath, 'utf8')).toBe(text);
    const refused = await deviceRequest(window, { reset: [DEVICE_SETTING.name] });
    expect(refused).toMatchObject({
      status: 409,
      json: {
        code: 'SETTINGS_UNREADABLE',
        data: {
          location: { file: settingsPath, line: source === 'unusable' ? 1 : 2, column: 1 },
          reasons: ['settings_unreadable'],
        },
        message: expect.stringContaining(reason),
      },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(text);
  },
);

test('personal and device writes preserve one another in the same settings group', async () => {
  const window = await page();
  const chooseTheme = (theme: string) =>
    changeMySettings(window, JSON.stringify({ set: { 'appearance.theme': theme } }));
  expect((await chooseTheme('dark')).status).toBe(200);
  expect((await deviceRequest(window, { set: { [DEVICE_SETTING.name]: true } })).status).toBe(200);
  expect(parseYaml(readFileSync(settingsPath, 'utf8'))).toEqual({
    appearance: { theme: 'dark', deviceContrast: true },
  });
  expect((await chooseTheme('light')).status).toBe(200);
  expect(parseYaml(readFileSync(settingsPath, 'utf8'))).toEqual({
    appearance: { theme: 'light', deviceContrast: true },
  });
});

test('a fresh brain reads the four Files tree defaults on this computer', async () => {
  const settingsFor = createDeviceBrainSettings({
    settings: DEVICE_BRAIN_SETTINGS,
    file: thisComputersSettingsFile(paths),
    changed: () => {},
  });
  const brainId = DeviceBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abcd');
  const answer = await settingsFor({ host: 'device', brainId }).read();
  expect(answer.settings).toEqual({
    'files.showHidden': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'files.sortOrder': {
      value: 'default',
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'files.nameOrder': {
      value: 'default',
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'files.sortReverse': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
  });
});

test.each([
  ['git-bash', 'git_bash', 'filesFirst', 'files_first'],
  ['windows-powershell', 'windows_powershell', 'foldersNestsFiles', 'folders_nests_files'],
])(
  'a settings.yml an earlier build wrote with %s and %s reads as the current values, and the next write of each stores its current spelling',
  async (storedShell, shell, storedOrder, order) => {
    const brain = {
      host: 'device',
      brainId: DeviceBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abcd'),
    } as const;
    const key = brainKey(brain);
    const text = `terminal:\n  windowsShell: ${storedShell}\nbrains:\n  ${JSON.stringify(key)}:\n    files:\n      sortOrder: ${storedOrder}\n`;
    writeFileSync(settingsPath, text);
    const device = createDeviceSettings({
      settings: DEVICE_SETTINGS,
      store: settingsFileStore(thisComputersSettingsFile(paths)),
      changed() {},
    });
    const brainSettings = createDeviceBrainSettings({
      settings: DEVICE_BRAIN_SETTINGS,
      file: thisComputersSettingsFile(paths),
      changed: () => {},
    })(brain);

    expect((await device.read()).settings['terminal.windowsShell']).toMatchObject({
      value: shell,
      source: 'chosen',
    });
    expect((await brainSettings.read()).settings['files.sortOrder']).toMatchObject({
      value: order,
      source: 'chosen',
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(text);

    expect((await device.change({ set: { 'terminal.windowsShell': shell } })).kind).toBe('stored');
    expect((await brainSettings.change({ set: { 'files.sortOrder': order } })).kind).toBe('stored');
    expect(parseYaml(readFileSync(settingsPath, 'utf8'))).toEqual({
      terminal: { windowsShell: shell },
      brains: { [key]: { files: { sortOrder: order } } },
    });
  },
);

test('a local brain settings PATCH writes only when If-Match is satisfied', async () => {
  const window = await page();
  const original = '# keep\n';
  writeFileSync(settingsPath, original);
  const patch = (condition: string, value: unknown = true) =>
    window.request({
      method: 'PATCH',
      path: LOCAL_DEVICE_BRAIN_SETTINGS_PATH.replace('{brainKey}', encodeURIComponent(LOCAL_KEY)),
      headers: { 'if-match': condition },
      body: JSON.stringify({ set: { [BRAIN_SETTING.name]: value } }),
    });
  expect((await patch('"stale"', 'invalid')).status).toBe(400);
  expect((await patch('"stale"')).status).toBe(412);
  expect(readFileSync(settingsPath, 'utf8')).toBe(original);
  expect((await patch('*')).status).toBe(200);
  expect(parseYaml(readFileSync(settingsPath, 'utf8')).brains[LOCAL_KEY]).toEqual({
    example: { enabled: true },
  });
});

test('a PATCH to the local endpoint stores a Files tree sort order in its current spelling and refuses an earlier one', async () => {
  const brains = await startLocalEndpoint({
    event: () => {},
    listBrains: async () => [],
    deviceBrainSettings: createDeviceBrainSettings({
      settings: DEVICE_BRAIN_SETTINGS,
      file: thisComputersSettingsFile(paths),
      changed: () => {},
    }),
  });
  onTestFinished(() => brains.close());
  const window = await openPageSession(brains.value);
  onTestFinished(() => window.close());
  writeFileSync(settingsPath, '');
  expect(
    await brainSettingsRequest(window, LOCAL_KEY, { set: { 'files.sortOrder': 'files_first' } }),
  ).toMatchObject({
    status: 200,
    json: { settings: { 'files.sortOrder': { value: 'files_first', source: 'chosen' } } },
  });
  expect(parseYaml(readFileSync(settingsPath, 'utf8')).brains[LOCAL_KEY]).toEqual({
    files: { sortOrder: 'files_first' },
  });
  expect(
    (await brainSettingsRequest(window, LOCAL_KEY, { set: { 'files.sortOrder': 'filesFirst' } }))
      .status,
  ).toBe(400);
});

test('a brain key containing a dot, slash and percent escape round-trips as one literal file key', async () => {
  const surrounding = '# kept here\nother: { quoted: "yes",  padding: 3 }\n';
  writeFileSync(settingsPath, surrounding);
  const window = await page();
  const change = { set: { [BRAIN_SETTING.name]: true } };
  const chosen = {
    status: 200,
    json: {
      settings: {
        [BRAIN_SETTING.name]: {
          value: true,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    },
  };
  expect(await brainSettingsRequest(window, CLOUD_KEY, change)).toEqual(chosen);
  const text = readFileSync(settingsPath, 'utf8');
  expect(text).toContain(surrounding);
  expect(parseYaml(text).brains).toEqual({ [CLOUD_KEY]: { example: { enabled: true } } });
  expect(await brainSettingsRequest(window, CLOUD_KEY)).toEqual(chosen);
  expect(await brainSettingsRequest(window, CLOUD_KEY, change)).toEqual(chosen);
  expect(await brainSettingsRequest(window, LOCAL_KEY)).toEqual({
    status: 200,
    json: {
      settings: {
        [BRAIN_SETTING.name]: {
          value: false,
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    },
  });
});

test.each(['not-a-key', LOCAL_KEY.replace('local', '%6Cocal'), CLOUD_KEY.replace('%3A', '%3a')])(
  'refuses the noncanonical brain key %s without changing the file',
  async (key) => {
    const original = '# keep\nexample: {enabled: false}\n';
    writeFileSync(settingsPath, original);
    const window = await page();
    expect((await brainSettingsRequest(window, key)).status).toBe(400);
    expect(
      (await brainSettingsRequest(window, key, { set: { [BRAIN_SETTING.name]: true } })).status,
    ).toBe(400);
    expect(readFileSync(settingsPath, 'utf8')).toBe(original);
  },
);

test('refuses a brain key with a malformed percent escape without changing the file', async () => {
  const original = '# keep\nexample: {enabled: false}\n';
  writeFileSync(settingsPath, original);
  const window = await page();
  const path = LOCAL_DEVICE_BRAIN_SETTINGS_PATH.replace('{brainKey}', '%E0%A4%A');
  expect((await window.request({ path })).status).toBe(400);
  const change = JSON.stringify({ set: { [BRAIN_SETTING.name]: true } });
  expect((await window.request({ path, method: 'PATCH', body: change })).status).toBe(400);
  expect((await brainSettingsRequest(window, LOCAL_KEY)).status).toBe(200);
  expect(readFileSync(settingsPath, 'utf8')).toBe(original);
});

test.each([
  ['invalid YAML', 'brains: [\n', 'not valid YAML'],
  ['a blocked group', 'brains: blocked\n', 'brains'],
])(
  'refuses a brain settings change over %s and preserves the file',
  async (_problem, original, reason) => {
    writeFileSync(settingsPath, original);
    const window = await page();
    expect(
      (await brainSettingsRequest(window, LOCAL_KEY, { set: { [BRAIN_SETTING.name]: 'invalid' } }))
        .status,
    ).toBe(400);
    expect(readFileSync(settingsPath, 'utf8')).toBe(original);
    expect(
      await brainSettingsRequest(window, LOCAL_KEY, { set: { [BRAIN_SETTING.name]: true } }),
    ).toMatchObject({
      status: 409,
      json: {
        code: 'SETTINGS_UNREADABLE',
        message: expect.stringContaining(reason),
        data: {
          location: { file: settingsPath, line: _problem === 'invalid YAML' ? 2 : 1, column: 1 },
          reasons: ['settings_unreadable'],
        },
      },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(original);
  },
);

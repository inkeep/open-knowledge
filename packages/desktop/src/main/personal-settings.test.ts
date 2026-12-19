import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { localEndpointContract } from '@inkeep/openknowledge-core/local-api';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import {
  accountSettingsCopyPath,
  backgroundHostPaths,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { settingsFileStore } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test } from 'vitest';
import { createDeviceSettings } from '../../../cli/src/background-host/endpoint/device-settings.ts';
import { describeDesktopLanguage, resolveDesktopLocaleForPushed } from './boot-locale.ts';
import { createDesktopPersonalSettings } from './desktop-personal-settings.ts';
import { desktopUninstallResultCommand } from './desktop-uninstall-result.ts';
import {
  SIGNED_OUT,
  startAnsweringEndpoint,
} from './endpoint-client/endpoint-client.test-helper.ts';
import { createMainSettingsClient } from './endpoint-client/main-endpoint-client.ts';

test.each(['stable', 'beta', 'cloud', 'dev'] as const)(
  '%s starts with this computer’s theme and language from its own home',
  (channel) => {
    const home = mkdtempSync(join(tmpdir(), 'main-personal-settings-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS[channel], home);
    mkdirSync(paths.stateRoot, { recursive: true });
    writeFileSync(
      join(paths.stateRoot, 'settings.yml'),
      'appearance:\n  theme: dark\n  language: fr\n',
    );
    const applied: unknown[] = [];
    const settings = createDesktopPersonalSettings({
      paths,
      translate: (text) => text,
      hasDeviceAuthority: channel === 'cloud',
      applySpelling() {},
      refreshMenu() {},
      applyTheme: (theme) => applied.push({ theme }),
      applyLanguage: (language) => applied.push({ language }),
    });

    settings.start();

    expect(settings.current()).toEqual({ theme: 'dark', language: 'fr' });
    expect(applied).toEqual([{ theme: 'dark' }, { language: 'fr' }]);
  },
);

test('starts with the account copy and reads it only once', () => {
  const home = mkdtempSync(join(tmpdir(), 'main-personal-settings-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    join(paths.stateRoot, 'settings.yml'),
    'appearance:\n  theme: dark\n  language: fr\n',
  );
  writeFileSync(
    accountSettingsCopyPath(paths),
    JSON.stringify({
      accountId: 'account-one',
      readAt: '2026-11-17T12:00:00.000Z',
      answer: {
        settings: {
          'appearance.theme': {
            value: 'light',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'appearance.language': {
            value: 'es',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      },
    }),
  );
  const applied: unknown[] = [];
  const settings = createDesktopPersonalSettings({
    paths,
    translate: (text) => text,
    hasDeviceAuthority: true,
    applySpelling() {},
    refreshMenu() {},
    applyTheme: (theme) => applied.push({ theme }),
    applyLanguage: (language) => applied.push({ language }),
  });

  settings.start();
  expect(settings.current()).toEqual({ theme: 'light', language: 'es' });
  rmSync(accountSettingsCopyPath(paths));
  settings.start();

  expect(settings.current()).toEqual({ theme: 'light', language: 'es' });
  expect(applied).toEqual([{ theme: 'light' }, { language: 'es' }]);
});

test("the language helpers resolve the language held at start-up, not the file's later value", () => {
  const home = mkdtempSync(join(tmpdir(), 'main-language-readers-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.dev, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  const file = join(paths.stateRoot, 'settings.yml');
  writeFileSync(file, 'appearance:\n  theme: dark\n  language: fr\n');
  const settings = createDesktopPersonalSettings({
    paths,
    translate: (text) => text,
    hasDeviceAuthority: false,
    applySpelling() {},
    refreshMenu() {},
    applyTheme() {},
    applyLanguage() {},
  });
  settings.start();
  writeFileSync(file, 'appearance:\n  theme: light\n  language: es\n');
  const localeInputs = { preferredSystemLanguages: () => ['en-US'], env: {} };
  const menuLocale = resolveDesktopLocaleForPushed(settings.current().language, localeInputs);
  const report = describeDesktopLanguage({
    ...localeInputs,
    preference: settings.current().language,
  });
  const uninstall = desktopUninstallResultCommand(
    '/test/app',
    true,
    '/test',
    resolveDesktopLocaleForPushed(settings.current().language, localeInputs),
  );
  expect(menuLocale).toBe('fr');
  expect(report).toEqual({
    preference: 'fr',
    locale: 'fr',
    source: 'explicit',
    systemLanguages: ['en-US'],
  });
  expect(uninstall).toEqual(['/test/app', '--ok-uninstall-locale=fr']);
});

test('a lost write reply holds Off until a fresh read from the replacement endpoint confirms On', async () => {
  const home = mkdtempSync(join(tmpdir(), 'main-spelling-reply-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  const service = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  await service.change({ set: { 'spelling.checkWhileTyping': false } });
  const written = Promise.withResolvers<void>();
  const account = {
    read: async () => ({ kind: 'settings' as const, settings: { settings: {} } }),
    change: async () => {
      throw new Error('unexpected account write');
    },
  };
  const first = await startAnsweringEndpoint(async () => SIGNED_OUT, account, {
    ...service,
    change: async (input) => {
      const answer = await service.change(input);
      written.resolve();
      await first.endpoint.close();
      return answer;
    },
  });
  let failRead = false;
  const second = await startAnsweringEndpoint(async () => SIGNED_OUT, account, {
    ...service,
    async read() {
      if (failRead) {
        failRead = false;
        throw new Error('device read interrupted');
      }
      return service.read();
    },
  });
  let endpoint = first.endpoint.value;
  const listeners = new Set<() => void>();
  const settings = createDesktopPersonalSettings({
    paths,
    hasDeviceAuthority: true,
    translate: (text) => text,
    refreshMenu() {},
    applyLanguage() {},
    applyTheme() {},
    applySpelling() {},
  });
  settings.start();
  let settingsChanged = () => {};
  const stop = settings.follow({
    endpoint: {
      current: () => endpoint,
      subscribe: (listen) => {
        listeners.add(listen);
        return () => listeners.delete(listen);
      },
    },
    client: createMainSettingsClient(() => endpoint),
    changes: {
      onPersonalSettingsChanged: (listen) => {
        settingsChanged = listen;
        return () => {};
      },
    },
  });
  onTestFinished(stop);
  expect(settings.canChangeSpelling()).toBe(true);
  expect(await settings.setSpelling(true)).toMatchObject({ status: 'unconfirmed' });
  await written.promise;
  expect((await service.read()).settings['spelling.checkWhileTyping'].value).toBe(true);
  expect(settings.read('spelling.checkWhileTyping').value).toBe(false);
  expect(settings.canChangeSpelling()).toBe(false);
  endpoint = second.endpoint.value;
  for (const listener of listeners) listener();
  await expect.poll(() => settings.canChangeSpelling()).toBe(true);
  expect(settings.read('spelling.checkWhileTyping').value).toBe(true);
  const file = thisComputersSettingsFile(paths).path;
  writeFileSync(file, 'spelling: broken');
  settingsChanged();
  await expect
    .poll(() => settings.read('spelling.checkWhileTyping').answeredEntry?.source)
    .toBe('unusable');
  expect(settings.read('spelling.checkWhileTyping').answeredEntry).toMatchObject({
    capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
    problem: { file, line: 1, column: 1 },
  });
  expect(settings.canChangeSpelling()).toBe(false);
  expect(await settings.setSpelling(false)).toMatchObject({ status: 'refused' });
  writeFileSync(file, 'spelling: {checkWhileTyping: invalid}');
  settingsChanged();
  await expect.poll(() => settings.canChangeSpelling()).toBe(true);
  expect(settings.read('spelling.checkWhileTyping').value).toBe(true);
  expect(await settings.setSpelling(false)).toEqual({ status: 'applied', enabled: false });

  const lost = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  const unsubscribe = settings.subscribe('spelling.checkWhileTyping', (reading) => {
    if (reading.contactLost) lost.resolve();
    else recovered.resolve();
  });
  onTestFinished(unsubscribe);
  failRead = true;
  settingsChanged();
  await lost.promise;
  expect(settings.canChangeSpelling()).toBe(false);
  expect(settings.read('spelling.checkWhileTyping').value).toBe(false);
  await recovered.promise;
  expect(settings.canChangeSpelling()).toBe(true);
  expect(settings.read('spelling.checkWhileTyping').value).toBe(false);
});

test('a spelling change answered 503 under a code this build does not know is unconfirmed, not refused', async () => {
  const home = mkdtempSync(join(tmpdir(), 'main-spelling-later-outage-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  const service = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  await service.change({ set: { 'spelling.checkWhileTyping': false } });
  const account = {
    read: async () => ({ kind: 'settings' as const, settings: { settings: {} } }),
    change: async () => {
      throw new Error('unexpected account write');
    },
  };
  const answering = await startAnsweringEndpoint(async () => SIGNED_OUT, account, service);
  const laterOutage = await createContractClient(
    { device: localEndpointContract.device },
    {
      validation: 'except-outputs',
      origin: 'https://endpoint.test',
      connection: { connectionType: 'desktop' },
      fetch: async () =>
        Response.json(
          { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
          { status: 503 },
        ),
    },
  )
    .device.settings.update({ set: { 'spelling.checkWhileTyping': true } })
    .then(
      () => expect.unreachable('the change resolved'),
      (error: unknown) => error,
    );
  const real = createMainSettingsClient(() => answering.endpoint.value);
  const settings = createDesktopPersonalSettings({
    paths,
    hasDeviceAuthority: true,
    translate: (text) => text,
    refreshMenu() {},
    applyLanguage() {},
    applyTheme() {},
    applySpelling() {},
  });
  settings.start();
  const stop = settings.follow({
    endpoint: { current: () => answering.endpoint.value, subscribe: () => () => {} },
    client: {
      me: real.me,
      device: {
        settings: {
          get: real.device.settings.get,
          update: async () => {
            throw laterOutage;
          },
        },
        startAtLogin: real.device.startAtLogin,
        brains: real.device.brains,
        skills: real.device.skills,
      },
    },
    changes: { onPersonalSettingsChanged: () => () => {} },
  });
  onTestFinished(stop);
  await expect.poll(() => settings.canChangeSpelling()).toBe(true);
  expect(await settings.setSpelling(true)).toMatchObject({ status: 'unconfirmed' });
});

test('an endpoint replacement applies its device answer while the previous read is held', async () => {
  const home = mkdtempSync(join(tmpdir(), 'main-spelling-replacement-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  const service = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  const applied: boolean[] = [];
  const settings = createDesktopPersonalSettings({
    paths,
    hasDeviceAuthority: true,
    translate: (text) => text,
    refreshMenu() {},
    applyLanguage() {},
    applyTheme() {},
    applySpelling: (enabled) => applied.push(enabled),
  });
  settings.start();
  await service.change({ set: { 'spelling.checkWhileTyping': false } });
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const account = {
    read: async () => ({ kind: 'settings' as const, settings: { settings: {} } }),
    change: async () => {
      throw new Error('unexpected account write');
    },
  };
  const oldWrite = Promise.withResolvers<void>();
  const newWrite = Promise.withResolvers<void>();
  const finishNewWrite = Promise.withResolvers<void>();
  const first = await startAnsweringEndpoint(async () => SIGNED_OUT, account, {
    ...service,
    async change(input) {
      const answer = await service.change(input);
      oldWrite.resolve();
      await release.promise;
      return answer;
    },
    async read() {
      const answer = await service.read();
      read.resolve();
      await release.promise;
      return answer;
    },
  });
  const next = await startAnsweringEndpoint(async () => SIGNED_OUT, account, {
    ...service,
    async change(input) {
      const answer = await service.change(input);
      newWrite.resolve();
      await finishNewWrite.promise;
      return answer;
    },
  });
  let endpoint = first.endpoint.value;
  const listeners = new Set<() => void>();
  const stop = settings.follow({
    endpoint: {
      current: () => endpoint,
      subscribe: (listen) => {
        listeners.add(listen);
        return () => listeners.delete(listen);
      },
    },
    client: createMainSettingsClient(() => endpoint),
    changes: { onPersonalSettingsChanged: () => () => {} },
  });
  try {
    await read.promise;
    const obsolete = settings.setSpelling(true);
    await oldWrite.promise;
    endpoint = next.endpoint.value;
    for (const listener of listeners) listener();
    await expect
      .poll(() => settings.read('spelling.checkWhileTyping').answeredEntry?.source)
      .toBe('chosen');
    expect(applied).toEqual([true]);
    expect(settings.canChangeSpelling()).toBe(true);
    const current = settings.setSpelling(false);
    await newWrite.promise;
    release.resolve();
    expect(await obsolete).toMatchObject({ status: 'unconfirmed' });
    expect(settings.canChangeSpelling()).toBe(false);
    finishNewWrite.resolve();
    expect(await current).toEqual({ status: 'applied', enabled: false });
  } finally {
    release.resolve();
    finishNewWrite.resolve();
    await stop();
  }
  expect(applied).toEqual([true, false]);
});

function linkSettingsAt(paths: ReturnType<typeof backgroundHostPaths>) {
  return createDesktopPersonalSettings({
    paths,
    hasDeviceAuthority: true,
    translate: (text) => text,
    refreshMenu() {},
    applyLanguage() {},
    applyTheme() {},
    applySpelling() {},
  });
}

test('computers marked to always open are known from this computer’s settings at start-up', async () => {
  const home = mkdtempSync(join(tmpdir(), 'main-trusted-computers-start-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.stable, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  const service = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  await service.change({ set: { 'links.trustedComputers': ['FILESERVER'] } });
  const settings = linkSettingsAt(paths);

  settings.start();

  expect(settings.trustedComputers.names()).toEqual(['FILESERVER']);
});

type DeviceSettingsService = ReturnType<typeof createDeviceSettings>;

function untilTrustedComputers(
  settings: ReturnType<typeof linkSettingsAt>,
  holds: () => boolean,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => {
    if (holds()) resolve();
  };
  onTestFinished(settings.subscribe('links.trustedComputers', check));
  check();
  return promise;
}

async function followedLinkSettings(
  saved: string[],
  answer: (service: DeviceSettingsService) => DeviceSettingsService = (service) => service,
) {
  const home = mkdtempSync(join(tmpdir(), 'main-trusted-computers-save-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.stable, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  const service = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  await service.change({ set: { 'links.trustedComputers': saved } });
  const account = {
    read: async () => ({ kind: 'settings' as const, settings: { settings: {} } }),
    change: async () => {
      throw new Error('unexpected account write');
    },
  };
  const answering = await startAnsweringEndpoint(async () => SIGNED_OUT, account, answer(service));
  const settings = linkSettingsAt(paths);
  settings.start();
  expect(settings.trustedComputers.canRemember()).toBe(false);
  let settingsChanged = () => {};
  const stop = settings.follow({
    endpoint: { current: () => answering.endpoint.value, subscribe: () => () => {} },
    client: createMainSettingsClient(() => answering.endpoint.value),
    changes: {
      onPersonalSettingsChanged: (listen) => {
        settingsChanged = listen;
        return () => {};
      },
    },
  });
  onTestFinished(stop);
  await untilTrustedComputers(settings, () => settings.trustedComputers.canRemember());
  return {
    settings,
    service,
    nextRun: () => {
      const next = linkSettingsAt(paths);
      next.start();
      return next.trustedComputers.names();
    },
    settingsChanged: () => settingsChanged(),
  };
}

test('Always open saves the computer beside the ones already saved, for this run and the next', async () => {
  const { settings, nextRun } = await followedLinkSettings(['nas']);

  await settings.trustedComputers.remember('FILESERVER');

  expect(settings.trustedComputers.names()).toEqual(['nas', 'FILESERVER']);
  expect(nextRun()).toEqual(['nas', 'FILESERVER']);
});

test('Always open for a computer already saved under another case keeps one entry for it', async () => {
  const { settings, nextRun } = await followedLinkSettings(['nas', 'FILESERVER']);

  await settings.trustedComputers.remember('fileserver');

  expect(settings.trustedComputers.names()).toEqual(['nas', 'FILESERVER']);
  expect(nextRun()).toEqual(['nas', 'FILESERVER']);
});

test('a hand edit to the saved computers that lands while Always open is saving stays in this run', async () => {
  const applied = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { settings, service, settingsChanged } = await followedLinkSettings(['nas'], (real) => ({
    ...real,
    change: async (input) => {
      const answer = await real.change(input);
      applied.resolve();
      await release.promise;
      return answer;
    },
  }));

  const remembering = settings.trustedComputers.remember('FILESERVER');
  await applied.promise;
  await service.change({ set: { 'links.trustedComputers': ['nas', 'FILESERVER', 'laptop'] } });
  settingsChanged();
  await untilTrustedComputers(settings, () => settings.trustedComputers.names().includes('laptop'));
  release.resolve();
  await remembering;

  expect(settings.trustedComputers.names()).toEqual(['nas', 'FILESERVER', 'laptop']);
});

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
          'appearance.theme': { value: 'light', source: 'chosen', canChange: true },
          'appearance.language': { value: 'es', source: 'chosen', canChange: true },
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
    canChange: true,
    changeBlocked: { file, line: 1, column: 1 },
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

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDesktopPersonalSettings } from '../../src/main/desktop-personal-settings.ts';
import { applySpelling, querySpellingLanguages } from '../../src/main/spellcheck-languages.ts';

test.each([
  ['win32', 'fr', ['vi', 'en-US'], [['vi', 'en-US']]],
  ['linux', 'fr', ['vi', 'unoffered'], [['vi']]],
  ['linux', 'fr', ['unoffered'], []],
  ['win32', 'fr', [], [['fr']]],
  ['linux', 'unoffered', [], []],
  ['darwin', 'fr', ['vi'], []],
] as const)(
  '%s with system locale %s applies the offered part of %j and keeps checking off',
  (platform, locale, codes, expected) => {
    const home = mkdtempSync(join(tmpdir(), 'native-spelling-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    mkdirSync(paths.stateRoot, { recursive: true });
    const file = thisComputersSettingsFile(paths).path;
    const contents = JSON.stringify({ spelling: { languages: codes, checkWhileTyping: false } });
    writeFileSync(file, contents);
    let enabled = true;
    const writes: string[][] = [];
    const engine = {
      availableSpellCheckerLanguages: ['en-US', 'fr', 'vi'],
      setSpellCheckerLanguages(languages: string[]) {
        enabled = true;
        writes.push(languages);
      },
      setSpellCheckerEnabled(value: boolean) {
        enabled = value;
      },
    };
    const settings = createDesktopPersonalSettings({
      translate: (text) => text,
      hasDeviceAuthority: true,
      paths,
      applyTheme() {},
      applyLanguage() {},
      refreshMenu() {},
      applySpelling: (check, change) => applySpelling(engine, platform, locale, check, change),
    });
    settings.start();
    expect(enabled).toBe(false);
    expect(writes).toEqual(expected);
    expect(readFileSync(file, 'utf8')).toBe(contents);
  },
);

test('a failed native language write still applies Off to the session', () => {
  const engine = {
    availableSpellCheckerLanguages: ['vi'],
    setSpellCheckerLanguages() {
      throw new Error('language unavailable');
    },
    setSpellCheckerEnabled: vi.fn(),
  };
  applySpelling(engine, 'linux', 'vi', false, { kind: 'set', languages: ['vi'] });
  expect(engine.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
});

test('a failed read of offered languages reaches the picker as an engine error', () => {
  const unreadable = {
    get availableSpellCheckerLanguages(): string[] {
      throw new Error('unavailable');
    },
  };
  expect(querySpellingLanguages(unreadable, 'vi')).toEqual({
    kind: 'spelling-languages-query',
    ok: false,
    reason: 'engine-error',
  });
  expect(querySpellingLanguages({ availableSpellCheckerLanguages: [] }, 'vi')).toMatchObject({
    ok: true,
    state: { available: [] },
  });
});

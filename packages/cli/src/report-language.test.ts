import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  accountSettingsCopyPath,
  backgroundHostPaths,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defaultReadLanguage } from './report-language.ts';

const tmpDirs: string[] = [];

function makeHome(configBody?: string): string {
  const home = mkdtempSync(resolve(tmpdir(), 'ok-report-language-'));
  tmpDirs.push(home);
  if (configBody !== undefined) {
    const absPath = thisComputersSettingsFile(
      backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home),
    ).path;
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, configBody);
  }
  return home;
}

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

describe('defaultReadLanguage', () => {
  test('uses the account copy instead of this computer’s chosen language', () => {
    const home = makeHome('appearance:\n  language: es\n');
    const copyPath = accountSettingsCopyPath(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home));
    mkdirSync(dirname(copyPath), { recursive: true });
    writeFileSync(
      copyPath,
      JSON.stringify({
        accountId: 'usr_reportlanguage',
        readAt: '2026-11-17T09:30:00.000Z',
        answer: {
          settings: {
            'appearance.language': {
              value: 'fr',
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        },
      }),
    );

    expect(defaultReadLanguage({ home, env: { LANG: 'en_US.UTF-8' } })).toMatchObject({
      preference: 'fr',
      locale: 'fr',
      source: 'explicit',
    });
  });

  test('reads an explicit choice unresolved, beside what it resolved to', () => {
    const home = makeHome('appearance:\n  language: es\n');

    const language = defaultReadLanguage({ home, env: { LANG: 'en_US.UTF-8' } });

    expect(language.preference).toBe('es');
    expect(language.locale).toBe('es');
    expect(language.source).toBe('explicit');
  });

  test("an unset preference reads as 'system' and resolves off the OS list", () => {
    const home = makeHome();

    const language = defaultReadLanguage({ home, env: { LANG: 'fr_FR.UTF-8' } });

    expect(language.preference).toBe('system');
    expect(language.locale).toBe('fr');
    expect(language.source).toBe('system');
    expect(language.systemLanguages).toEqual(['fr-FR']);
  });

  test('records the OS list that the system tier matched against', () => {
    const home = makeHome();

    const language = defaultReadLanguage({
      home,
      env: { LANG: 'en_US.UTF-8', LANGUAGE: 'pt_BR:es_ES' },
    });

    expect(language.systemLanguages).toEqual(['pt-BR', 'es-ES', 'en-US']);
  });

  test('an OPENKNOWLEDGE_LANG override is reported as the tier that decided', () => {
    const home = makeHome('appearance:\n  language: es\n');

    const language = defaultReadLanguage({
      home,
      env: { OPENKNOWLEDGE_LANG: 'fr', LANG: 'en_US.UTF-8' },
    });

    expect(language.locale).toBe('fr');
    expect(language.source).toBe('override');
    expect(language.preference).toBe('es');
  });

  test('no locale signal at all lands on the fallback rather than throwing', () => {
    const home = makeHome();

    const language = defaultReadLanguage({ home, env: {} });

    expect(language.source).toBe('fallback');
    expect(language.locale).toBe('en');
  });

  test('a corrupt personal settings file degrades to system instead of failing the capture', () => {
    const home = makeHome('appearance: [this is not\n  valid: yaml\n');

    const language = defaultReadLanguage({ home, env: { LANG: 'en_US.UTF-8' } });

    expect(language.preference).toBe('system');
    expect(language.locale).toBe('en');
  });

  test('a language the schema does not know degrades rather than rejecting the read', () => {
    const home = makeHome('appearance:\n  language: kl\n');

    expect(() => defaultReadLanguage({ home, env: { LANG: 'en_US.UTF-8' } })).not.toThrow();
  });
});

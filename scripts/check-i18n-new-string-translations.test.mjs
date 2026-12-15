import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import {
  parsePoCatalog,
  pluralSelectorsIn,
  readSupportedLocales,
  requiredPluralCategories,
  SOURCE_LOCALE,
} from './check-i18n-new-string-translations.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCALES_TS = join(OK_ROOT, 'packages/core/src/i18n/locales.ts');

describe('locale enumeration', () => {
  const locales = readSupportedLocales(readFileSync(LOCALES_TS, 'utf8'));

  test('reads every enumerated locale out of core', () => {
    expect(locales).toEqual([
      'en',
      'zh-Hans',
      'zh-Hant',
      'hi',
      'es',
      'ar',
      'fr',
      'bn',
      'pt-BR',
      'id',
      'ur',
      'ko',
      'pl',
      'ru',
    ]);
  });

  test('every enumerated locale has a catalog on disk', () => {
    const missing = locales.filter(
      (locale) => !existsSync(join(OK_ROOT, `packages/app/src/locales/${locale}/messages.po`)),
    );
    expect(missing).toEqual([]);
  });

  test('refuses a source it cannot find the tuple in', () => {
    expect(() => readSupportedLocales("export const OTHER = ['en'];")).toThrow(/SUPPORTED_LOCALES/);
  });

  test('refuses an empty tuple rather than reporting zero locales to check', () => {
    expect(() => readSupportedLocales('export const SUPPORTED_LOCALES = [] as const;')).toThrow(
      /empty/,
    );
  });
});

describe('po parsing', () => {
  test('reads msgid and msgstr pairs and drops the header', () => {
    const catalog = parsePoCatalog(
      [
        'msgid ""',
        'msgstr ""',
        '"Language: es\\n"',
        '',
        '#: src/components/Thing.tsx',
        'msgid "Save"',
        'msgstr "Guardar"',
        '',
        'msgid "Discard"',
        'msgstr ""',
        '',
      ].join('\n'),
    );
    expect([...catalog.entries()]).toEqual([
      ['Save', 'Guardar'],
      ['Discard', ''],
    ]);
  });

  test('joins continuation lines into one message', () => {
    const catalog = parsePoCatalog(
      ['msgid ""', '"a long "', '"english sentence"', 'msgstr ""', '"una frase "', '"larga"'].join(
        '\n',
      ),
    );
    expect(catalog.get('a long english sentence')).toBe('una frase larga');
  });

  test('unescapes quotes and newlines', () => {
    const catalog = parsePoCatalog(
      ['msgid "Look up \\"it\\""', 'msgstr "Buscar \\"it\\"\\nya"'].join('\n'),
    );
    expect(catalog.get('Look up "it"')).toBe('Buscar "it"\nya');
  });

  test('does not let a trailing entry fall off when the file has no final blank line', () => {
    const catalog = parsePoCatalog('msgid "Last"\nmsgstr "Ultimo"');
    expect(catalog.get('Last')).toBe('Ultimo');
  });
});

describe('plural selectors', () => {
  test('finds the selectors of an ICU plural argument', () => {
    expect([...pluralSelectorsIn('{n, plural, one {# item} other {# items}}')].sort()).toEqual([
      'one',
      'other',
    ]);
  });

  test('is not confused by braces inside a selector body', () => {
    expect([...pluralSelectorsIn('{n, plural, one {a {b} c} other {d}} trailing')].sort()).toEqual([
      'one',
      'other',
    ]);
  });

  test('reads the selector, not an offset prefix', () => {
    expect([...pluralSelectorsIn('{n, plural, offset:1 one {#} other {#}}')]).toContain('one');
  });

  test('finds nothing in a message with no plural', () => {
    expect(pluralSelectorsIn('Just {count} words').size).toBe(0);
  });
});

describe('required plural categories', () => {
  test('Arabic needs all six', () => {
    expect(requiredPluralCategories('ar').sort()).toEqual([
      'few',
      'many',
      'one',
      'other',
      'two',
      'zero',
    ]);
  });

  test('Simplified Chinese needs only other', () => {
    expect(requiredPluralCategories('zh-Hans')).toEqual(['other']);
  });
});

describe('wiring', () => {
  test('the source locale is the one Lingui extracts from', () => {
    expect(readLinguiConfig(join(OK_ROOT, 'packages/app/lingui.config.ts')).sourceLocale).toBe(
      SOURCE_LOCALE,
    );
  });
});

function readLinguiConfig(configPath) {
  const fromApp = createRequire(join(OK_ROOT, 'packages/app/package.json'));
  const fromCli = createRequire(fromApp.resolve('@lingui/cli'));
  try {
    return fromCli('@lingui/conf').getConfig({ configPath, cwd: join(OK_ROOT, 'packages/app') });
  } catch (cause) {
    if (!existsSync(configPath)) throw cause;
    throw new Error(`${configPath} exists but Lingui could not load or validate it`, { cause });
  }
}

describe('Lingui config evaluation', () => {
  test('distinguishes a present config that fails evaluation', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'lingui-config-error-'));
    try {
      const broken = join(scratch, 'broken.config.ts');
      const valid = join(scratch, 'valid.config.ts');
      writeFileSync(broken, "throw new Error('evaluation failed'); export default {}; ");
      writeFileSync(valid, "export default { sourceLocale: 'en', locales: ['en'] }; ");
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(() => readLinguiConfig(broken)).toThrow(
          `${broken} exists but Lingui could not load or validate it`,
        );
      } finally {
        consoleError.mockRestore();
      }
      expect(readLinguiConfig(valid).sourceLocale).toBe('en');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test.each(['en', 'fr'])(
    'reads the effective source locale %s through spreads',
    (sourceLocale) => {
      const scratch = mkdtempSync(join(tmpdir(), 'lingui-config-'));
      try {
        const path = join(scratch, 'lingui.config.ts');
        writeFileSync(
          path,
          `const selected = ${JSON.stringify(sourceLocale)}; export default { sourceLocale: 'en', locales: ['en', 'fr'], ...{ sourceLocale: selected } };`,
        );
        expect(readLinguiConfig(path).sourceLocale).toBe(sourceLocale);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
});

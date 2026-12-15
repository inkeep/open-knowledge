import { join, resolve } from 'node:path';
import {
  DESKTOP_NOTIFICATION_TEXT,
  MENU_LABELS,
  NATIVE_MENU_LABELS,
} from '@inkeep/openknowledge-core';
import { generateMessageId } from '@lingui/message-utils/generateMessageId';
import { describe, expect, test, vi } from 'vitest';
import {
  createMenuTranslator,
  loadCompiledCatalog,
  resolveMenuCatalogDir,
} from '../../src/main/main-i18n.ts';
import { translateEnglish } from '../../src/main/menu-translator.ts';

const REAL_CATALOG_DIR = join(import.meta.dirname, '..', '..', '..', 'app', 'src', 'locales');

describe('loadCompiledCatalog', () => {
  test('reads a real compiled catalog', () => {
    const messages = loadCompiledCatalog(REAL_CATALOG_DIR, 'es');
    expect(messages).not.toBeNull();
    expect(Object.keys(messages ?? {}).length).toBeGreaterThan(2000);
  });

  test('returns null for a locale with no catalog rather than throwing', () => {
    expect(loadCompiledCatalog(REAL_CATALOG_DIR, 'kl')).toBeNull();
  });

  test('returns null for a directory that does not exist', () => {
    expect(loadCompiledCatalog(join(REAL_CATALOG_DIR, 'nope'), 'es')).toBeNull();
  });
});

describe('createMenuTranslator', () => {
  test('translates a menu label through the shared catalog', () => {
    const translate = createMenuTranslator(REAL_CATALOG_DIR, 'es');
    expect(translate('Reveal in Finder')).toBe('Mostrar en el Finder');
    expect(translate('Copy path')).toBe('Copiar ruta');
  });

  test('translates the Electron role labels the menu now supplies explicitly', () => {
    const translate = createMenuTranslator(REAL_CATALOG_DIR, 'zh-Hans');
    expect(translate('Select All')).toBe('全选');
    expect(translate('Toggle Full Screen')).toBe('切换全屏');
  });

  test('fills placeholders from the translated form, not the English one', () => {
    const translate = createMenuTranslator(REAL_CATALOG_DIR, 'es');
    const rendered = translate('Quit {appName}', { appName: 'OpenKnowledge' });
    expect(rendered).toContain('OpenKnowledge');
    expect(rendered).not.toBe('Quit OpenKnowledge');
  });

  test('looks up a message under its context, so a context-only entry translates only with it', () => {
    const translate = createMenuTranslator(REAL_CATALOG_DIR, 'es');
    expect(translate('Viewer', undefined, 'access role')).toBe('Lector');
    expect(translate('Viewer')).toBe('Viewer');
  });

  test('renders the English source for a message the catalog does not carry', () => {
    const translate = createMenuTranslator(REAL_CATALOG_DIR, 'es');
    expect(translate('Zzz not a real menu label')).toBe('Zzz not a real menu label');
  });

  test('renders English throughout when the catalog cannot be read', () => {
    const translate = createMenuTranslator(join(REAL_CATALOG_DIR, 'nope'), 'es');
    expect(translate('Reveal in Finder')).toBe('Reveal in Finder');
    expect(translate('Quit {appName}', { appName: 'OpenKnowledge' })).toBe('Quit OpenKnowledge');
  });

  test('chooses the plural form the locale needs for a count', () => {
    const polish = createMenuTranslator(REAL_CATALOG_DIR, 'pl');
    expect(polish(DESKTOP_NOTIFICATION_TEXT.newNotifications, { count: 4 })).toBe(
      '4 nowe powiadomienia',
    );
    expect(polish(DESKTOP_NOTIFICATION_TEXT.newNotifications, { count: 5 })).toBe(
      '5 nowych powiadomień',
    );
    const english = createMenuTranslator(REAL_CATALOG_DIR, 'en');
    expect(english(DESKTOP_NOTIFICATION_TEXT.newNotifications, { count: 1 })).toBe(
      '1 new notification',
    );
  });

  test('a production build that cannot read its catalog still fills placeholders and plurals', () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const translate = createMenuTranslator(join(REAL_CATALOG_DIR, 'nope'), 'es');
      expect(translate('Quit {appName}', { appName: 'OpenKnowledge' })).toBe('Quit OpenKnowledge');
      expect(translate(DESKTOP_NOTIFICATION_TEXT.newNotifications, { count: 4 })).toBe(
        '4 new notifications',
      );
    } finally {
      warn.mockRestore();
      process.env.NODE_ENV = previous;
    }
  });

  test('en resolves to the same strings the English fallback produces', () => {
    const translate = createMenuTranslator(REAL_CATALOG_DIR, 'en');
    for (const source of [
      'Reveal in Finder',
      'Select All',
      'Actual Size',
      NATIVE_MENU_LABELS.recentBrain,
    ]) {
      expect(translate(source)).toBe(translateEnglish(source));
    }
    expect(translate('Hide {appName}', { appName: 'OpenKnowledge' })).toBe('Hide OpenKnowledge');
  });
});

describe('every menu and notification string main can render resolves to a real catalog key', () => {
  const catalog = loadCompiledCatalog(REAL_CATALOG_DIR, 'en') ?? {};
  const sources = [
    ...Object.values(NATIVE_MENU_LABELS),
    ...Object.values(MENU_LABELS),
    ...Object.values(DESKTOP_NOTIFICATION_TEXT),
  ];

  test('the catalog was read', () => {
    expect(Object.keys(catalog).length).toBeGreaterThan(2000);
  });

  test('no source string hashes to a key the catalog lacks', () => {
    const missing = sources.filter((source) => !(generateMessageId(source) in catalog));
    expect(missing).toEqual([]);
  });
});

describe('resolveMenuCatalogDir', () => {
  test('packaged builds read the extraResources copy', () => {
    const resourcesPath = resolve('/Apps/OpenKnowledge.app/Contents/Resources');
    expect(
      resolveMenuCatalogDir({
        isPackaged: true,
        resourcesPath,
        mainDir: join(resourcesPath, 'app.asar', 'out', 'main'),
      }),
    ).toBe(join(resourcesPath, 'locales'));
  });

  test('dev builds read the app package catalogs the i18n script rewrites', () => {
    const repoRoot = resolve('/repo');
    expect(
      resolveMenuCatalogDir({
        isPackaged: false,
        resourcesPath: '/unused',
        mainDir: join(repoRoot, 'packages', 'desktop', 'out', 'main'),
      }),
    ).toBe(join(repoRoot, 'packages', 'app', 'src', 'locales'));
  });

  test('the dev path names a directory that really holds the catalogs', () => {
    const devDir = resolveMenuCatalogDir({
      isPackaged: false,
      resourcesPath: '/unused',
      mainDir: join(import.meta.dirname, '..', '..', 'out', 'main'),
    });
    expect(loadCompiledCatalog(devDir, 'en')).not.toBeNull();
  });
});

describe('translateEnglish', () => {
  test('returns the source untouched when no values are supplied', () => {
    expect(translateEnglish('Select All')).toBe('Select All');
    expect(translateEnglish('Quit {appName}')).toBe('Quit {appName}');
  });

  test('substitutes named placeholders and leaves unknown ones alone', () => {
    expect(translateEnglish('Quit {appName}', { appName: 'OpenKnowledge' })).toBe(
      'Quit OpenKnowledge',
    );
    expect(translateEnglish('Look Up "{word}"', { other: 'x' })).toBe('Look Up "{word}"');
  });

  test('does not rescan a substituted value for further placeholders', () => {
    expect(translateEnglish('Look Up "{word}"', { word: '{appName}', appName: 'boom' })).toBe(
      'Look Up "{appName}"',
    );
  });
});

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type HostDownMode,
  type MenuHost,
  type MenuModel,
  menuLayout,
  menuView,
  type StatusGlyphState,
} from '@inkeep/openknowledge-core/server';
import { describe, expect, it } from 'vitest';
import { resolveTrayIconDir, trayIconFiles } from './select.ts';
import { TRAY_ICON_VARIANTS } from './variants.ts';

describe('trayIconFiles', () => {
  it('picks the white Windows glyph for a dark taskbar and the dark glyph for a light one', () => {
    expect(trayIconFiles('none', 'win32', true)).toEqual({ file: 'none-dark.ico', retina: null });
    expect(trayIconFiles('none', 'win32', false)).toEqual({ file: 'none-light.ico', retina: null });
    expect(trayIconFiles('red', 'win32', true)).toEqual({
      file: 'red-dark.ico',
      retina: null,
    });
  });

  it('draws a white glyph for a dark taskbar and an ink glyph for a light one', () => {
    expect(TRAY_ICON_VARIANTS.win32.dark.style.color).toBe('#ffffff');
    expect(TRAY_ICON_VARIANTS.win32.light.style.color).toBe('#1c1c1c');
  });

  it('names a shipped tray file for every tone on Windows and Linux', () => {
    const shipped = new Set(
      readdirSync(join(import.meta.dirname, '../../../../../resources/tray')),
    );
    for (const glyph of ['none', 'gray', 'green', 'red'] as const)
      for (const [platform, dark] of [
        ['win32', true],
        ['win32', false],
        ['linux', false],
      ] as const) {
        const files = trayIconFiles(glyph, platform, dark);
        expect(shipped.has(files.file), files.file).toBe(true);
        if (files.retina !== null) expect(shipped.has(files.retina), files.retina).toBe(true);
      }
  });

  it('uses the outlined glyph with a 2x copy on Linux whatever the theme', () => {
    expect(trayIconFiles('gray', 'linux', true)).toEqual(trayIconFiles('gray', 'linux', false));
    expect(trayIconFiles('gray', 'linux', false)).toEqual({
      file: 'gray-outline.png',
      retina: 'gray-outline@2x.png',
    });
  });
});

const running = (overrides: Partial<MenuModel> = {}): MenuHost => ({
  kind: 'running',
  view: menuView(
    {
      product: 'OpenKnowledge Cloud',
      agents: [],
      local: [
        { id: 'notes', name: 'notes', path: '/Users/me/notes', serving: 'idle', lastTouched: null },
      ],
      cloud: { reach: 'online', projects: [] },
      folders: [],
      attention: { tone: 'none' },
      ...overrides,
    },
    { home: '/Users/me', now: 0, platform: 'linux', scheme: 'openknowledge-cloud' },
  ),
});

const trayIconFor = (host: MenuHost): string =>
  trayIconFiles(
    menuLayout(host, {
      product: 'OpenKnowledge Cloud',
      platform: 'linux',
      logPath: '/tmp/background-host.log',
      now: 0,
    }).glyph,
    'linux',
    false,
  ).file;

describe('the tray icon for the layout tone', () => {
  it('is red while sync and AI tools are down or need updating, and plain while they start', () => {
    const expected: Record<HostDownMode, StatusGlyphState> = {
      'kept-stopping': 'red',
      'never-started': 'red',
      'version-mismatch': 'red',
      unverified: 'red',
      starting: 'none',
    };
    for (const [mode, glyph] of Object.entries(expected))
      expect(trayIconFor({ kind: 'down', mode: mode as HostDownMode }), mode).toBe(
        `${glyph}-outline.png`,
      );
  });

  it('follows the host’s delayed attention, not the raw facts', () => {
    expect(trayIconFor(running())).toBe('none-outline.png');
    expect(trayIconFor(running({ attention: { tone: 'gray' } }))).toBe('gray-outline.png');
    expect(trayIconFor(running({ attention: { tone: 'green' } }))).toBe('green-outline.png');
    expect(
      trayIconFor(
        running({
          attention: { tone: 'red', needs: [{ kind: 'sign-in', folder: null }], offline: false },
        }),
      ),
    ).toBe('red-outline.png');
    expect(
      trayIconFor(running({ cloud: { reach: 'signed-out', signedOut: true, projects: [] } })),
    ).toBe('none-outline.png');
  });
});

describe('resolveTrayIconDir', () => {
  it('reads the packaged tray folder, or the source folder beside out/main in development', () => {
    expect(
      resolveTrayIconDir({ isPackaged: true, resourcesPath: '/r', mainDir: '/d/out/main' }),
    ).toBe(join('/r', 'tray'));
    expect(
      resolveTrayIconDir({ isPackaged: false, resourcesPath: '/r', mainDir: '/d/out/main' }),
    ).toBe(join('/d', 'resources', 'tray'));
  });
});

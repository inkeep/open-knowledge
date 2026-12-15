import { describe, expect, test, vi } from 'vitest';

vi.mock('../shared/desktop-variant.ts', async (importActual) => {
  const actual = await importActual<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.beta };
});

const { buildAboutPanelOptions } = await import('./about-panel.ts');

describe('buildAboutPanelOptions', () => {
  test('carries the version, copyright, GPL license, and no-warranty notice', () => {
    const opts = buildAboutPanelOptions('9.9.9');
    expect(opts.applicationVersion).toBe('9.9.9');
    expect(opts.copyright).toMatch(/Copyright \(C\) \d{4} Inkeep, Inc\./);
    expect(opts.copyright).toContain('GPL-3.0-or-later');
    expect(opts.copyright).toMatch(/NO WARRANTY/);
    expect(opts.version).toBe(undefined);
  });

  test('shows the short build SHA in the macOS panel build field when the build has one', () => {
    const opts = buildAboutPanelOptions('9.9.9', '0123456789abcdef0123', 'darwin');
    expect(opts.applicationVersion).toBe('9.9.9');
    expect(opts.version).toBe('0123456789ab');
  });

  test.each(['linux', 'win32'] as const)(
    'folds the short build SHA into the version on %s, which has no build field',
    (platform) => {
      const opts = buildAboutPanelOptions('9.9.9', '0123456789abcdef0123', platform);
      expect(opts.applicationVersion).toBe('9.9.9 (0123456789ab)');
      expect(opts.version).toBe(undefined);
    },
  );

  test('shows the bare version on Linux when the build has no SHA', () => {
    expect(buildAboutPanelOptions('9.9.9', null, 'linux').applicationVersion).toBe('9.9.9');
  });

  test('credits the source of the brain icon to its creator under CC BY 3.0 and points to the third-party notices', () => {
    const { copyright } = buildAboutPanelOptions('9.9.9');
    expect(copyright).toContain(
      'Brain icon based on "Brain" by Edy Susanto from Noun Project, CC BY 3.0.',
    );
    expect(copyright).toContain(
      'Third-party notices: see THIRD_PARTY_NOTICES.md in the app Resources.',
    );
  });

  test('names THIRD_PARTY_NOTICES.md in its copyright text', () => {
    expect(buildAboutPanelOptions('9.9.9').copyright).toContain('THIRD_PARTY_NOTICES.md');
  });

  test('carries the LGPL node-liblzma copyright notice among its own', () => {
    expect(buildAboutPanelOptions('9.9.9').copyright).toContain(
      'node-liblzma, Copyright (C) 2014-2015 Olivier Orabona, under LGPL-3.0',
    );
  });

  test('names the installed product rather than the Stable app', () => {
    expect(buildAboutPanelOptions('9.9.9').applicationName).toBe('OpenKnowledge Beta');
  });
});

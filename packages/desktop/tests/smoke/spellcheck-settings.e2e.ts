import { resolveDesktopTarget } from './_helpers/launch-desktop';
import {
  openAppearanceSettings,
  seedPersonalAppearance,
} from './_helpers/personal-settings.test-helper';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import {
  addLanguageInSelector,
  awaitUserInterfaceLanguage,
  openSpellingSettings,
  readDeviceSpelling,
  readSessionSpellingTruth,
  seedBrainProfile,
} from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SELECTOR_RENDERS = process.platform !== 'darwin';

test.describe('Spelling settings — real Electron surface', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('Spelling opens on a seeded device and shows the spelling controls this platform supports', async ({
    captureStderrFor,
  }) => {
    const profile = seedBrainProfile('spellcheck-open', { spellCheckEnabled: false });
    const { app, editor } = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs });
      },
    });

    const toggle = editor.getByRole('switch', { name: 'Check spelling while typing' });
    await expect(toggle).toBeVisible({ timeout: 20_000 });

    const truth = await readSessionSpellingTruth(app, editor);
    expect(truth.enabled).toBe(false);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    const languagesRow = editor.getByTestId('settings-spellcheck-languages-row');
    if (SELECTOR_RENDERS) await expect(languagesRow).toBeVisible({ timeout: 20_000 });
    else await expect(languagesRow).toHaveCount(0);
  });

  test('the picker shows the languages chosen on this device', async ({ captureStderrFor }) => {
    const profile = seedBrainProfile('spellcheck-picker');
    const { app, editor } = await openSpellingSettings(profile, {
      onLaunch: (launched) =>
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs }),
    });
    const initial = await readSessionSpellingTruth(app, editor);
    const row = editor.getByTestId('settings-spellcheck-languages-row');
    if (!SELECTOR_RENDERS) {
      await expect(row).toHaveCount(0);
      return;
    }
    const extra = initial.available.find((code) => !initial.selected.includes(code));
    if (!extra) throw new Error('No additional spelling language is offered.');
    await addLanguageInSelector(editor, extra);
    const chosen = [...initial.selected, extra];
    await expect
      .poll(async () => (await readDeviceSpelling(editor)).languages)
      .toMatchObject({ source: 'chosen', value: chosen });
    await expect
      .poll(async () => (await readSessionSpellingTruth(app, editor)).selected.sort())
      .toEqual(chosen.sort());
  });

  test('changing the interface language leaves the configured checking languages untouched', async ({
    captureStderrFor,
  }) => {
    const profile = seedBrainProfile('spellcheck-ui-locale');
    seedPersonalAppearance(profile.tmpHome, { language: 'en' });
    const { app, editor } = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs });
      },
    });

    await expect(editor.getByRole('switch', { name: 'Check spelling while typing' })).toBeVisible();
    const before = await readSessionSpellingTruth(app, editor);

    await openAppearanceSettings(editor);
    await editor.getByRole('combobox', { name: 'Language' }).click({ timeout: 5_000 });
    await editor.getByRole('option', { name: 'español', exact: true }).click({ timeout: 5_000 });
    await awaitUserInterfaceLanguage(profile, 'es');

    await editor.goBack();
    await expect(
      editor.getByRole('switch', { name: 'Comprobar la ortografía al escribir' }),
    ).toBeVisible({ timeout: 8_000 });
    const after = await readSessionSpellingTruth(app, editor);
    expect(after.selected).toEqual(before.selected);
    expect(after.enabled).toBe(before.enabled);
  });
});

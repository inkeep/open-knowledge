import { randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { openFolderInWindow, openNewMainWindow } from './_helpers/brain-window';
import { resolveDesktopTarget } from './_helpers/launch-desktop';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import {
  addLanguageInSelector,
  applicationMenuSpellcheck,
  awaitEngineSpellcheckEnabled,
  brainConfigBytes,
  closeAppForRelaunch,
  launchOnSeededProfile,
  openProfileBrain,
  openSpellingPage,
  openSpellingSettings,
  readDeviceSpelling,
  readMenuSnapshotSpellcheck,
  readSessionSpellingTruth,
  readSpellcheckToggleChecked,
  type SessionSpellingTruth,
  sameLanguageSet,
  seedBrainProfile,
  seedExtraBrain,
  setSpellcheckToggle,
} from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const LANGUAGE_WRITES_MOVE_THE_ENGINE = process.platform !== 'darwin';

async function dictionaryWords(app: ElectronApplication, editor: Page): Promise<string[]> {
  const window = await app.browserWindow(editor);
  return window.evaluate((win: Electron.BrowserWindow) =>
    win.webContents.session.listWordsInSpellCheckerDictionary(),
  );
}

async function setDictionaryWord(
  app: ElectronApplication,
  editor: Page,
  word: string,
  present: boolean,
): Promise<boolean> {
  const window = await app.browserWindow(editor);
  return window.evaluate(
    (win: Electron.BrowserWindow, change) =>
      change.present
        ? win.webContents.session.addWordToSpellCheckerDictionary(change.word)
        : win.webContents.session.removeWordFromSpellCheckerDictionary(change.word),
    { word, present },
  );
}

interface AddedDictionaryWord {
  readonly app: ElectronApplication;
  readonly editor: Page;
  readonly word: string;
}

async function chooseAdditionalLanguage(
  app: ElectronApplication,
  editor: Page,
  truth: SessionSpellingTruth,
) {
  if (!LANGUAGE_WRITES_MOVE_THE_ENGINE) return [];
  const additional = ['vi', ...truth.available].find(
    (code) => truth.available.includes(code) && !truth.selected.includes(code),
  );
  if (!additional) throw new Error('The engine offered no additional language.');
  await addLanguageInSelector(editor, additional);
  const desired = [...truth.selected, additional];
  await expect
    .poll(async () =>
      sameLanguageSet((await readSessionSpellingTruth(app, editor)).selected, desired),
    )
    .toBe(true);
  return desired;
}

test.describe('Spelling settings — persistence and agreement on real Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  let addedWord: AddedDictionaryWord | null = null;

  test.afterEach(async () => {
    const added = addedWord;
    addedWord = null;
    if (added !== null) await setDictionaryWord(added.app, added.editor, added.word, false);
  });

  test('the on/off choice and the checking languages survive a relaunch on the same profile', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(220_000);
    const profile = seedBrainProfile('spellcheck-restart', { spellCheckEnabled: true });
    const first = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] });
      },
    });

    const configAfterOpen = brainConfigBytes(profile);
    const initial = await readSessionSpellingTruth(first.app, first.editor);
    expect(initial.enabled).toBe(true);

    await setSpellcheckToggle(first.editor, false);
    await awaitEngineSpellcheckEnabled(first.app, first.editor, false);

    const desired = await chooseAdditionalLanguage(first.app, first.editor, initial);

    const applied = await readSessionSpellingTruth(first.app, first.editor);
    expect(applied.enabled).toBe(false);
    if (LANGUAGE_WRITES_MOVE_THE_ENGINE) {
      expect(sameLanguageSet(applied.selected, desired)).toBe(true);
      expect(sameLanguageSet(applied.selected, initial.selected)).toBe(false);
    }
    expect(await readDeviceSpelling(first.editor)).toMatchObject({
      checking: { source: 'chosen', value: false },
      languages: { source: LANGUAGE_WRITES_MOVE_THE_ENGINE ? 'chosen' : 'default', value: desired },
    });

    await closeAppForRelaunch(first.app);

    const second = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, {
          home: profile.tmpHome,
          cleanupDirs: profile.cleanupDirs,
        });
      },
    });

    const restored = await readSessionSpellingTruth(second.app, second.editor);
    expect(restored.enabled).toBe(false);
    expect(restored.selected).toEqual(applied.selected);
    expect(await readSpellcheckToggleChecked(second.editor)).toBe('false');

    expect(brainConfigBytes(profile)).toBe(configAfterOpen);
    expect((await readDeviceSpelling(second.editor)).checking).toMatchObject({
      source: 'chosen',
      value: false,
    });
  });

  test('the choice reaches another brain’s window in the same profile and never leaks into a separate profile', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(240_000);
    const profile = seedBrainProfile('spellcheck-shared', { spellCheckEnabled: true });
    const secondBrain = seedExtraBrain('spellcheck-shared');
    const { app, editor } = await openSpellingSettings(profile, {
      pickedAfter: [secondBrain],
      beforeSettings: async (_app, page) => {
        await openFolderInWindow(page, profile.projectDir, storedDocumentPath('note.md'));
      },
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [secondBrain] });
      },
    });

    const initial = await readSessionSpellingTruth(app, editor);
    await setSpellcheckToggle(editor, false);
    await awaitEngineSpellcheckEnabled(app, editor, false);
    await chooseAdditionalLanguage(app, editor, initial);
    const applied = await readSessionSpellingTruth(app, editor);

    const other = await openNewMainWindow(app, editor);
    await openFolderInWindow(other, secondBrain, storedDocumentPath('note.md'));
    await openSpellingPage(other);

    expect(await readSpellcheckToggleChecked(other)).toBe('false');
    expect((await readDeviceSpelling(other)).checking.value).toBe(false);
    expect((await readSessionSpellingTruth(app, other)).enabled).toBe(false);

    await closeAppForRelaunch(app);

    const isolated = seedBrainProfile('spellcheck-isolated');
    const fresh = await openSpellingSettings(isolated, {
      onLaunch: (launched) => {
        captureStderrFor(launched, {
          home: isolated.tmpHome,
          cleanupDirs: [...profile.cleanupDirs, ...isolated.cleanupDirs],
        });
      },
    });

    const freshTruth = await readSessionSpellingTruth(fresh.app, fresh.editor);
    expect(freshTruth.enabled).toBe(true);
    expect(await readSpellcheckToggleChecked(fresh.editor)).toBe('true');
    expect(freshTruth.selected).toEqual(initial.selected);
    if (LANGUAGE_WRITES_MOVE_THE_ENGINE) {
      expect(sameLanguageSet(freshTruth.selected, applied.selected)).toBe(false);
    }
  });

  test('a language write in the same already-attached window leaves a chosen Off untouched', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(220_000);
    const profile = seedBrainProfile('spellcheck-off-hold', { spellCheckEnabled: true });
    const first = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] });
      },
    });

    const initial = await readSessionSpellingTruth(first.app, first.editor);
    await setSpellcheckToggle(first.editor, false);
    await awaitEngineSpellcheckEnabled(first.app, first.editor, false);

    const windowsBeforeWrite = first.app.windows().length;
    const desired = await chooseAdditionalLanguage(first.app, first.editor, initial);
    expect(first.app.windows().length).toBe(windowsBeforeWrite);

    const afterWrite = await readSessionSpellingTruth(first.app, first.editor);
    expect(afterWrite.enabled).toBe(false);
    expect(await readMenuSnapshotSpellcheck(first.editor)).toBe(false);
    expect(await applicationMenuSpellcheck(first.app, 'read')).toBe(false);
    if (LANGUAGE_WRITES_MOVE_THE_ENGINE) {
      expect(sameLanguageSet(afterWrite.selected, desired)).toBe(true);
    }

    const authority = await readDeviceSpelling(first.editor);
    expect(authority).toMatchObject({
      checking: { source: 'chosen', value: false },
      languages: { source: LANGUAGE_WRITES_MOVE_THE_ENGINE ? 'chosen' : 'default', value: desired },
    });
    console.log(
      'spelling before quit',
      JSON.stringify({
        authority,
        engine: { enabled: afterWrite.enabled, selected: afterWrite.selected },
      }),
    );

    await closeAppForRelaunch(first.app);

    const second = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, {
          home: profile.tmpHome,
          cleanupDirs: profile.cleanupDirs,
        });
      },
    });
    const restored = await readSessionSpellingTruth(second.app, second.editor);
    expect(restored.enabled).toBe(false);
    expect(restored.selected).toEqual(afterWrite.selected);
    expect(await applicationMenuSpellcheck(second.app, 'read')).toBe(false);
    console.log(
      'spelling after relaunch',
      JSON.stringify({ enabled: restored.enabled, selected: restored.selected }),
    );
  });

  test('the existing menu path and the settings switch never disagree about on/off', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(180_000);
    const profile = seedBrainProfile('spellcheck-menu-agree', { spellCheckEnabled: true });
    const { app, editor } = await openSpellingSettings(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs });
      },
    });

    expect(await applicationMenuSpellcheck(app, 'read')).toBe(true);
    expect(await readSpellcheckToggleChecked(editor)).toBe('true');

    await applicationMenuSpellcheck(app, 'click');
    await awaitEngineSpellcheckEnabled(app, editor, false);
    expect(await applicationMenuSpellcheck(app, 'read')).toBe(false);

    await expect(
      editor.getByRole('switch', { name: 'Check spelling while typing' }),
    ).not.toBeChecked();
    expect(await readSpellcheckToggleChecked(editor)).toBe('false');

    await setSpellcheckToggle(editor, true);
    await awaitEngineSpellcheckEnabled(app, editor, true);
    expect(await applicationMenuSpellcheck(app, 'read')).toBe(true);
    expect(await readMenuSnapshotSpellcheck(editor)).toBe(true);
    expect((await readDeviceSpelling(editor)).checking).toMatchObject({
      value: true,
      source: 'chosen',
    });
  });

  test('a native change reaches the open Spelling page', async ({ captureStderrFor }) => {
    const profile = seedBrainProfile('spellcheck-native-follow', { spellCheckEnabled: false });
    const { app, editor } = await openSpellingSettings(profile, {
      onLaunch: (launched) =>
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs }),
    });
    const toggle = editor.getByRole('switch', { name: 'Check spelling while typing' });
    await expect(toggle).not.toBeChecked();
    await applicationMenuSpellcheck(app, 'click');
    await expect(toggle).toBeChecked();
    await awaitEngineSpellcheckEnabled(app, editor, true);
    expect((await readDeviceSpelling(editor)).checking).toMatchObject({
      value: true,
      source: 'chosen',
    });
  });

  test('a word added to the dictionary survives a relaunch on the same profile', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(220_000);
    const profile = seedBrainProfile('spellcheck-dictionary');
    const word = `okprobe${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const first = await launchOnSeededProfile(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] });
      },
    });
    const firstEditor = await openProfileBrain(first, profile);
    expect(await dictionaryWords(first, firstEditor)).not.toContain(word);
    addedWord = { app: first, editor: firstEditor, word };
    expect(await setDictionaryWord(first, firstEditor, word, true)).toBe(true);
    await expect.poll(() => dictionaryWords(first, firstEditor)).toContain(word);

    addedWord = null;
    await closeAppForRelaunch(first);

    const second = await launchOnSeededProfile(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs });
      },
    });
    const secondEditor = await openProfileBrain(second, profile);
    addedWord = { app: second, editor: secondEditor, word };
    expect(await dictionaryWords(second, secondEditor)).toContain(word);
  });
});

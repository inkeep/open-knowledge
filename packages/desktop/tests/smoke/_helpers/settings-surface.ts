import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_SHELL_ORIGIN, DEFAULT_SIGTERM_GRACE_MS } from '@inkeep/openknowledge-core';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AccountSettingValue } from '@inkeep/openknowledge-core/settings';
import { type ElectronApplication, _electron as electron, type Page } from '@playwright/test';
import { parseDocument } from 'yaml';
import { stopBackgroundHosts } from './background-host-cleanup';
import { openFolderInWindow } from './brain-window';
import {
  captureAppProcess,
  cleanupIncompleteReport,
  closeAppBounded,
  reapDetachedServers,
} from './electron-cleanup';
import { type DesktopTarget, desktopLaunchOptions, resolveDesktopTarget } from './launch-desktop';
import { launchHomeFor, waitForWindowByMode } from './launch-readiness';
import { pickedFoldersEnv } from './local-brains';
import { seedMcpConsentComplete } from './mcp-consent';
import { personalSettingsPath } from './personal-settings.test-helper';
import { homeEnv, userDataDirFor } from './platform-gate';
import { expect } from './smoke-test';

export interface SeededBrainProfile {
  readonly tmpHome: string;
  readonly userDataDir: string;
  readonly projectDir: string;
  readonly cleanupDirs: readonly string[];
}

export interface SeedBrainProfileOptions {
  readonly spellCheckEnabled?: boolean;
}

export const SEEDED_NOTE = storedDocumentPath('note.md');

export function seedBrainProfile(
  prefix: string,
  options: SeedBrainProfileOptions = {},
): SeededBrainProfile {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-${prefix}-project-`)));
  writeFileSync(join(brainDir, SEEDED_NOTE), '# Note\n\nProse for the checker to look at.\n');
  const userDataDir = userDataDirFor(tmpHome);
  if (options.spellCheckEnabled !== undefined) {
    const file = personalSettingsPath(tmpHome);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `spelling:\n  checkWhileTyping: ${options.spellCheckEnabled}\n`);
  }
  seedMcpConsentComplete(tmpHome);
  return { tmpHome, userDataDir, projectDir: brainDir, cleanupDirs: [tmpHome, brainDir] };
}

export interface LaunchOnProfileOptions {
  readonly target?: DesktopTarget;
  readonly onLaunch?: (app: ElectronApplication) => void;
  readonly pickedAfter?: readonly string[];
}

export async function launchOnSeededProfile(
  profile: SeededBrainProfile,
  options: LaunchOnProfileOptions = {},
): Promise<ElectronApplication> {
  const app = await electron.launch(
    desktopLaunchOptions({
      target: options.target ?? resolveDesktopTarget(),
      args: [`--user-data-dir=${profile.userDataDir}`],
      env: {
        ...process.env,
        ...homeEnv(profile.tmpHome),
        OK_DESKTOP_E2E_SMOKE: '1',
        ...pickedFoldersEnv(profile.projectDir, ...(options.pickedAfter ?? [])),
      },
    }),
  );
  options.onLaunch?.(app);
  return app;
}

export async function openProfileBrain(
  app: ElectronApplication,
  profile: SeededBrainProfile,
  path: DocumentPath = SEEDED_NOTE,
): Promise<Page> {
  const editor = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(editor, profile.projectDir, path);
  return editor;
}

export async function openSpellingPage(editor: Page): Promise<void> {
  await editor.goto(`${APP_SHELL_ORIGIN}/~/account/spelling`);
  await expect(editor.getByRole('heading', { level: 1, name: 'Spelling' })).toBeVisible();
}

export interface OpenSpellingSettingsOptions extends LaunchOnProfileOptions {
  readonly beforeSettings?: (app: ElectronApplication, editor: Page) => Promise<void>;
}

export interface SpellingSettingsSession {
  readonly app: ElectronApplication;
  readonly editor: Page;
}

export async function openSpellingSettings(
  profile: SeededBrainProfile,
  options: OpenSpellingSettingsOptions = {},
): Promise<SpellingSettingsSession> {
  const app = await launchOnSeededProfile(profile, options);
  const editor = await waitForWindowByMode(app, 'main');
  await options.beforeSettings?.(app, editor);
  await openSpellingPage(editor);
  return { app, editor };
}

export interface SessionSpellingTruth {
  readonly enabled: boolean;
  readonly selected: string[];
  readonly available: string[];
}

export async function readSessionSpellingTruth(
  app: ElectronApplication,
  editor: Page,
): Promise<SessionSpellingTruth> {
  const window = await app.browserWindow(editor);
  return window.evaluate((win: Electron.BrowserWindow) => ({
    enabled: win.webContents.session.isSpellCheckerEnabled(),
    selected: [...win.webContents.session.getSpellCheckerLanguages()],
    available: [...win.webContents.session.availableSpellCheckerLanguages],
  }));
}

export async function awaitUserInterfaceLanguage(
  profile: SeededBrainProfile,
  locale: AccountSettingValue<'appearance.language'>,
): Promise<void> {
  const path = personalSettingsPath(profile.tmpHome);
  await expect
    .poll(() => parseDocument(readFileSync(path, 'utf8')).getIn(['appearance', 'language']), {
      timeout: 20_000,
      message: `the interface-language choice never reached ${path}`,
    })
    .toBe(locale);
}

export function seedExtraBrain(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ok-${prefix}-project2-`)));
  writeFileSync(join(dir, SEEDED_NOTE), '# Second\n\nMore prose for the checker.\n');
  return dir;
}

export function brainConfigBytes(profile: SeededBrainProfile): string | null {
  const path = join(profile.projectDir, '.openknowledge', 'config.yml');
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function readAppStateFile(profile: SeededBrainProfile): Record<string, unknown> {
  const raw = readFileSync(join(profile.userDataDir, 'state.json'), 'utf8');
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function setSpellcheckToggle(editor: Page, next: boolean): Promise<void> {
  const toggle = editor.getByRole('switch', { name: 'Check spelling while typing' });
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  await expect(async () => {
    if ((await toggle.getAttribute('aria-checked')) !== String(next)) {
      await toggle.click({ timeout: 5_000 });
    }
    await expect(toggle).toHaveAttribute('aria-checked', String(next), { timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
}

export async function readSpellcheckToggleChecked(editor: Page): Promise<string | null> {
  const toggle = editor.getByRole('switch', { name: 'Check spelling while typing' });
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  return toggle.getAttribute('aria-checked');
}

export async function readDeviceSpelling(editor: Page) {
  return editor.evaluate(async () => {
    const host = window.okDesktop?.shellWindow?.localEndpoint.current();
    if (host?.state !== 'available') throw new Error('The device endpoint is unavailable.');
    const response = await fetch(new URL('/v1/local/device/settings', host.endpoint.origin), {
      headers: {
        'openknowledge-connection-type': 'cli',
        'openknowledge-local-capability': host.endpoint.capability,
      },
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`Device settings answered ${response.status}.`);
    const { settings } = await response.json();
    return {
      checking: settings['spelling.checkWhileTyping'],
      languages: settings['spelling.languages'],
    };
  });
}

export function sameLanguageSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

export function pickNonDefaultSelection(truth: SessionSpellingTruth): string[] | null {
  const preferred = ['en-US', 'vi'].filter((code) => truth.available.includes(code));
  if (preferred.length === 2 && !sameLanguageSet(preferred, truth.selected)) return preferred;
  const extra = truth.available.find((code) => !truth.selected.includes(code));
  if (extra === undefined) return null;
  return [...truth.selected, extra];
}

export async function readMenuSnapshotSpellcheck(editor: Page): Promise<boolean | undefined> {
  return editor.evaluate(async () => {
    const snapshot = await window.okDesktop?.menu.dispatch({ kind: 'query' });
    return snapshot?.spellCheckEnabled;
  });
}

interface EditorSelectionSnapshot {
  readonly held: boolean;
  readonly text: string;
}

async function readEditorSelectionSnapshot(editor: Page): Promise<EditorSelectionSnapshot> {
  return editorBody(editor).evaluate(async (element) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('the editor window exposes no okDesktop.menu bridge');
    const snapshot = await menu.dispatch({ kind: 'query' });
    if (!snapshot) {
      throw new Error('menu.dispatch({ kind: "query" }) returned no renderer snapshot');
    }
    const selection = window.getSelection();
    const range = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    const insideEditor = range !== null && element.contains(range.commonAncestorContainer);
    return {
      held: snapshot.viewMenuState.hasEditorSelection ?? false,
      text: insideEditor ? (selection?.toString() ?? '') : '',
    } satisfies EditorSelectionSnapshot;
  });
}

export async function waitForEditorSelection(
  editor: Page,
  expected: string,
  timeoutMs = 15_000,
): Promise<void> {
  await expect
    .poll(() => readEditorSelectionSnapshot(editor), {
      timeout: timeoutMs,
      message: `the editor never held a selection reading ${JSON.stringify(expected)}`,
    })
    .toEqual({ held: true, text: expected } satisfies EditorSelectionSnapshot);
}

export async function applicationMenuSpellcheck(
  app: ElectronApplication,
  action: 'read' | 'click',
): Promise<boolean> {
  return app.evaluate(({ Menu }, requested) => {
    const root = Menu.getApplicationMenu();
    if (root === null) throw new Error('no application menu is installed');
    const found: Electron.MenuItem[] = [];
    const walk = (items: readonly Electron.MenuItem[]): void => {
      for (const item of items) {
        if (item.type === 'checkbox' && /spell/i.test(item.label)) found.push(item);
        if (item.submenu) walk(item.submenu.items);
      }
    };
    walk(root.items);
    const item = found[0];
    if (found.length !== 1 || item === undefined) {
      throw new Error(`expected one spellcheck checkbox menu item, found ${found.length}`);
    }
    if (requested === 'click') (item.click as unknown as () => void)();
    return item.checked;
  }, action);
}

export async function awaitEngineSpellcheckEnabled(
  app: ElectronApplication,
  editor: Page,
  expected: boolean,
): Promise<void> {
  await expect
    .poll(async () => (await readSessionSpellingTruth(app, editor)).enabled, {
      timeout: 20_000,
      message: `the window's session never reported spellcheck enabled=${expected}`,
    })
    .toBe(expected);
}

const RELAUNCH_QUIT_MARGIN_MS = 5_000;

export async function closeAppForRelaunch(app: ElectronApplication): Promise<void> {
  const proc = captureAppProcess(app);
  void app.close().catch(() => undefined);
  let report: string | undefined;
  if (resolveDesktopTarget().mode === 'packaged') {
    const home = launchHomeFor(app);
    const hostErrors = await stopBackgroundHosts([home], 'quit');
    const survivors = await reapDetachedServers([home]);
    report = cleanupIncompleteReport(hostErrors, survivors);
  }
  await closeAppBounded(proc, {
    gracefulMs: DEFAULT_SIGTERM_GRACE_MS + RELAUNCH_QUIT_MARGIN_MS,
  }).catch((error: unknown) => {
    throw new Error(
      'app did not close; the relaunch shares this userDataDir and would fail requestSingleInstanceLock' +
        (report === undefined ? '' : `\n\n${report}`),
      { cause: error },
    );
  });
  if (report !== undefined) throw new Error(report);
}

export function editorBody(editor: Page) {
  return editor.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)').first();
}

export async function openBrainDocument(editor: Page, path: DocumentPath): Promise<void> {
  await editor.evaluate((hash) => {
    window.location.hash = hash;
  }, documentLinkHash(path));
  await expect(editorBody(editor)).toBeVisible({ timeout: 30_000 });
}

async function openLanguageSelector(editor: Page): Promise<void> {
  const trigger = editor.getByTestId('settings-spellcheck-languages-trigger');
  const list = editor.getByTestId('settings-spellcheck-languages-list');
  await expect(async () => {
    if (!(await list.isVisible())) await trigger.click({ timeout: 5_000 });
    await expect(list).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
}

export async function addLanguageInSelector(editor: Page, code: string): Promise<void> {
  await openLanguageSelector(editor);
  const item = editor.getByTestId(`settings-spellcheck-language-item-${code}`);
  await expect(async () => {
    if ((await item.getAttribute('aria-selected')) !== 'true') await item.click({ timeout: 5_000 });
    await expect(item).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  await editor.keyboard.press('Escape');
  await expect(editor.getByTestId('settings-spellcheck-languages-list')).toHaveCount(0, {
    timeout: 15_000,
  });
}

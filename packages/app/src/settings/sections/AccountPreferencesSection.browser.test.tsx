import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { type Attributes, type Tracer, trace } from '@opentelemetry/api';
import { act, cleanup, screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { loadFollowFilePref, saveFollowFilePref } from '@/components/acp/follow-file';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

type PageHarness = Awaited<ReturnType<typeof openPersonalSettingsPage>>;
function mountAccountPreferences({ settings }: { settings?: StoredValues } = {}) {
  return openPersonalSettingsPage('Cloud web', settings);
}

async function rowOf(label: string): Promise<HTMLElement> {
  const name = await screen.findByText(label, { selector: '[data-slot="field-label"]' });
  const row = name.closest<HTMLElement>('[data-slot="field"]');
  if (row === null) throw new Error(`no field row for ${label}`);
  return row;
}

async function statusOf(label: string): Promise<string> {
  const status = (await rowOf(label)).querySelector('[data-status]');
  if (status === null) throw new Error(`no status region in the ${label} row`);
  return status.textContent ?? '';
}

function spokenText(element: Element | null): string {
  if (element === null) return '';
  const copy = element.cloneNode(true);
  if (!(copy instanceof Element)) return '';
  for (const silent of copy.querySelectorAll('[aria-hidden="true"], [hidden]')) silent.remove();
  return copy.textContent ?? '';
}

async function checkedTheme(): Promise<string> {
  const group = await screen.findByRole('radiogroup', { name: 'Theme' });
  return spokenText(group.querySelector('[role="radio"][aria-checked="true"]'));
}

function updates(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'me.settings.update')
    .map((request) => request.body);
}

function recordLanguageSpans(): Attributes[] {
  const recorded: Attributes[] = [];
  const getTracer = vi.spyOn(trace, 'getTracer').mockImplementation(
    () =>
      ({
        startSpan: (name: string, options?: { attributes?: Attributes }) => {
          if (name === 'ok.language.preferenceChanged') recorded.push(options?.attributes ?? {});
          return { end: () => undefined };
        },
      }) as unknown as Tracer,
  );
  onTestFinished(() => getTracer.mockRestore());
  return recorded;
}

async function pickLanguage(h: PageHarness, option: string): Promise<void> {
  await h.user.click(await screen.findByRole('combobox', { name: 'Language' }));
  await h.user.click(await screen.findByRole('option', { name: option }));
  await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
}
function successToasts(): string[] {
  return shownNotices()
    .filter(({ type }) => type === 'success')
    .map(({ title }) => title ?? '');
}
async function focusTheme(option: string): Promise<void> {
  (await screen.findByRole('radio', { name: option, checked: true })).focus();
}

async function moveTheme(h: PageHarness, key: string, to: string): Promise<void> {
  await h.user.keyboard(key);
  await vi.waitFor(async () => expect(await checkedTheme()).toBe(to));
}

async function arrowThemeToDark(h: PageHarness): Promise<void> {
  await focusTheme('System');
  await moveTheme(h, '{ArrowRight}', 'Light');
  await moveTheme(h, '{ArrowRight}', 'Dark');
  await h.settled();
  expect(updates(h.fake)).toEqual([]);
}

async function focusLanguage(): Promise<HTMLElement> {
  const trigger = await screen.findByRole('combobox', { name: 'Language' });
  trigger.focus();
  await vi.waitFor(() =>
    expect(
      screen.getAllByRole('option', { name: /^(English|español)$/, hidden: true }),
    ).toHaveLength(2),
  );
  return trigger;
}

function languageShown(trigger: HTMLElement): string {
  return trigger.querySelector('[data-slot="select-value"]')?.textContent ?? '';
}

async function typeLanguage(h: PageHarness, key: string, match: string) {
  const trigger = await screen.findByRole('combobox', { name: 'Language' });
  await h.user.keyboard(key);
  await vi.waitFor(() => expect(languageShown(trigger)).toBe(match));
}

async function typeEnglishOnClosedLanguage(h: PageHarness): Promise<HTMLElement> {
  const trigger = await focusLanguage();
  await typeLanguage(h, 'e', 'English');
  await h.settled();
  expect(updates(h.fake)).toEqual([]);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  return trigger;
}

describe('language change telemetry', () => {
  test('picking a language records the change with both preferences', async () => {
    const spans = recordLanguageSpans();
    const h = await mountAccountPreferences();
    await pickLanguage(h, 'español');

    await vi.waitFor(() =>
      expect(spans).toEqual([{ 'ok.language.from': 'system', 'ok.language.to': 'es' }]),
    );
  });

  test('switching back to System is recorded as the sentinel', async () => {
    const spans = recordLanguageSpans();
    const h = await mountAccountPreferences({ settings: { 'appearance.language': 'en' } });
    await pickLanguage(h, 'System');

    await vi.waitFor(() =>
      expect(spans).toEqual([{ 'ok.language.from': 'en', 'ok.language.to': 'system' }]),
    );
  });

  test('re-picking the current language records nothing', async () => {
    const spans = recordLanguageSpans();
    const h = await mountAccountPreferences();
    await pickLanguage(h, 'English');
    await vi.waitFor(() => expect(spans).toHaveLength(1));

    await pickLanguage(h, 'English');

    expect(spans).toEqual([{ 'ok.language.from': 'system', 'ok.language.to': 'en' }]);
  });
});
describe("Follow the agent's edits on Appearance and editing", () => {
  function keepFollowChoiceInThisTest(): void {
    onTestFinished(() => {
      saveFollowFilePref(true);
      localStorage.removeItem('ok-acp-follow-file-v1');
    });
  }

  async function followSwitch(): Promise<HTMLElement> {
    const editor = await screen.findByRole('region', { name: 'Editor' });
    return within(editor).getByRole('switch', {
      name: "Follow the agent's edits",
      description: /^Follow agents to their edits, in this browser only/,
    });
  }

  test('turning it off keeps the choice in this browser, sends nothing to the account and names the change in one toast', async () => {
    keepFollowChoiceInThisTest();
    saveFollowFilePref(true);
    const h = await mountAccountPreferences();
    const follow = await followSwitch();
    expect(follow.getAttribute('aria-checked')).toBe('true');

    await h.user.click(follow);
    await h.settled();

    expect(follow.getAttribute('aria-checked')).toBe('false');
    expect(loadFollowFilePref()).toBe(false);
    expect(updates(h.fake)).toEqual([]);
    await vi.waitFor(() =>
      expect(successToasts()).toEqual(["Follow the agent's edits turned off"]),
    );
  });

  test('shows the choice this browser already holds', async () => {
    keepFollowChoiceInThisTest();
    saveFollowFilePref(false);
    const h = await mountAccountPreferences();
    const follow = await followSwitch();
    await h.settled();

    expect(follow.getAttribute('aria-checked')).toBe('false');
  });
});

describe('a keyboard move on a choice saves like typing', () => {
  test('arrowing through Theme shows each option, sends nothing, shows no toast and leaves the page as it was, and Enter then sends the last option once with one toast naming it', async () => {
    const h = await mountAccountPreferences({ settings: { 'appearance.theme': 'light' } });
    await focusTheme('Light');

    await moveTheme(h, '{ArrowLeft}', 'System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowRight}', 'Dark');
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect(successToasts()).toEqual([]);

    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
    await vi.waitFor(() => expect(successToasts()).toEqual(['Theme set to Dark']));
  });

  test('tabbing out of Theme after arrowing sends the last option once', async () => {
    const h = await mountAccountPreferences();
    await arrowThemeToDark(h);

    await h.user.tab();
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
  });

  test('arrowing away from the saved theme and back sends nothing when leaving the group', async () => {
    const h = await mountAccountPreferences();
    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowLeft}', 'System');

    await h.user.tab();
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
  });

  test('arrowing away from the saved theme and back, then another tab’s theme arriving as a read, shows that theme and leaving the group sends nothing', async () => {
    const h = await mountAccountPreferences();
    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowLeft}', 'System');
    await h.settled();
    expect(updates(h.fake)).toEqual([]);

    await h.set({ 'appearance.theme': 'dark' });
    await h.refresh();
    await vi.waitFor(async () => expect(await checkedTheme()).toBe('Dark'));
    const group = await screen.findByRole('radiogroup', { name: 'Theme' });
    expect(group.contains(document.activeElement)).toBe(true);

    await h.user.tab();
    expect(group.contains(document.activeElement)).toBe(false);
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect((await h.fake.accountSettings()).settings['appearance.theme'].value).toBe('dark');
    expect(await checkedTheme()).toBe('Dark');
  });

  test('Space on the theme the arrows reached sends it at once', async () => {
    const h = await mountAccountPreferences();
    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await h.settled();
    expect(updates(h.fake)).toEqual([]);

    await h.user.keyboard(' ');
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'light' } }]);
  });

  test('the section unmounting after arrowing through Theme sends the last option once', async () => {
    const h = await mountAccountPreferences();
    await arrowThemeToDark(h);

    cleanup();
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
  });

  test('closing the page after arrowing through Theme sends the last option once with keepalive, and leaving later sends nothing more', async () => {
    const h = await mountAccountPreferences();
    await arrowThemeToDark(h);

    act(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    expect(
      h.fake.requests.find(({ operation }) => operation === 'me.settings.update')?.keepalive,
    ).toBe(true);
    await h.user.tab();
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
  });

  test('typing on the closed Language list shows the match and sends nothing; Enter sends it once and keeps the list closed, and a later Enter opens it', async () => {
    const h = await mountAccountPreferences();
    const trigger = await typeEnglishOnClosedLanguage(h);

    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.language': 'en' } }]);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();

    await h.user.keyboard('{Enter}');
    expect(await screen.findByRole('listbox')).toBeTruthy();
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await h.settled();
    expect(updates(h.fake)).toHaveLength(1);
  });

  test('typing on the closed Language list and then leaving it sends the match once', async () => {
    const h = await mountAccountPreferences();
    await typeEnglishOnClosedLanguage(h);

    await h.user.tab();
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.language': 'en' } }]);
  });

  test('typing on the closed Language list, opening it from the keyboard and then clicking away sends the match once', async () => {
    const h = await mountAccountPreferences();
    const trigger = await typeEnglishOnClosedLanguage(h);
    await h.user.keyboard('{ArrowDown}');
    const listbox = await screen.findByRole('listbox');
    await vi.waitFor(() => expect(listbox.contains(document.activeElement)).toBe(true));
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect(languageShown(trigger)).toBe('English');

    await h.user.click(document.body, { position: { x: 4, y: 4 } });
    await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.language': 'en' } }]);
  });

  test('typing on the closed Language list, opening it from the keyboard and then tabbing out of it sends the match once', async () => {
    const h = await mountAccountPreferences();
    const trigger = await typeEnglishOnClosedLanguage(h);
    await h.user.keyboard('{ArrowDown}');
    const listbox = await screen.findByRole('listbox');
    await vi.waitFor(() => expect(listbox.contains(document.activeElement)).toBe(true));
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect(languageShown(trigger)).toBe('English');

    await h.user.tab();
    await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.language': 'en' } }]);
  });

  test('language telemetry records one change when a typed match is saved, not one per match', async () => {
    const spans = recordLanguageSpans();
    const h = await mountAccountPreferences();
    await focusLanguage();
    await typeLanguage(h, 'e', 'English');
    await typeLanguage(h, 'e', 'español');
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect(spans).toEqual([]);

    await h.user.keyboard('{Enter}');
    await vi.waitFor(() =>
      expect(spans).toEqual([{ 'ok.language.from': 'system', 'ok.language.to': 'es' }]),
    );
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.language': 'es' } }]);
  });
});

describe('Account Preferences in the default themes', () => {
  test.each(THEMES)(
    'every word of the page reads at AA contrast in the %s theme',
    async (theme) => {
      const viewport = { width: innerWidth, height: innerHeight };
      onTestFinished(() => page.viewport(viewport.width, viewport.height));
      await page.viewport(1280, 900);
      localStorage.setItem('ok-theme-v1', theme);
      const h = await mountAccountPreferences({ settings: { 'appearance.theme': theme } });
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.classList.toggle('light', theme === 'light');
      await screen.findByRole('radiogroup', { name: 'Theme' });
      await screen.findByRole('combobox', { name: 'Language' });
      await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
      expect(document.documentElement.classList.contains('dark')).toBe(theme === 'dark');
      const sections = ['Appearance and editing', 'Language', 'Editor'].map((name) =>
        screen.getByRole('region', { name }),
      );
      await parkPointerInCorner(h.user);
      for (const section of sections) expect(section.querySelector(':hover')).toBeNull();
      await settleAnimations();

      const reports = [];
      for (const section of sections) {
        section.scrollIntoView({ block: 'start' });
        await settleAnimations();
        reports.push(await colorContrastOf(section));
      }
      const report = {
        checked: reports.flatMap((each) => each.checked),
        failing: reports.flatMap((each) => each.failing),
        undetermined: reports.flatMap((each) => each.undetermined),
      };

      const evidence = JSON.stringify(report);
      expect(report.checked, evidence).toEqual(
        expect.arrayContaining([
          expect.stringContaining('>Dark<'),
          expect.stringContaining('>Language<'),
          expect.stringContaining('>Editor<'),
          expect.stringContaining('>Word wrap<'),
          expect.stringContaining('>Reuse one tab when clicking through the sidebars<'),
        ]),
      );
      expect(report.failing, evidence).toEqual([]);
      expect(report.undetermined, evidence).toEqual([]);
    },
  );
});

test('theme then language changed quickly both apply and each row ends saved', async () => {
  const h = await mountAccountPreferences();
  await screen.findByRole('radio', { name: 'System', checked: true });
  const held = h.fake.hold('me.settings.update');
  try {
    await h.user.click(screen.getByRole('radio', { name: 'Dark' }));
    await held.reached;
    await pickLanguage(h, 'English');
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Language' })).toHaveTextContent('English');
  } finally {
    held.release();
  }
  await h.settled();
  expect(updates(h.fake)).toEqual([
    { set: { 'appearance.theme': 'dark' } },
    { set: { 'appearance.language': 'en' } },
  ]);
  expect(await statusOf('Theme')).toBe('');
  expect(await statusOf('Language')).toBe('');
  const saved = await h.fake.accountSettings();
  expect(saved.settings['appearance.theme'].value).toBe('dark');
  expect(saved.settings['appearance.language'].value).toBe('en');
});

test('two choices change together: a refused theme reverts while the queued word wrap choice stays shown and saves', async () => {
  const h = await mountAccountPreferences();
  await screen.findByRole('radio', { name: 'System', checked: true });
  const held = h.fake.hold('me.settings.update', { phase: 'request' });
  h.fake.failNext('me.settings.update', { status: 403 });
  try {
    await h.user.click(screen.getByRole('radio', { name: 'Dark' }));
    await held.reached;
    await h.user.click(screen.getByRole('switch', { name: 'Word wrap' }));
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  } finally {
    held.release();
  }
  await h.settled();
  expect(screen.getByRole('radio', { name: 'System' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  expect(await statusOf('Theme')).toBe('Not saved');
  expect(await statusOf('Word wrap')).toBe('');
  const saved = await h.fake.accountSettings();
  expect(saved.settings['appearance.theme'].value).toBe('system');
  expect(saved.settings['editor.wordWrap'].value).toBe(false);
});

test('a read after another account signs in never displays that account’s values', async () => {
  const h = await mountAccountPreferences({ settings: { 'appearance.theme': 'light' } });
  await screen.findByRole('radio', { name: 'Light', checked: true });
  const ownAccount = h.fake.account;
  if (ownAccount === null) throw new Error('This test requires an account');
  h.fake.account = {
    ...ownAccount,
    userId: 'user_someone_else',
    email: 'someone.else@example.com',
  };
  await h.fake.changeAccountSettings({ 'appearance.theme': 'dark' });
  await h.refresh();
  expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Dark' })).not.toBeChecked();
  expect(screen.getByRole('heading', { name: 'Appearance and editing', level: 1 })).toBeVisible();
});

test('a theme save refused after another account signs in changes neither account', async () => {
  const h = await mountAccountPreferences({ settings: { 'appearance.theme': 'light' } });
  await screen.findByRole('radio', { name: 'Light', checked: true });
  const ownAccount = h.fake.account;
  if (ownAccount === null) throw new Error('This test requires an account');
  const held = h.fake.hold('me.settings.update', { phase: 'request' });
  try {
    await h.user.click(screen.getByRole('radio', { name: 'System' }));
    await held.reached;
    h.fake.account = {
      ...ownAccount,
      userId: 'user_someone_else',
      email: 'someone.else@example.com',
    };
    await h.fake.changeAccountSettings({ 'appearance.theme': 'dark' });
  } finally {
    held.release();
  }
  await h.settled();
  expect((await h.fake.accountSettings()).settings['appearance.theme'].value).toBe('dark');
  h.fake.account = ownAccount;
  expect((await h.fake.accountSettings()).settings['appearance.theme'].value).toBe('light');
  expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'system' } }]);
  expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Dark' })).not.toBeChecked();
});

test('the web keeps the saved theme when its broadcast read goes offline', async () => {
  const { fake, user } = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.theme': 'light' },
    true,
    { themeProvider: true },
  );
  await vi.waitFor(() => expect(document.documentElement.classList.contains('light')).toBe(true));
  const reply = fake.hold('me.settings.update');
  onTestFinished(reply.release);
  await user.click(await screen.findByRole('radio', { name: 'Dark' }));
  await reply.reached;

  const background = fake.hold('me.settings.get');
  onTestFinished(background.release);
  const publisher = new BroadcastChannel('ok-account-settings-v2');
  onTestFinished(() => publisher.close());
  publisher.postMessage({ changed: true });
  await background.reached;
  onTestFinished(fake.failEvery('me.settings.get', { answer: 'none', applied: false }));
  const settle = fake.hold('me.settings.get');
  onTestFinished(settle.release);
  const broadcastRead = fake.hold('me.settings.get');
  onTestFinished(broadcastRead.release);
  reply.release();
  await settle.reached;
  settle.release();
  await broadcastRead.reached;
  await vi.waitFor(() => expect(successToasts()).toContain('Theme set to Dark'));
  broadcastRead.release();

  await screen.findByText(/Using saved settings/);
  expect(screen.getByRole('group', { name: 'Theme' })).toMatchTextContent(/Dark$/);
  await vi.waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(true));
});

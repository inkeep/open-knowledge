import type {
  CloudSignOutPending,
  CloudSignOutPendingChoice,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { Messages } from '@lingui/core';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUser, page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  type PendingUploadsQuery,
  SIGN_OUT_COUNT_NOTICE_MS,
  SIGN_OUT_WAIT_POLL_MS,
  useSignOutPendingUploads,
} from './SignOutPendingUploadsDialog';

const VIEWPORTS = [
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
] as const;

const PHASES = ['online choose', 'offline choose', 'waiting'] as const;

const LOCALES = {
  en: { signOut: 'Sign out', wait: 'Wait for uploads' },
  es: { signOut: 'Sign out', wait: 'Esperar a que se suban' },
} as const;

type Phase = (typeof PHASES)[number];
type Locale = keyof typeof LOCALES;

afterEach(() => {
  act(() => i18n.activate(FALLBACK_LOCALE));
});

async function openDialog(phase: Phase, locale: Locale): Promise<HTMLElement> {
  if (locale !== FALLBACK_LOCALE) {
    i18n.load(locale, spanishCatalog.messages as unknown as Messages);
    act(() => i18n.activate(locale));
  }
  const pending: CloudSignOutPending = {
    pending: 3,
    uploading: 2,
    online: phase !== 'offline choose',
  };
  renderWithI18n(<ChoiceHarness query={async () => pending} proceed={() => {}} />);
  await userEvent.click(screen.getByRole('button', { name: LOCALES[locale].signOut }));
  const content = await screen.findByTestId('sign-out-pending-uploads');
  if (phase === 'waiting') {
    await userEvent.click(screen.getByRole('button', { name: LOCALES[locale].wait }));
  }
  const expected = phase === 'waiting' ? 'waiting' : 'choose';
  await waitFor(() => expect(content.dataset.phase).toBe(expected));
  await Promise.all(content.getAnimations({ subtree: true }).map((motion) => motion.finished));
  return content;
}

function footerButtons(content: HTMLElement): HTMLButtonElement[] {
  const footer = content.querySelector<HTMLElement>('[data-slot="alert-dialog-footer"]');
  if (footer === null) throw new Error('the dialog has no footer');
  return Array.from(footer.querySelectorAll('button'));
}

function placement(button: HTMLButtonElement, content: HTMLElement) {
  const box = button.getBoundingClientRect();
  const bounds = content.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return {
    label: button.textContent,
    insideDialog:
      box.left >= bounds.left &&
      box.right <= bounds.right &&
      box.top >= bounds.top &&
      box.bottom <= bounds.bottom,
    labelClipped: button.scrollWidth > button.clientWidth,
    hitLands: button.disabled ? 'in the dialog footer' : 'on the button',
    hit:
      hit !== null &&
      (button.disabled ? button.parentElement === hit : button === hit || button.contains(hit)),
  };
}

describe('the sign-out warning footer', () => {
  for (const locale of Object.keys(LOCALES) as Locale[]) {
    for (const { width, height } of VIEWPORTS) {
      for (const phase of PHASES) {
        test(`every ${phase} choice in ${locale} sits inside the dialog and takes its own click at ${width}x${height}`, async () => {
          await page.viewport(width, height);
          const content = await openDialog(phase, locale);
          const buttons = footerButtons(content);

          expect(buttons.length).toBe(phase === 'waiting' ? 2 : 4);
          expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
          for (const button of buttons) {
            const seen = placement(button, content);
            expect(seen).toEqual({
              label: seen.label,
              insideDialog: true,
              labelClipped: false,
              hitLands: seen.hitLands,
              hit: true,
            });
          }
        });
      }
    }
  }
});

function ChoiceHarness({
  query,
  proceed,
}: {
  readonly query: PendingUploadsQuery;
  readonly proceed: (choice: CloudSignOutPendingChoice) => void;
}) {
  const { confirm, dialog } = useSignOutPendingUploads(query);
  return (
    <>
      {dialog}
      <Button onClick={() => confirm(proceed)}>Sign out</Button>
    </>
  );
}

async function startSignOut(query: PendingUploadsQuery) {
  const choices: CloudSignOutPendingChoice[] = [];
  renderWithI18n(<ChoiceHarness query={query} proceed={(choice) => choices.push(choice)} />);
  await browserUser.click(screen.getByRole('button', { name: 'Sign out' }));
  return choices;
}

describe('the sign-out warning choices', () => {
  test('signs out without asking when nothing is pending', async () => {
    const choices = await startSignOut(async () => ({ pending: 0, uploading: 0, online: true }));

    await expect.poll(() => choices).toEqual(['keep']);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('signs out without asking when counting uploads fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const choices = await startSignOut(async () => {
      throw new Error('main went away');
    });

    await expect.poll(() => choices).toEqual(['keep']);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test.each([
    { label: 'Keep for next time', choice: 'keep' },
    { label: 'Discard files', choice: 'discard' },
  ])('shows the count, focuses Keep, and signs out after $label', async ({ label, choice }) => {
    const choices = await startSignOut(async () => ({ pending: 2, uploading: 2, online: true }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain("2 files from this account haven't finished uploading.");
    const keep = screen.getByRole('button', { name: 'Keep for next time' });
    await expect.poll(() => document.activeElement).toBe(keep);
    expect(choices).toEqual([]);

    await browserUser.click(screen.getByRole('button', { name: label }));

    await expect.poll(() => choices).toEqual([choice]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  test('offline, Wait and Discard are disabled and the pending files can be kept', async () => {
    const choices = await startSignOut(async () => ({ pending: 1, uploading: 1, online: false }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain("1 file from this account hasn't finished uploading.");
    expect(dialog.textContent).toContain("You're offline, so they can only be kept for next time.");
    expect(screen.getByRole('button', { name: 'Discard files' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Wait for uploads' })).toBeDisabled();

    await browserUser.click(screen.getByRole('button', { name: 'Keep for next time' }));

    await expect.poll(() => choices).toEqual(['keep']);
  });

  test('Stay signed in closes the question without signing out', async () => {
    const choices = await startSignOut(async () => ({ pending: 3, uploading: 3, online: true }));

    await browserUser.click(await screen.findByRole('button', { name: 'Stay signed in' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(choices).toEqual([]);
  });

  test('Sign out now keeps the files that remain while waiting', async () => {
    const choices = await startSignOut(async () => ({ pending: 2, uploading: 2, online: true }));

    await browserUser.click(await screen.findByRole('button', { name: 'Wait for uploads' }));
    await browserUser.click(await screen.findByRole('button', { name: 'Sign out now' }));

    await expect.poll(() => choices).toEqual(['keep']);
  });

  test('Wait signs out at once when no files are still uploading', async () => {
    const choices = await startSignOut(async () => ({ pending: 2, uploading: 0, online: true }));

    await browserUser.click(await screen.findByRole('button', { name: 'Wait for uploads' }));

    await expect.poll(() => choices).toEqual(['keep']);
  });
});

interface ScriptedCount {
  readonly query: PendingUploadsQuery;
  readonly asked: () => number;
  answer(pending: CloudSignOutPending): Promise<void>;
}

function scriptedCount(): ScriptedCount {
  const waiting: ((pending: CloudSignOutPending) => void)[] = [];
  let asked = 0;
  return {
    query: () => {
      asked += 1;
      return new Promise((resolve) => waiting.push(resolve));
    },
    asked: () => asked,
    answer: async (pending) => {
      const next = waiting.shift();
      if (next === undefined) throw new Error('no count is waiting for an answer');
      await act(async () => next(pending));
    },
  };
}

async function flushAnswers(): Promise<void> {
  await act(async () => {});
}

async function tick(intervals: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(SIGN_OUT_WAIT_POLL_MS * intervals));
}

async function waitingOver(count: ScriptedCount): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await count.answer({ pending: 2, uploading: 2, online: true });
  await userEvent.click(await screen.findByRole('button', { name: 'Wait for uploads' }));
  await tick(1);
  expect(count.asked()).toBe(2);
}

describe('the sign-out warning over time', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('Wait focuses Sign out now and announces uploads until only refused files remain', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const count = scriptedCount();
    const choices = await startSignOut(count.query);
    await count.answer({ pending: 3, uploading: 2, online: true });
    const wait = await screen.findByRole('button', { name: 'Wait for uploads' });
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');

    await browserUser.click(wait);
    const signOutNow = await screen.findByRole('button', { name: 'Sign out now' });
    await expect.poll(() => document.activeElement).toBe(signOutNow);
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('2 files are still uploading.');

    await tick(1);
    await count.answer({ pending: 2, uploading: 1, online: true });
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('1 file is still uploading.');
    expect(choices).toEqual([]);

    await tick(1);
    await count.answer({ pending: 1, uploading: 0, online: true });
    expect(choices).toEqual(['keep']);
  });

  test('Stay signed in while a count of the waiting uploads is still out neither signs out nor reopens the warning when that count answers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const choices: CloudSignOutPendingChoice[] = [];
    const count = scriptedCount();
    renderWithI18n(
      <ChoiceHarness query={count.query} proceed={(choice) => choices.push(choice)} />,
    );

    await waitingOver(count);
    await userEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    await count.answer({ pending: 1, uploading: 0, online: true });
    await tick(3);

    expect(choices).toEqual([]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(count.asked()).toBe(2);
  });

  test('a waiting count that is slow to answer is not asked again over it, and its answer still ends the wait', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const choices: CloudSignOutPendingChoice[] = [];
    const count = scriptedCount();
    renderWithI18n(
      <ChoiceHarness query={count.query} proceed={(choice) => choices.push(choice)} />,
    );

    await waitingOver(count);
    await tick(3);
    expect(count.asked()).toBe(2);

    await count.answer({ pending: 1, uploading: 0, online: true });
    expect(choices).toEqual(['keep']);
  });

  test('a count that is slow to answer says what it is waiting for, and Stay signed in drops its answer', async () => {
    const choices: CloudSignOutPendingChoice[] = [];
    const count = scriptedCount();
    renderWithI18n(
      <ChoiceHarness query={count.query} proceed={(choice) => choices.push(choice)} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const dialog = await screen.findByRole(
      'alertdialog',
      {},
      { timeout: SIGN_OUT_COUNT_NOTICE_MS * 5 },
    );
    expect(dialog.textContent).toContain('Checking for unfinished uploads');
    expect(dialog.textContent).toContain(
      "If you sign out now, any that haven't finished stay on this device",
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sign out now' })),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    await count.answer({ pending: 0, uploading: 0, online: true });
    await flushAnswers();

    expect(choices).toEqual([]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  test('a slow count turns into the question once it answers, with Keep focused and the count announced', async () => {
    const count = scriptedCount();
    renderWithI18n(<ChoiceHarness query={count.query} proceed={() => {}} />);

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('alertdialog', {}, { timeout: SIGN_OUT_COUNT_NOTICE_MS * 5 });
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    await count.answer({ pending: 2, uploading: 2, online: true });

    const content = screen.getByTestId('sign-out-pending-uploads');
    await waitFor(() => expect(content.dataset.phase).toBe('choose'));
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe("2 files from this account haven't finished uploading.");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Keep for next time' }),
      ),
    );
  });

  test('focus on Stay signed in stays there when a slow count turns into the question', async () => {
    const choices: CloudSignOutPendingChoice[] = [];
    const count = scriptedCount();
    renderWithI18n(
      <ChoiceHarness query={count.query} proceed={(choice) => choices.push(choice)} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('alertdialog', {}, { timeout: SIGN_OUT_COUNT_NOTICE_MS * 5 });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sign out now' })),
    );
    await userEvent.tab();
    const stay = screen.getByRole('button', { name: 'Stay signed in' });
    expect(document.activeElement).toBe(stay);
    await count.answer({ pending: 2, uploading: 2, online: true });

    await waitFor(() =>
      expect(screen.getByTestId('sign-out-pending-uploads').dataset.phase).toBe('choose'),
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stay signed in' }));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(choices).toEqual([]);
  });

  test('pressing Sign out again while the first count is out signs out once', async () => {
    const choices: CloudSignOutPendingChoice[] = [];
    const count = scriptedCount();
    renderWithI18n(
      <ChoiceHarness query={count.query} proceed={(choice) => choices.push(choice)} />,
    );

    const signOut = screen.getByRole('button', { name: 'Sign out' });
    await userEvent.click(signOut);
    await userEvent.click(signOut);
    await count.answer({ pending: 0, uploading: 0, online: true });
    await flushAnswers();

    expect(choices).toEqual(['keep']);
    expect(count.asked()).toBe(1);
  });

  test('while waiting, a count that finds the device offline says and announces that the files cannot finish until it reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const count = scriptedCount();
    renderWithI18n(<ChoiceHarness query={count.query} proceed={() => {}} />);

    await waitingOver(count);
    expect(screen.getByRole('alertdialog').textContent).toContain(
      "You'll be signed out once uploads finish.",
    );
    await count.answer({ pending: 2, uploading: 2, online: false });

    const offline =
      "You're offline, so they can't finish until you reconnect. Sign out now to keep them for next time.";
    expect(screen.getByRole('alertdialog').textContent).toContain(offline);
    expect(screen.getByRole('status').textContent).toBe(`2 files are still uploading. ${offline}`);
    expect(screen.getByRole('button', { name: 'Sign out now' })).toBeDefined();
  });
});

import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { act, cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OpenInDesktopButton } from './OpenInDesktopButton';

const BRAIN_ID = '11111111-2222-3333-4444-555555555555';
const UNCLAIMED_SCHEME_HANDOFF_URL =
  'okprobe-unclaimed-7f3a://brain?brain=https%3A%2F%2Fapp.openknowledge.com%2Fbrains%2F11111111-2222-3333-4444-555555555555&path=notes.md';
const CLOUD_DESKTOP_DOWNLOAD = 'https://openknowledge.ai/download/cloud';

vi.mock('@/lib/cloud-desktop-handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-desktop-handoff')>()),
  cloudDesktopHandoffUrl: () => UNCLAIMED_SCHEME_HANDOFF_URL,
}));

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

function renderOpenInDesktop(followedBy?: ReactNode): HTMLElement {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  onTestFinished(() => meta.remove());
  setBrowserBrainId(BRAIN_ID);
  renderWithI18n(
    <TooltipProvider>
      <OpenInDesktopButton doc="notes" />
      {followedBy}
    </TooltipProvider>,
  );
  const link = screen.getByRole('link', { name: 'Open in Desktop' });
  expect(link.getAttribute('href')).toBe(UNCLAIMED_SCHEME_HANDOFF_URL);
  return link;
}

function cloudDesktopDownloadLinks(): HTMLElement[] {
  return screen.queryAllByRole('link').filter((link) => {
    const href = link.getAttribute('href');
    if (href === null) return false;
    const url = new URL(href, window.location.href);
    return `${url.origin}${url.pathname}` === CLOUD_DESKTOP_DOWNLOAD;
  });
}

test('offers the Cloud desktop download when no app takes the link and the page keeps focus', async () => {
  const link = renderOpenInDesktop();
  const pageBefore = window.location.href;

  await userEvent.click(link);

  expect(window.location.href).toBe(pageBefore);
  expect(document.hasFocus()).toBe(true);
  expect(document.visibilityState).toBe('visible');
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBeGreaterThan(0);
});

test('tags the offered download as coming from Open in Desktop', async () => {
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);

  const download = new URL(theDownloadOffer().getAttribute('href') ?? '', window.location.href);
  expect(download.searchParams.get('utm_content')).toBe('open-in-desktop');
});

test('keeps the download offer up when the page loses focus, since a browser launch prompt can take focus without any app', async () => {
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  onTestFinished(() => hasFocus.mockRestore());
  act(() => {
    window.dispatchEvent(new FocusEvent('blur'));
  });

  expect(link.getAttribute('aria-expanded')).toBe('true');
  expect(cloudDesktopDownloadLinks()).toHaveLength(1);
});

const NOT_INSTALLED_HINT = "Looks like the desktop app isn't installed yet.";
const HINT_DELAY_MS = 2500;

test('says the desktop app looks not installed and moves focus to the download when the page keeps focus', async () => {
  useControlledTime();
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  expect(screen.queryByText(NOT_INSTALLED_HINT)).toBeNull();
  await advanceTime(HINT_DELAY_MS);

  expect(document.visibilityState).toBe('visible');
  expect(screen.getByText(NOT_INSTALLED_HINT)).toBeTruthy();
  await expect.element(theDownloadOffer()).toHaveFocus();
});

type OfferWording = { titledOpenInDesktop: boolean; saysNotInstalled: boolean };

const NOT_INSTALLED_WORDING: OfferWording = { titledOpenInDesktop: true, saysNotInstalled: true };

function whatTheOfferSays(): OfferWording {
  return {
    titledOpenInDesktop: screen.queryByRole('dialog', { name: 'Open in Desktop' }) !== null,
    saysNotInstalled: screen.queryByText(NOT_INSTALLED_HINT) !== null,
  };
}

function recordWhatTheOfferSaysWhenFocusArrives(target: HTMLElement): OfferWording[] {
  const seen: OfferWording[] = [];
  const record = () => {
    seen.push(whatTheOfferSays());
  };
  target.addEventListener('focus', record);
  onTestFinished(() => target.removeEventListener('focus', record));
  return seen;
}

test('stops saying it is opening the desktop app before it moves focus to the download', async () => {
  useControlledTime();
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  expect(screen.getByRole('dialog', { name: 'Opening in the desktop app' })).toBeTruthy();
  const seenWhenFocusArrives = recordWhatTheOfferSaysWhenFocusArrives(theDownloadOffer());
  await advanceTime(HINT_DELAY_MS);

  expect(seenWhenFocusArrives).toEqual([NOT_INSTALLED_WORDING]);
  expect(screen.getByText(NOT_INSTALLED_HINT)).toBeTruthy();
  expect(screen.getByRole('dialog', { name: 'Open in Desktop' })).toBeTruthy();
  expect(screen.queryByText('Opening in the desktop app')).toBeNull();
});

function recordWhatTheOfferSaysWhileItCloses(): OfferWording[] {
  const seen: OfferWording[] = [];
  const observer = new MutationObserver(() => {
    if (screen.queryByRole('dialog')?.hasAttribute('data-closed')) seen.push(whatTheOfferSays());
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  onTestFinished(() => observer.disconnect());
  return seen;
}

test('keeps saying the app looks not installed while the offer closes on Escape, and asks afresh on the next click', async () => {
  useControlledTime();
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  await advanceTime(HINT_DELAY_MS);
  expect(whatTheOfferSays()).toEqual(NOT_INSTALLED_WORDING);
  const seenWhileClosing = recordWhatTheOfferSaysWhileItCloses();
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => cloudDesktopDownloadLinks()).toEqual([]);

  expect(seenWhileClosing).not.toEqual([]);
  expect(
    seenWhileClosing.filter(
      (wording) => !(wording.titledOpenInDesktop && wording.saysNotInstalled),
    ),
  ).toEqual([]);

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  expect(screen.getByRole('dialog', { name: 'Opening in the desktop app' })).toBeTruthy();
  expect(screen.queryByText(NOT_INSTALLED_HINT)).toBeNull();
});

test('does not say the desktop app looks not installed when the page loses focus after the click', async () => {
  useControlledTime();
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  act(() => {
    window.dispatchEvent(new FocusEvent('blur'));
  });
  await advanceTime(HINT_DELAY_MS);

  expect(screen.queryByText(NOT_INSTALLED_HINT)).toBeNull();
  expect(cloudDesktopDownloadLinks()).toHaveLength(1);
});

test('takes back the not-installed hint when the page loses focus after it shows', async () => {
  useControlledTime();
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  await advanceTime(HINT_DELAY_MS);
  expect(screen.getByText(NOT_INSTALLED_HINT)).toBeTruthy();
  act(() => {
    window.dispatchEvent(new FocusEvent('blur'));
  });

  expect(screen.queryByText(NOT_INSTALLED_HINT)).toBeNull();
  expect(cloudDesktopDownloadLinks()).toHaveLength(1);
});

test('clears the not-installed hint when Open in Desktop is clicked again and checks again for another 2.5 seconds', async () => {
  useControlledTime();
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  await advanceTime(HINT_DELAY_MS);
  expect(screen.getByText(NOT_INSTALLED_HINT)).toBeTruthy();
  await userEvent.click(link);

  expect(link.getAttribute('aria-expanded')).toBe('true');
  expect(screen.queryByText(NOT_INSTALLED_HINT)).toBeNull();
  await advanceTime(HINT_DELAY_MS);
  expect(screen.getByText(NOT_INSTALLED_HINT)).toBeTruthy();
});

function recordWhetherTheBrowserMayFollowEachClick(): boolean[] {
  const followable: boolean[] = [];
  const record = (event: MouseEvent) => {
    followable.push(!event.defaultPrevented);
  };
  window.addEventListener('click', record);
  onTestFinished(() => window.removeEventListener('click', record));
  return followable;
}

test('leaves a pointer click on Open in Desktop to the browser so it can hand the link to the desktop app', async () => {
  const link = renderOpenInDesktop();
  const followable = recordWhetherTheBrowserMayFollowEachClick();

  await userEvent.click(link);

  expect(followable).toEqual([true]);
});

test('leaves Enter on Open in Desktop to the browser so it can hand the link to the desktop app', async () => {
  const link = renderOpenInDesktop();
  const followable = recordWhetherTheBrowserMayFollowEachClick();

  link.focus();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  expect(followable).toEqual([true]);
});

function recordWhetherTheBrowserMayActOnEachSpaceKeydown(): boolean[] {
  const actionable: boolean[] = [];
  const record = (event: KeyboardEvent) => {
    if (event.key === ' ') actionable.push(!event.defaultPrevented);
  };
  window.addEventListener('keydown', record);
  onTestFinished(() => window.removeEventListener('keydown', record));
  return actionable;
}

test('leaves Space on Open in Desktop to the link, so only Enter hands it to the desktop app', async () => {
  const link = renderOpenInDesktop();
  const followable = recordWhetherTheBrowserMayFollowEachClick();
  const spaceDefaults = recordWhetherTheBrowserMayActOnEachSpaceKeydown();

  link.focus();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard(' ');
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  expect(followable).toEqual([true]);
  expect(spaceDefaults).toEqual([true]);
});

function theDownloadOffer(): HTMLElement {
  const [offer] = cloudDesktopDownloadLinks();
  if (offer === undefined) throw new Error('the Cloud desktop download is not offered');
  return offer;
}

test('lets a keyboard user open the offer with Enter, Tab to the download, and Tab on to the next control', async () => {
  const link = renderOpenInDesktop(<button type="button">Next control</button>);

  link.focus();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  await userEvent.tab();
  await expect.element(theDownloadOffer()).toHaveFocus();
  await userEvent.tab();

  await expect.element(screen.getByRole('button', { name: 'Next control' })).toHaveFocus();
});

test('closes the offer with Escape and returns focus to Open in Desktop', async () => {
  const link = renderOpenInDesktop();

  link.focus();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  await userEvent.tab();
  await expect.element(theDownloadOffer()).toHaveFocus();
  await userEvent.keyboard('{Escape}');

  await expect.poll(() => cloudDesktopDownloadLinks()).toEqual([]);
  await expect.element(link).toHaveFocus();
});

test('keeps the offer up when Open in Desktop is clicked again', async () => {
  const link = renderOpenInDesktop();

  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);
  await userEvent.click(link);

  expect(link.getAttribute('aria-expanded')).toBe('true');
  expect(cloudDesktopDownloadLinks()).toHaveLength(1);
});

test('does not reopen the offer by itself when Open in Desktop is hidden and shown again', async () => {
  const link = renderOpenInDesktop();
  await userEvent.click(link);
  await expect.poll(() => cloudDesktopDownloadLinks().length).toBe(1);

  onTestFinished(() => presentPendingBrain(null));
  act(() => presentPendingBrain(BRAIN_ID));
  expect(screen.queryByRole('link', { name: 'Open in Desktop' })).toBeNull();
  act(() => presentPendingBrain(null));

  const shownAgain = screen.getByRole('link', { name: 'Open in Desktop' });
  expect(shownAgain.getAttribute('aria-expanded')).toBe('false');
  expect(cloudDesktopDownloadLinks()).toEqual([]);
});

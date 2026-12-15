import { parseCloudDesktopLink } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { showSoleDocument } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { OpenInDesktopButton } from './OpenInDesktopButton';
import { OUTLINE_NAV_EVENT } from './OutlinePanel';

const BRAIN_ID = '11111111-2222-3333-4444-555555555555';
const originalDesktop = window.okDesktop;

function browser(userAgent: string, platform: string, maxTouchPoints = 0): void {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: maxTouchPoints });
}

function Tooltips({ children }: { children: ReactNode }) {
  return <TooltipProvider delayDuration={0}>{children}</TooltipProvider>;
}

const LAUNCH_TRACKER = 'projects/ok-cloud/launch-tracker';
const LAUNCH_TRACKER_PATH = storedDocumentPath('projects/ok-cloud/launch-tracker.md');

function listDocument(docName: string, path: string): void {
  onTestFinished(showSoleDocument(docName, storedDocumentPath(path)));
}

function renderButton(ui: ReactElement) {
  return render(ui, { wrapper: Tooltips });
}

beforeEach(() => {
  const environment = globalThis as unknown as {
    jsdom: { reconfigure(options: { url: string }): void };
  };
  environment.jsdom.reconfigure({ url: 'https://app.openknowledge.com/inkeep/standups' });
  window.okDesktop = undefined;
  window.history.replaceState(null, '', '/inkeep/standups');
  setBrowserBrainId(BRAIN_ID);
  browser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel');
  listDocument('notes', 'notes.md');
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  window.okDesktop = originalDesktop;
  vi.restoreAllMocks();
});

describe('explicit one-way Cloud browser handoff', () => {
  test('offers desktop Linux the current document and heading without leaving the browser', () => {
    browser('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64', 5);
    const doc = LAUNCH_TRACKER;
    listDocument(doc, LAUNCH_TRACKER_PATH);
    window.location.hash = hashFromDocPath(LAUNCH_TRACKER_PATH, 'linux-heading');
    renderButton(<OpenInDesktopButton doc={doc} />);
    const link = screen.getByRole('link', { name: 'Open in Desktop' });
    const before = window.location.href;
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    expect(parseCloudDesktopLink(link.getAttribute('href') ?? '')).toEqual({
      projectUrl: `https://app.openknowledge.com/brains/${BRAIN_ID}`,
      destination: { path: LAUNCH_TRACKER_PATH, anchor: 'linux-heading' },
    });
    expect(window.location.href).toBe(before);
  });
  test('keeps the native href current after the existing outline navigation event', () => {
    const doc = LAUNCH_TRACKER;
    listDocument(doc, LAUNCH_TRACKER_PATH);
    window.location.hash = hashFromDocPath(LAUNCH_TRACKER_PATH, 'initial');
    renderButton(<OpenInDesktopButton doc={doc} />);
    act(() => {
      pushHashWithoutNavigation(hashFromDocPath(LAUNCH_TRACKER_PATH, 'current-outline-heading'));
      window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT));
    });
    expect(
      parseCloudDesktopLink(
        screen.getByRole('link', { name: 'Open in Desktop' }).getAttribute('href') ?? '',
      )?.destination,
    ).toEqual({
      path: LAUNCH_TRACKER_PATH,
      anchor: 'current-outline-heading',
    });
  });
  test.each(['pointerDown', 'auxClick', 'contextMenu', 'keyDown'] as const)(
    'refreshes native %s targets after a heading pushState without a rerender',
    (activation) => {
      const doc = LAUNCH_TRACKER;
      listDocument(doc, LAUNCH_TRACKER_PATH);
      window.location.hash = hashFromDocPath(LAUNCH_TRACKER_PATH, 'initial');
      renderButton(<OpenInDesktopButton doc={doc} />);
      const link = screen.getByRole('link', { name: 'Open in Desktop' });
      pushHashWithoutNavigation(hashFromDocPath(LAUNCH_TRACKER_PATH, 'new-section'));
      link.addEventListener(
        activation === 'keyDown' ? 'keydown' : activation.toLowerCase(),
        (event) => event.preventDefault(),
      );
      if (activation === 'auxClick') {
        fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
      } else {
        fireEvent[activation](link, { button: 1, key: 'ContextMenu' });
      }
      expect(parseCloudDesktopLink(link.getAttribute('href') ?? '')?.destination).toEqual({
        path: LAUNCH_TRACKER_PATH,
        anchor: 'new-section',
      });
    },
  );
  test('keeps the Browser usable and refreshes the heading at the explicit click', () => {
    const doc = LAUNCH_TRACKER;
    listDocument(doc, LAUNCH_TRACKER_PATH);
    window.location.hash = hashFromDocPath(LAUNCH_TRACKER_PATH, 'initial');
    renderButton(<OpenInDesktopButton doc={doc} />);
    const link = screen.getByRole('link', { name: 'Open in Desktop' });
    expect(parseCloudDesktopLink(link.getAttribute('href') ?? '')?.destination).toEqual({
      path: LAUNCH_TRACKER_PATH,
      anchor: 'initial',
    });
    window.location.hash = hashFromDocPath(LAUNCH_TRACKER_PATH, 'launch-gates');
    const before = window.location.href;
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    expect(parseCloudDesktopLink(link.getAttribute('href') ?? '')).toEqual({
      projectUrl: `https://app.openknowledge.com/brains/${BRAIN_ID}`,
      destination: { path: LAUNCH_TRACKER_PATH, anchor: 'launch-gates' },
    });
    expect(window.location.href).toBe(before);
    expect(screen.getByRole('link', { name: 'Open in Desktop' })).toBe(link);
  });

  test.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile', 'iPhone', 5],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 'MacIntel', 5],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32', 0],
  ])(
    'offers no native action on mobile or unsupported clients %s',
    (userAgent, platform, maxTouchPoints) => {
      browser(userAgent, platform, maxTouchPoints);
      const before = window.location.href;
      renderButton(<OpenInDesktopButton doc="notes" />);
      expect(screen.queryByRole('link')).toBeNull();
      expect(window.location.href).toBe(before);
    },
  );

  test('shows an icon whose name appears as a tooltip on hover, with no visible label', async () => {
    const user = userEvent.setup();
    renderButton(<OpenInDesktopButton doc="notes" />);
    const link = screen.getByRole('link', { name: 'Open in Desktop' });
    expect(link.querySelector('svg')).not.toBeNull();
    expect(link.querySelector('.sr-only')?.textContent).toBe('Open in Desktop');
    expect(screen.queryByRole('tooltip')).toBeNull();

    await user.hover(link);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Open in Desktop');
  });

  test('waits for the canonical project ID without offering an alias as identity', () => {
    setBrowserBrainId(null);
    renderButton(<OpenInDesktopButton doc="notes" />);
    expect(screen.queryByRole('link')).toBeNull();
    act(() => setBrowserBrainId(BRAIN_ID));
    expect(screen.getByRole('link', { name: 'Open in Desktop' })).toBeTruthy();
  });

  test('does not show the action on local pages or without an active document', () => {
    window.history.replaceState(null, '', '/');
    const { rerender } = renderButton(<OpenInDesktopButton doc="notes" />);
    expect(screen.queryByRole('link')).toBeNull();
    window.history.replaceState(null, '', '/inkeep/standups');
    rerender(<OpenInDesktopButton doc={null} />);
    expect(screen.queryByRole('link')).toBeNull();
  });
  test('does not offer Desktop-to-browser or native-open actions inside Desktop', () => {
    Object.defineProperty(window, 'okDesktop', { configurable: true, value: {} });
    renderButton(<OpenInDesktopButton doc="notes" />);
    expect(screen.queryByRole('link')).toBeNull();
  });
});

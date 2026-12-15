import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { fireEvent } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { DESKTOP_WINDOW_PLATFORM } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { accessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  type LiveRegionEvent,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { requestTerminalCommandLaunch } from './handoff/terminal-launch-events';
import { paneButton, paneUnit } from './pane-window.test-helper';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const signInChat: ThreadInfo = {
  threadId: 'sign-in-chat',
  agent: { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
  title: 'Weekly notes',
  status: 'auth_required',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: 0,
  archived: false,
};

const announcement = 'Opened a terminal to sign in to Claude';
const QUEUE_SETTLED_MS = 1_000;
const QUEUE_DRAINED_WITHIN_MS = 5_000;
const MOVED_LEFT = /^Moved .+ to position 1 of \d$/;

const exposed = (element: HTMLElement): boolean =>
  element.closest('[inert]') === null && element.checkVisibility();

async function heardText(): Promise<string[]> {
  const nodes = await accessibilityNodes();
  return nodes
    .filter((node) => node.ignored !== true && node.role?.value === 'StaticText')
    .map((node) => String(node.name?.value ?? ''));
}

async function openChatAwaitingSignIn(viewport: { width: number; height: number }) {
  const { terminal, requests } = trackedTerminalPaneAnswers();
  await openBrainWindow({ terminal, viewport, documents: ['note.md'], threads: [signInChat] });
  const agents = paneButton('Agents');
  if (agents.element().getAttribute('aria-pressed') !== 'true') await agents.click();
  await expect
    .element(page.getByRole('region', { name: 'Agent panel', exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole('tab', { name: /^Weekly notes\b/ })).toBeVisible();
  return requests;
}

function signInInTerminal() {
  requestTerminalCommandLaunch({
    command: { executable: 'claude', args: ['/login'] },
    label: 'Log in',
    signInThreadId: signInChat.threadId,
  });
}

function dockAnnouncer(): HTMLElement {
  const announcer = paneUnit('terminal').querySelector<HTMLElement>(
    '[data-testid="terminal-reorder-announcer"]',
  );
  if (announcer === null) throw new Error('The terminal dock has no announcer');
  return announcer;
}

function terminalTabs(): string[] {
  return [...paneUnit('terminal').querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]')].map(
    (tab) => tab.dataset.tabId ?? '',
  );
}

function textsWritten(events: readonly LiveRegionEvent[], element: Element): string[] {
  return events
    .filter((event) => event.kind === 'write' && event.element === element)
    .map((event) => event.state.text);
}

test.each([
  { layout: 'one pane at a time', viewport: { width: 700, height: 900 }, agentsStayShown: false },
  { layout: 'side by side', viewport: { width: 1600, height: 900 }, agentsStayShown: true },
])(
  'opening a terminal to sign in is announced outside the agent panel, with panes $layout',
  async ({ viewport, agentsStayShown }) => {
    await openChatAwaitingSignIn(viewport);
    const regions = recordLiveRegions();

    signInInTerminal();

    await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
    const announcer = dockAnnouncer();
    await expect
      .poll(() => announcer.textContent, { timeout: QUEUE_DRAINED_WITHIN_MS })
      .toBe(announcement);
    await expect.poll(heardText, { timeout: 5_000 }).toContain(announcement);
    expect(arrivalOf(regions(), announcer, announcement)).toBe(AFTER_EMPTY_FRAME);
    expect(exposed(paneUnit('agents'))).toBe(agentsStayShown);
    expect(announcer.getAttribute('aria-live')).toBe('polite');
    expect(paneUnit('agents').contains(announcer)).toBe(false);
  },
);

test('each terminal opened to sign in is announced once, in the order they opened', async () => {
  const requests = await openChatAwaitingSignIn({ width: 700, height: 900 });
  const regions = recordLiveRegions();

  signInInTerminal();
  await expect.poll(() => terminalTabs().length, { interval: 5 }).toBe(1);
  signInInTerminal();

  await expect.poll(() => new Set(terminalTabs()).size).toBe(2);
  const announcer = dockAnnouncer();
  await expect
    .poll(() => textsWritten(regions(), announcer).filter((text) => text === announcement).length, {
      timeout: QUEUE_DRAINED_WITHIN_MS,
    })
    .toBe(2);
  await new Promise((resolve) => setTimeout(resolve, QUEUE_SETTLED_MS));
  expect(textsWritten(regions(), announcer)).toEqual(['', announcement, '', announcement]);
  await expect.poll(() => requests.create.length).toBe(2);
});

async function focusShownTerminal(): Promise<Element> {
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const shown = input.element();
  await expect
    .poll(() => {
      shown.focus();
      return document.activeElement;
    })
    .toBe(shown);
  return shown;
}

function moveActiveTabLeft(focused: Element, times: number) {
  const modifier = DESKTOP_WINDOW_PLATFORM === 'darwin' ? { metaKey: true } : { ctrlKey: true };
  for (let press = 0; press < times; press += 1) {
    fireEvent.keyDown(focused, { key: 'ArrowLeft', shiftKey: true, ...modifier });
  }
}

function activeTerminalTab(): string {
  const active = paneUnit('terminal').querySelector<HTMLElement>(
    '[role="tab"][data-tab-id][aria-selected="true"]',
  );
  if (active === null) throw new Error('No terminal tab is selected');
  return active.dataset.tabId ?? '';
}

test('two quick keyboard moves are announced once, with where the tab ended up', async () => {
  await openChatAwaitingSignIn({ width: 700, height: 900 });
  const regions = recordLiveRegions();
  for (const opened of [1, 2, 3]) {
    signInInTerminal();
    await expect.poll(() => terminalTabs().length).toBe(opened);
  }
  const announcer = dockAnnouncer();
  await expect
    .poll(() => textsWritten(regions(), announcer).filter((text) => text === announcement).length, {
      timeout: QUEUE_DRAINED_WITHIN_MS,
    })
    .toBe(3);
  const focused = await focusShownTerminal();
  const moving = activeTerminalTab();
  const later = recordLiveRegions();

  moveActiveTabLeft(focused, 2);

  await expect.poll(() => terminalTabs()[0]).toBe(moving);
  await expect
    .poll(() => textsWritten(later(), announcer).filter((text) => text.startsWith('Moved ')), {
      timeout: QUEUE_DRAINED_WITHIN_MS,
    })
    .toEqual([expect.stringMatching(/^Moved .+ to position 1 of 3$/)]);
  await new Promise((resolve) => setTimeout(resolve, QUEUE_SETTLED_MS));
  expect(textsWritten(later(), announcer).filter((text) => text.startsWith('Moved '))).toEqual([
    expect.stringMatching(/^Moved .+ to position 1 of 3$/),
  ]);
});

test('a keyboard move and a terminal opened to sign in while it settles are each announced on their own', async () => {
  await openChatAwaitingSignIn({ width: 700, height: 900 });
  const regions = recordLiveRegions();
  signInInTerminal();
  await expect.poll(() => terminalTabs().length).toBe(1);
  signInInTerminal();
  await expect.poll(() => terminalTabs().length).toBe(2);
  const announcer = dockAnnouncer();
  await expect
    .poll(() => textsWritten(regions(), announcer).filter((text) => text === announcement).length, {
      timeout: QUEUE_DRAINED_WITHIN_MS,
    })
    .toBe(2);
  const focused = await focusShownTerminal();
  const moving = activeTerminalTab();
  const later = recordLiveRegions();

  moveActiveTabLeft(focused, 1);
  signInInTerminal();

  await expect.poll(() => terminalTabs()[0]).toBe(moving);

  await expect.poll(() => terminalTabs().length).toBe(3);
  await expect
    .poll(() => textsWritten(later(), announcer).filter((text) => MOVED_LEFT.test(text)).length, {
      timeout: QUEUE_DRAINED_WITHIN_MS,
    })
    .toBe(1);
  await expect
    .poll(() => textsWritten(later(), announcer).filter((text) => text === announcement).length, {
      timeout: QUEUE_DRAINED_WITHIN_MS,
    })
    .toBe(2);
  await new Promise((resolve) => setTimeout(resolve, QUEUE_SETTLED_MS));
  const writes = textsWritten(later(), announcer).slice(1);
  expect(writes).toHaveLength(4);
  expect([writes[0], writes[2]]).toEqual(['', '']);
  const [first, second] = [writes[1] ?? '', writes[3] ?? ''];
  expect([first, second].filter((text) => text === announcement)).toHaveLength(1);
  const moved = [first, second].find((text) => MOVED_LEFT.test(text)) ?? '';
  expect(moved).toMatch(MOVED_LEFT);
  expect(arrivalOf(later(), announcer, moved)).toBe(AFTER_EMPTY_FRAME);
});

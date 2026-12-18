import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { commands, server, userEvent } from 'vitest/browser';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

type InputProfile = {
  readonly device: string;
  readonly media: Readonly<Record<string, boolean>>;
  readonly actionsShownWithoutHover: boolean;
};

const INPUT_PROFILES: Readonly<Record<string, InputProfile>> = {
  'chromium-input-touchscreen-laptop': {
    device: 'a touchscreen laptop driven by its trackpad and by touch',
    media: {
      '(hover: hover)': true,
      '(pointer: fine)': true,
      '(any-pointer: coarse)': true,
      '(any-pointer: fine)': true,
      '(any-hover: none)': false,
    },
    actionsShownWithoutHover: true,
  },
  'chromium-input-phone': {
    device: 'a phone or tablet driven only by touch',
    media: {
      '(hover: none)': true,
      '(pointer: coarse)': true,
      '(any-pointer: coarse)': true,
      '(any-pointer: fine)': false,
      '(any-hover: hover)': false,
    },
    actionsShownWithoutHover: true,
  },
  'chromium-input-mouse-only': {
    device: 'a desktop driven only by a mouse',
    media: {
      '(hover: hover)': true,
      '(pointer: fine)': true,
      '(any-pointer: coarse)': false,
      '(any-hover: none)': false,
    },
    actionsShownWithoutHover: false,
  },
  'chromium-input-no-pointer': {
    device: 'a device with no pointing device, driven only by a keyboard',
    media: {
      '(hover: none)': true,
      '(pointer: none)': true,
      '(any-pointer: none)': true,
      '(any-pointer: coarse)': false,
    },
    actionsShownWithoutHover: true,
  },
};

const browserInstance = server.config.name ?? '';
const profile = INPUT_PROFILES[browserInstance];
if (profile === undefined) {
  throw new Error(`No input profile is declared for browser instance "${browserInstance}"`);
}

afterEach(resetThreadView);

const userMessage = (content: string, ts: number): ThreadEvent => ({
  kind: 'user_message',
  content,
  ts,
});

const agentSays = (text: string, ts: number): ThreadEvent => ({
  kind: 'session_update',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  ts,
});

function mountConversation(): void {
  const events = [
    userMessage('First question', 1),
    agentSays('Here is the plan.', 2),
    userMessage('Second question', 3),
  ];
  mountThread(echoThread({ lastSeq: events.length - 1 }), events);
}

function shownOpacity(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

function reportedMedia(): Record<string, boolean> {
  return Object.fromEntries(
    Object.keys(profile.media).map((feature) => [feature, matchMedia(feature).matches]),
  );
}

async function earlierMessageActions(): Promise<HTMLElement[]> {
  const bubble = (await screen.findByText('First question')).closest(
    '[data-testid="agent-thread-user-message"]',
  );
  const message = bubble?.parentElement;
  if (message == null) throw new Error('no earlier message');
  const row = within(message).getByTestId('agent-thread-user-message-actions');
  return [
    within(row).getByRole('button', { name: 'Copy message' }),
    within(row).getByRole('button', { name: 'Edit and send again' }),
  ];
}

async function startUnhovered(): Promise<void> {
  await commands.parkPointerOutsideViewport();
  expect(reportedMedia()).toEqual(profile.media);
  mountConversation();
  await screen.findByText('Here is the plan.');
  expect(screen.getByText('First question').closest(':hover')).toBeNull();
  expect(screen.getByText('Here is the plan.').closest(':hover')).toBeNull();
}

describe(`message actions on ${profile.device}`, () => {
  if (profile.actionsShownWithoutHover) {
    test('an earlier message shows its Copy and Edit actions without being hovered', async () => {
      await startUnhovered();
      const actions = await earlierMessageActions();

      await vi.waitFor(() => expect(actions.map(shownOpacity)).toEqual([1, 1]));
    });

    test('an agent reply shows its Copy action without being hovered', async () => {
      await startUnhovered();
      const copy = await screen.findByRole('button', { name: 'Copy reply' });

      await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
    });
  } else {
    test('an earlier message shows its Copy and Edit actions only once it is hovered', async () => {
      await startUnhovered();
      const actions = await earlierMessageActions();
      await vi.waitFor(() => expect(actions.map(shownOpacity)).toEqual([0, 0]));

      await userEvent.hover(screen.getByText('First question'));

      await vi.waitFor(() => expect(actions.map(shownOpacity)).toEqual([1, 1]));
    });

    test('an agent reply shows its Copy action only once it is hovered', async () => {
      await startUnhovered();
      const copy = await screen.findByRole('button', { name: 'Copy reply' });
      await vi.waitFor(() => expect(shownOpacity(copy)).toBe(0));

      await userEvent.hover(screen.getByText('Here is the plan.'));

      await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
    });
  }
});

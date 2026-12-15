import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { onTestFinished } from 'vitest';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import type { DesktopBridgeStandInAnswers } from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  FEEDBACK_CARD_DELAY_MS,
  NEWSLETTER_CARD_DELAY_MS,
  PROACTIVE_CARDS_STORAGE_NAME,
} from '@/lib/proactive-cards-store';
import {
  dismissNotice,
  getNoticesSnapshot,
  installUpdateNoticesBridge,
} from '@/lib/update-notices-store';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';

const CORNER_CHAT_TITLE = 'Corner chat';

export const CORNER_CHAT_THREAD = {
  threadId: 'corner-chat-thread',
  agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
  title: CORNER_CHAT_TITLE,
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  modes: null,
  configOptions: null,
} satisfies ThreadInfo;

export interface CornerWindowOptions
  extends Partial<Pick<BrainWindowOptions, 'viewport' | 'themeProvider' | 'beforeStart'>> {
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly feedback?: boolean;
  readonly newsletter?: boolean;
  readonly terminal?: boolean;
  readonly thread?: ThreadInfo;
}

export async function openCornerWindow(options: CornerWindowOptions = {}) {
  const now = Date.now();
  if (options.feedback)
    localStorage.setItem(
      PROACTIVE_CARDS_STORAGE_NAME,
      JSON.stringify({ doneAt: { star: now - FEEDBACK_CARD_DELAY_MS } }),
    );
  if (options.newsletter)
    localStorage.setItem(
      PROACTIVE_CARDS_STORAGE_NAME,
      JSON.stringify({
        doneAt: {
          star: now - FEEDBACK_CARD_DELAY_MS - NEWSLETTER_CARD_DELAY_MS,
          feedback: now - NEWSLETTER_CARD_DELAY_MS,
        },
      }),
    );
  onTestFinished(() => {
    localStorage.removeItem(PROACTIVE_CARDS_STORAGE_NAME);
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
  });
  return openBrainWindow({
    viewport: options.viewport ?? { width: 1440, height: 900 },
    documents: options.feedback
      ? Array.from({ length: 10 }, (_, index) => `note-${index}.md`)
      : ['note.md'],
    threads: options.thread === undefined ? undefined : [options.thread],
    terminal: options.terminal ? terminalPaneAnswers() : undefined,
    answers: options.answers,
    beforeStart: (bridge) => {
      installUpdateNoticesBridge();
      options.beforeStart?.(bridge);
    },
    themeProvider: options.themeProvider,
  });
}

const FOCUSABLE =
  'a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable="true"]';

export function tabStops({ outside }: { outside?: Element } = {}): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) =>
      !outside?.contains(element) &&
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      element.closest('[inert]') === null &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === 'visible',
  );
}

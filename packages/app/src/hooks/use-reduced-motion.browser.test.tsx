import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { scrollPropertyRowIntoView } from '@/comments/property-row-rect';
import { ThreadTabIcon } from '@/components/acp/ThreadTabStatus';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FootnoteAnchorScroll } from '@/editor/extensions/footnote-anchor-scroll';
import { LineNavigation } from '@/editor/extensions/line-navigation';
import { startHeadingLanding } from '@/editor/heading-landing';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import { __resetScrollRestoreCoordination } from '@/editor/scroll-restore-coordination';
import { prefersReducedMotion, smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/acp/thread-client', () => ({
  useAgentThreadUnread: (id: string) => id === 'ready-unread' || id === 'stopped-waiting-unread',
  useAgentThreadStoppedWaiting: (id: string) => id === 'stopped-waiting-unread',
}));

const md = new MarkdownManager({ extensions: coreExtensions });

async function setReducedMotion(value: 'reduce' | 'no-preference'): Promise<void> {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function threadInfo(threadId: string, status: ThreadInfo['status']): ThreadInfo {
  return {
    threadId,
    title: 'Thread',
    status,
    agent: { id: 'claude-code', name: 'Claude Code', source: 'registry' },
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 0,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetScrollRestoreCoordination();
});

describe('reduced motion scroll helpers and pulse indicators', () => {
  test('prefersReducedMotion and smoothScrollBehavior follow the media query live', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });

    await setReducedMotion('reduce');
    expect(prefersReducedMotion()).toBe(true);
    expect(smoothScrollBehavior()).toBe('auto');

    await setReducedMotion('no-preference');
    expect(prefersReducedMotion()).toBe(false);
    expect(smoothScrollBehavior()).toBe('smooth');
  });

  test('heading landing, property row scroll, line navigation, and footnote anchor scroll use auto under reduced motion', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });

    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(() => {});
    const host = document.createElement('div');
    const heading = document.createElement('h2');
    const row = document.createElement('div');
    row.setAttribute('data-testid', 'property-row');
    row.setAttribute('data-key', 'status');
    const otherDefinition = document.createElement('aside');
    otherDefinition.id = 'fn-1';
    const editorHost = document.createElement('div');
    host.append(heading, row, otherDefinition, editorHost);
    document.body.append(host);

    const body = '# Title\n\nParagraph text[^1].\n\n[^1]: Footnote definition.\n';
    const editor = new Editor({
      element: editorHost,
      extensions: [
        ...coreExtensions,
        FootnoteAnchorScroll,
        LineNavigation.configure({ documentPath: 'doc-a', getSource: () => body }),
      ],
      content: md.parse(body),
    });
    onTestFinished(() => {
      editor.destroy();
      host.remove();
    });
    const footnoteLink = editor.view.dom.querySelector('a[href="#fn-1"]');
    const footnoteTarget = editor.view.dom.querySelector('#fn-1');
    if (!footnoteLink || !footnoteTarget) throw new Error('Expected a rendered footnote');

    for (const [media, expectedBehavior] of [
      ['reduce', 'auto'],
      ['no-preference', 'smooth'],
    ] as const) {
      await setReducedMotion(media);
      scrollSpy.mockClear();

      startHeadingLanding('doc-a', heading, null, host, 'outline');
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: expectedBehavior, block: 'start' });

      scrollPropertyRowIntoView('status');
      expect(scrollSpy).toHaveBeenLastCalledWith({ block: 'center', behavior: expectedBehavior });

      const detail: LintNavDetail = { documentPath: 'doc-a', line: 3, column: 1 };
      window.dispatchEvent(new CustomEvent<LintNavDetail>(LINT_NAV_EVENT, { detail }));
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: expectedBehavior, block: 'start' });

      scrollSpy.mockClear();
      footnoteLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: expectedBehavior, block: 'start' });
      expect(scrollSpy.mock.contexts.at(-1)).toBe(footnoteTarget);
    }
  });

  test('ThreadTabIcon stops pulsing under reduced motion and pulses normally otherwise', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });

    const { container } = renderWithI18n(
      <TooltipProvider>
        <div data-testid="working-tab">
          <ThreadTabIcon info={threadInfo('working-thread', 'running')} threadId="working-thread" />
        </div>
        <div data-testid="unread-ready-tab">
          <ThreadTabIcon info={threadInfo('ready-unread', 'ready')} threadId="ready-unread" />
        </div>
        <div data-testid="read-ready-tab">
          <ThreadTabIcon info={threadInfo('ready-read', 'ready')} threadId="ready-read" />
        </div>
        <div data-testid="stopped-waiting-unread-tab">
          <ThreadTabIcon
            info={threadInfo('stopped-waiting-unread', 'ready')}
            threadId="stopped-waiting-unread"
          />
        </div>
      </TooltipProvider>,
    );

    const workingDot = container.querySelector<HTMLElement>(
      '[data-testid="working-tab"] [data-thread-state="working"]',
    );
    const unreadDot = container.querySelector<HTMLElement>(
      '[data-testid="unread-ready-tab"] [data-thread-state="ready"]',
    );
    const readDot = container.querySelector<HTMLElement>(
      '[data-testid="read-ready-tab"] [data-thread-state="ready"]',
    );
    const stoppedWaitingDot = container.querySelector<HTMLElement>(
      '[data-testid="stopped-waiting-unread-tab"] [data-thread-state="ready"]',
    );

    if (!workingDot || !unreadDot || !readDot || !stoppedWaitingDot) {
      throw new Error('Expected reduced-motion indicator elements to render');
    }

    await setReducedMotion('reduce');
    expect(getComputedStyle(workingDot).animationName).toBe('none');
    expect(getComputedStyle(unreadDot).animationName).toBe('none');
    expect(getComputedStyle(readDot).animationName).toBe('none');
    expect(getComputedStyle(stoppedWaitingDot).animationName).toBe('none');
    expect(getComputedStyle(unreadDot).outlineStyle).toBe('solid');
    expect(getComputedStyle(readDot).outlineStyle).toBe('none');
    expect(getComputedStyle(stoppedWaitingDot).outlineStyle).toBe('solid');
    expect(getComputedStyle(stoppedWaitingDot).outlineColor).toBe(
      getComputedStyle(stoppedWaitingDot).backgroundColor,
    );
    expect(getComputedStyle(stoppedWaitingDot).outlineColor).not.toBe(
      getComputedStyle(unreadDot).outlineColor,
    );

    await setReducedMotion('no-preference');
    expect(getComputedStyle(workingDot).animationName).not.toBe('none');
    expect(getComputedStyle(unreadDot).animationName).not.toBe('none');
    expect(getComputedStyle(readDot).animationName).toBe('none');
    expect(getComputedStyle(unreadDot).outlineStyle).toBe('none');
  });
});

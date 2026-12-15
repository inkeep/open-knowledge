import { act } from '@testing-library/react';
import { assert, expect, onTestFinished, vi } from 'vitest';
import type { Locator } from 'vitest/browser';

export async function dismissWithPausedExit(card: HTMLElement, dismiss: () => Promise<void>) {
  let exit: Animation | undefined;
  const observer = new MutationObserver(() => {
    if (!card.hasAttribute('data-ending-style')) return;
    observer.disconnect();
    exit = card
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === 'opacity',
      );
    exit?.pause();
  });
  onTestFinished(() => {
    observer.disconnect();
    exit?.finish();
  });
  observer.observe(card, { attributes: true, attributeFilter: ['data-ending-style'] });
  await dismiss();
  await vi.waitFor(() => expect(card).toHaveAttribute('data-ending-style'));
  assert(exit, 'the closing notice has an opacity transition');
  await exit.ready;
  expect(exit.playState).toBe('paused');
  return exit;
}

export async function waitForToastRemovals(): Promise<void> {
  await vi.waitFor(() =>
    expect(
      document.querySelectorAll(
        '[data-slot="toast-viewport"] [data-slot="notice-card"][data-ending-style]',
      ),
    ).toHaveLength(0),
  );
}

export async function expectToastExpiresIn(toast: Locator, milliseconds: number) {
  const card = toast.element();
  await act(() => vi.advanceTimersByTimeAsync(milliseconds - 1));
  expect(card).toBeVisible();
  expect(card).not.toHaveAttribute('data-ending-style');
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(
    card.isConnected && !card.hasAttribute('data-ending-style'),
    'card is still active at its deadline',
  ).toBe(false);
  await expect.element(toast).not.toBeInTheDocument();
}

export function shownNoticeCards(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-slot="toast-viewport"] [data-slot="notice-card"]:not([data-ending-style])',
    ),
  );
}

export function shownNotices() {
  return shownNoticeCards().map((card) => ({
    type: card.getAttribute('data-type'),
    title: card.querySelector('[data-slot="notice-title"]')?.textContent,
    description: card.querySelector('[data-slot="notice-description"]')?.textContent ?? null,
  }));
}

export function recordNoticeAttachments(): () => readonly string[] {
  const attached: string[] = [];
  const take = (records: MutationRecord[]) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        const cards = node.matches('[data-slot="notice-card"]')
          ? [node]
          : Array.from(node.querySelectorAll('[data-slot="notice-card"]'));
        for (const card of cards) {
          attached.push(card.querySelector('[data-slot="notice-title"]')?.textContent ?? '');
        }
      }
    }
  };
  const observer = new MutationObserver(take);
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    take(observer.takeRecords());
    return [...attached];
  };
}

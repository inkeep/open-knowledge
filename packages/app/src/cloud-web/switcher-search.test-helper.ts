import { within } from '@testing-library/react';
import { expect, vi } from 'vitest';

export const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

export const holdBrainSignIns = (url: URL) =>
  url.pathname.endsWith('/login') ? new Promise<Response>(() => {}) : undefined;

function highlightedItems(list: HTMLElement): HTMLElement[] {
  return within(list)
    .queryAllByRole('menuitem')
    .filter((item) => item.hasAttribute('data-highlighted'));
}

export async function expectHighlighted(list: HTMLElement, name: string | RegExp): Promise<void> {
  const item = await within(list).findByRole('menuitem', { name });
  await vi.waitFor(() => {
    expect(item).toHaveFocus();
    expect(highlightedItems(list)).toEqual([item]);
  });
}

export async function expectNothingHighlighted(list: HTMLElement): Promise<void> {
  expect(await within(list).findAllByRole('menuitem')).not.toHaveLength(0);
  await vi.waitFor(() => expect(list).toHaveFocus());
  expect(highlightedItems(list)).toEqual([]);
}

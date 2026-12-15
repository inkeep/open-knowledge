import { within } from '@testing-library/react';
import { expect, vi } from 'vitest';

export const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

export const holdBrainSignIns = (url: URL) =>
  url.pathname.endsWith('/login') ? new Promise<Response>(() => {}) : undefined;

function highlightedOption(list: HTMLElement): HTMLElement | undefined {
  return within(list)
    .queryAllByRole('option')
    .find((option) => option.getAttribute('aria-selected') === 'true');
}

export async function expectHighlighted(list: HTMLElement, name: string | RegExp): Promise<void> {
  const option = await within(list).findByRole('option', { name });
  await vi.waitFor(() => {
    expect(within(list).getByRole('listbox')).toHaveFocus();
    expect(highlightedOption(list)?.textContent).toBe(option.textContent);
  });
}

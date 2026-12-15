import { fireEvent, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));

const { LinkEditPopover } = await import('./LinkEditPopover');

function editorOnLink(href: string): Editor {
  const chain = {
    focus: () => chain,
    run: () => true,
    setLink: () => chain,
    unsetLink: () => chain,
  };
  return {
    chain: () => chain,
    state: { selection: { empty: true, from: 1, to: 1 } },
    view: { hasFocus: () => true },
    getAttributes: (name: string) => (name === 'link' ? { href } : {}),
    isActive: (name: string) => name === 'link',
    on: () => {},
    off: () => {},
  } as unknown as Editor;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const OPEN = 'Open link in a new tab or window';

test.each([
  [
    'a click',
    async () => {
      fireEvent.mouseDown(screen.getByRole('button', { name: 'Insert link' }));
      await userEvent.click(screen.getByRole('button', { name: OPEN }));
    },
  ],
  [
    'the keyboard',
    async () => {
      screen.getByRole('button', { name: 'Insert link' }).focus();
      await userEvent.keyboard('{Enter}');
      await expect.poll(() => document.activeElement).toBe(screen.getByLabelText('Link URL'));
      await userEvent.tab();
      await userEvent.tab();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: OPEN }));
      await userEvent.keyboard('{Enter}');
    },
  ],
])(
  '%s on the open command of a mail link hands the address to the desktop bridge and opens no window',
  async (_name, activate) => {
    const opened: string[] = [];
    vi.stubGlobal('okDesktop', {
      shell: {
        openExternal: async (url: string) => {
          opened.push(url);
        },
      },
    });
    const openWindow = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderWithI18n(
      <TooltipProvider>
        <LinkEditPopover editor={editorOnLink('mailto:team@example.com')} />
      </TooltipProvider>,
    );

    await activate();

    expect(opened).toEqual(['mailto:team@example.com']);
    expect(openWindow).not.toHaveBeenCalled();
  },
);

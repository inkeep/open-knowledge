import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { MailLink } from '@/components/MailLink';
import { CommentMarkdown } from './CommentMarkdown';

const MAIL = 'mailto:team@example.com';

let opened: string[] = [];

function stubDesktopBridge(): void {
  opened = [];
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  });
}

function middleClick(element: Element): boolean {
  return fireEvent(
    element,
    new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a middle click on a mail link in a comment hands its address to the desktop bridge', () => {
  render(
    <CommentMarkdown
      content={{
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'write to us',
                marks: [{ type: 'link', attrs: { href: MAIL } }],
              },
            ],
          },
        ],
      }}
      renderMention={(_mark, label) => label}
    />,
  );
  stubDesktopBridge();
  expect(middleClick(screen.getByRole('link', { name: 'write to us' }))).toBe(false);
  expect(opened).toEqual([MAIL]);
});

test('a middle click on an app mail link hands its address to the desktop bridge', () => {
  render(<MailLink address="team@example.com" />);
  stubDesktopBridge();
  expect(middleClick(screen.getByRole('link', { name: 'team@example.com' }))).toBe(false);
  expect(opened).toEqual([MAIL]);
});

import { I18nProvider } from '@lingui/react';
import { render as renderWithoutI18n, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { Popover, PopoverContent } from '@/components/ui/base-popover';
import { Input } from '@/components/ui/input';
import { i18n } from '@/lib/i18n';
import { scheduleClipboardWrite } from './clipboard-adapter';

const LINK = 'https://example.com/acme/product-specs';
const EARLIER = 'Copied earlier';

let lastWrite: Promise<void> | undefined;

beforeEach(async () => {
  lastWrite = undefined;
  await commands.writeSystemClipboard(EARLIER);
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(window, 'okDesktop');
});

function Providers({ children }: { readonly children: ReactNode }) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}

function render(ui: ReactNode) {
  return renderWithoutI18n(ui, { wrapper: Providers });
}

function refusal() {
  return new DOMException('Write permission denied.', 'NotAllowedError');
}

function asyncClipboardRefuses() {
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(refusal());
}

function CopyLinkButton({ keepFocus = false }: { readonly keepFocus?: boolean }) {
  return (
    <Button
      onMouseDown={keepFocus ? (event) => event.preventDefault() : undefined}
      onClick={() => {
        lastWrite = scheduleClipboardWrite(LINK);
        lastWrite.catch(() => {});
      }}
    >
      Copy link
    </Button>
  );
}

function EditorWithLinkPanel({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <>
      <div data-testid="editor" contentEditable suppressContentEditableWarning>
        Keep this selection
      </div>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverContent>
          <CopyLinkButton />
        </PopoverContent>
      </Popover>
    </>
  );
}

function selectWords(editor: HTMLElement, start: number, end: number) {
  const words = editor.firstChild;
  if (!(words instanceof Text)) throw new Error('the editor has no text');
  editor.focus();
  const range = document.createRange();
  range.setStart(words, start);
  range.setEnd(words, end);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
}

async function pressCopy() {
  await userEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  if (lastWrite === undefined) throw new Error('the copy button did not start a write');
  return lastWrite;
}

describe('scheduleClipboardWrite in the browser, when the async clipboard is refused', () => {
  test('puts the text on the clipboard as plain text', async () => {
    asyncClipboardRefuses();
    render(<CopyLinkButton />);

    await pressCopy();

    expect(await commands.readSystemClipboard()).toEqual({ text: LINK, types: ['text/plain'] });
  });

  test('copies from inside a modal dialog that keeps focus to itself', async () => {
    asyncClipboardRefuses();
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Install</DialogTitle>
          <DialogDescription>Copy the link.</DialogDescription>
          <CopyLinkButton />
        </DialogContent>
      </Dialog>,
    );

    await pressCopy();

    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test('leaves focus on the button, so an open popover around it stays open', async () => {
    asyncClipboardRefuses();
    const onOpenChange = vi.fn();
    render(
      <Popover open onOpenChange={onOpenChange}>
        <PopoverContent>
          <CopyLinkButton />
        </PopoverContent>
      </Popover>,
    );

    await pressCopy();

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy link' }));
    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test('leaves focus on the button while an editor outside the popover holds a selection, so the popover stays open', async () => {
    asyncClipboardRefuses();
    const onOpenChange = vi.fn();
    const view = render(<EditorWithLinkPanel open={false} onOpenChange={onOpenChange} />);
    selectWords(screen.getByTestId('editor'), 5, 9);
    view.rerender(<EditorWithLinkPanel open onOpenChange={onOpenChange} />);

    await pressCopy();

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy link' }));
    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test("leaves focus on a button in the editor's non-editable chrome while the editor holds a selection", async () => {
    asyncClipboardRefuses();
    render(
      <div data-testid="editor" contentEditable suppressContentEditableWarning>
        Keep this selection
        <span contentEditable={false}>
          <CopyLinkButton />
        </span>
      </div>,
    );
    selectWords(screen.getByTestId('editor'), 5, 9);

    await pressCopy();

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy link' }));
    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test("keeps the editor's focus and selection when the button does not take focus", async () => {
    asyncClipboardRefuses();
    render(
      <>
        <div data-testid="editor" contentEditable suppressContentEditableWarning>
          Keep this selection
        </div>
        <CopyLinkButton keepFocus />
      </>,
    );
    const editor = screen.getByTestId('editor');
    selectWords(editor, 5, 9);

    await pressCopy();

    expect(document.activeElement).toBe(editor);
    expect(document.getSelection()?.toString()).toBe('this');
    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test("keeps a focused field's focus and selection when the button does not take focus", async () => {
    asyncClipboardRefuses();
    render(
      <>
        <Input aria-label="Project name" defaultValue="Product specs" />
        <CopyLinkButton keepFocus />
      </>,
    );
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Project name' });
    field.focus();
    field.setSelectionRange(2, 7);

    await pressCopy();

    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([2, 7]);
    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test('copies when the browser has no async clipboard at all', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    render(<CopyLinkButton />);

    await pressCopy();

    expect((await commands.readSystemClipboard()).text).toBe(LINK);
  });

  test('rejects with the async clipboard error when the fallback is refused too, and leaves the page and clipboard as they were', async () => {
    asyncClipboardRefuses();
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    render(<CopyLinkButton />);
    const pageBefore = document.body.innerHTML;

    await expect(pressCopy()).rejects.toThrow('Write permission denied.');

    expect(document.body.innerHTML).toBe(pageBefore);
    expect((await commands.readSystemClipboard()).text).toBe(EARLIER);
  });

  test('rejects with the async clipboard error when the fallback throws, and leaves the page as it was', async () => {
    asyncClipboardRefuses();
    vi.spyOn(document, 'execCommand').mockImplementation(() => {
      throw new Error('execCommand failed');
    });
    render(<CopyLinkButton />);
    const pageBefore = document.body.innerHTML;

    await expect(pressCopy()).rejects.toThrow('Write permission denied.');

    expect(document.body.innerHTML).toBe(pageBefore);
  });

  test('rejects when the fallback reports success but nothing was copied', async () => {
    asyncClipboardRefuses();
    vi.spyOn(document, 'execCommand').mockReturnValue(true);
    render(<CopyLinkButton />);

    await expect(pressCopy()).rejects.toThrow('Write permission denied.');
  });
});

test('with the desktop clipboard bridge, neither the async clipboard nor the fallback is used', async () => {
  const bridge = vi.fn(async (_text: string) => {});
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { clipboard: { writeText: bridge } },
  });
  const asyncWrite = vi.spyOn(navigator.clipboard, 'writeText');
  const fallback = vi.spyOn(document, 'execCommand');
  render(<CopyLinkButton />);

  await pressCopy();

  expect(bridge).toHaveBeenCalledWith(LINK);
  expect(asyncWrite).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
});

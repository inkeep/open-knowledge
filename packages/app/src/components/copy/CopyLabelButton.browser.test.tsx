import { I18nProvider } from '@lingui/react';
import { render, screen, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Textarea } from '@/components/ui/textarea';
import { i18n } from '@/lib/i18n';
import {
  advanceTime,
  clickAndFlush,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { CopyFailureLine } from './CopyFailureLine';
import { CopyLabelButton } from './CopyLabelButton';
import { type CopyText, useCopyAction } from './use-copy';

const COMMAND = 'npm install -g @inkeep/openknowledge';
const THEME = 'scheme: "Acme"\nbase00: "1d1f21"';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

afterEach(() => {
  vi.restoreAllMocks();
});

function mount(ui: ReactNode) {
  return render(<I18nProvider i18n={i18n}>{ui}</I18nProvider>);
}

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function shown(element: HTMLElement): boolean {
  return element.checkVisibility({ visibilityProperty: true });
}

function failureLine(): Element | null {
  return document.querySelector('p[aria-hidden="true"]');
}

async function settleFont(element: HTMLElement) {
  const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(element);
  const font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
  const text = element.textContent ?? '';
  await document.fonts.load(font, text);
  expect(document.fonts.check(font, text)).toBe(true);
}

function CommandBox({ text, selects }: { readonly text: CopyText; readonly selects: boolean }) {
  const action = useCopyAction(text, { valueId: selects ? 'command' : undefined });
  return (
    <div>
      <div className="flex items-center gap-2">
        <code id="command">{COMMAND}</code>
        <CopyLabelButton action={action} label="Copy" variant="ghost" />
      </div>
      <CopyFailureLine action={action} />
    </div>
  );
}

function ThemeExport() {
  const [paste, setPaste] = useState('');
  const action = useCopyAction(THEME, {
    valueId: 'paste-box',
    onFailed: () => flushSync(() => setPaste(THEME)),
  });
  return (
    <div>
      <CopyLabelButton action={action} label="Copy as YAML" />
      <Textarea
        id="paste-box"
        aria-label="Paste YAML"
        value={paste}
        onChange={(event) => setPaste(event.target.value)}
      />
      <CopyFailureLine action={action} />
    </div>
  );
}

describe('CopyLabelButton', () => {
  test('its word turns into "Copied" and back without the button changing width or name', async () => {
    useControlledTime();
    const write = clipboardAccepts();
    mount(<CommandBox text={COMMAND} selects />);
    const button = screen.getByRole('button', { name: 'Copy' });
    const word = within(button).getByText('Copy', { exact: true });
    const copied = within(button).getByText('Copied', { exact: true });
    await settleFont(button);
    const restWidth = button.getBoundingClientRect().width;

    await clickAndFlush(button);

    expect(write).toHaveBeenCalledWith(COMMAND);
    expect([shown(word), shown(copied)]).toEqual([false, true]);
    expect(button.getBoundingClientRect().width).toBe(restWidth);
    expect(screen.getByRole('button', { name: 'Copy' })).toBe(button);
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
    await advanceTime(1500);
    expect([shown(word), shown(copied)]).toEqual([true, false]);
  });

  test('a refused copy selects the text it copies and says how to copy it by hand in the line the caller placed', async () => {
    clipboardRefuses();
    mount(<CommandBox text={COMMAND} selects />);
    const button = screen.getByRole('button', { name: 'Copy' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe(COMMAND));
    expect(button).toHaveTextContent("Couldn't copy");
    expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
    expect(screen.getByRole('status')).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
  });

  test('with nothing on screen to select, a refused copy says "Couldn\'t copy" and draws no line', async () => {
    clipboardRefuses();
    mount(<CommandBox text={COMMAND} selects={false} />);
    const button = screen.getByRole('button', { name: 'Copy' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(button).toHaveTextContent("Couldn't copy");
    expect(failureLine()).toBeNull();
  });

  test('what a refused copy does first runs before the selection, so text it places for copying by hand ends up selected', async () => {
    clipboardRefuses();
    mount(<ThemeExport />);
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Paste YAML' });

    await userEvent.click(screen.getByRole('button', { name: 'Copy as YAML' }));

    await vi.waitFor(() => expect(box.value).toBe(THEME));
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, THEME.length]);
    expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
  });

  test('a name of its own names the row while the words stay the label, and the name holds through "Copied"', async () => {
    clipboardAccepts();
    function DetailsRow() {
      const action = useCopyAction('Sync paused: 2 files');
      return (
        <CopyLabelButton
          action={action}
          label="Copy details"
          aria-label="Copy details for notes/plan.md"
        />
      );
    }
    mount(<DetailsRow />);
    const button = screen.getByRole('button', { name: 'Copy details for notes/plan.md' });
    expect(within(button).getByText('Copy details', { exact: true })).toBeTruthy();

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(screen.getByRole('button', { name: 'Copy details for notes/plan.md' })).toBe(button);
  });
});

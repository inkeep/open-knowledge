import { I18nProvider } from '@lingui/react';
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { i18n } from '@/lib/i18n';
import {
  advanceTime,
  clickAndFlush,
  transitionsSettled,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { CopyablePromptList } from './CopyablePromptList';

const PROMPT =
  'Build a competitor research knowledge base. Start with an overview page, then add cross-linked pages for each competitor, their products and pricing, and the sources behind every claim.';
const COPY_PROMPT = { name: 'Copy Competitor research prompt' };
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

afterEach(() => {
  vi.restoreAllMocks();
});

function mount() {
  return render(
    <I18nProvider i18n={i18n}>
      <Button>Before</Button>
      <div className="w-[40rem]">
        <CopyablePromptList scenario="new-project" />
      </div>
      <div data-testid="elsewhere" className="fixed right-0 bottom-0 size-8" />
    </I18nProvider>,
  );
}

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const execCommand = vi.spyOn(document, 'execCommand').mockReturnValue(false);
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
  return { execCommand, write };
}

function shownOpacity(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

async function pointElsewhere() {
  await userEvent.hover(screen.getByTestId('elsewhere'));
}

function rowStatus() {
  const row = screen
    .getAllByRole('listitem')
    .find((item) => within(item).queryByText('Competitor research') !== null);
  if (row === undefined) throw new Error('no Competitor research row');
  return within(row).getByRole('status');
}

function shownInstruction(container: Element): Element | undefined {
  return Array.from(container.querySelectorAll('*')).find(
    (element) =>
      MANUAL_COPY_INSTRUCTION.test(element.textContent ?? '') &&
      element.getBoundingClientRect().height > 1 &&
      shownOpacity(element) === 1,
  );
}

describe('CopyablePromptList', () => {
  test('a prompt copy icon is hidden at rest and shows when its row is pointed at or the icon is tabbed to', async () => {
    mount();
    await pointElsewhere();
    const copy = screen.getByRole('button', COPY_PROMPT);
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(0));

    await userEvent.hover(screen.getByText('Competitor research'));
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
    await pointElsewhere();
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(0));

    screen.getByRole('button', { name: 'Before' }).focus();
    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(copy);
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
  });

  test('copying a prompt says "Copied" at the icon, which stays shown after the pointer leaves', async () => {
    const write = clipboardAccepts();
    mount();
    const copy = screen.getByRole('button', COPY_PROMPT);

    await userEvent.hover(copy);
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
    useControlledTime();
    await clickAndFlush(copy);
    expect(rowStatus()).toHaveTextContent('Copied');
    await pointElsewhere();
    await transitionsSettled();

    expect(rowStatus()).toHaveTextContent('Copied');
    expect(shownOpacity(copy)).toBe(1);
    await advanceTime(1500);
    expect(rowStatus().textContent).toBe('');
    await transitionsSettled();
    expect(shownOpacity(copy)).toBe(0);
    expect(write).toHaveBeenCalledExactlyOnceWith(PROMPT);
  });

  test('a refused copy selects the prompt and says in its row how to copy it by hand', async () => {
    const { execCommand, write } = clipboardRefuses();
    mount();

    await userEvent.click(screen.getByRole('button', COPY_PROMPT));
    await pointElsewhere();

    await vi.waitFor(() => expect(rowStatus()).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
    expect(window.getSelection()?.toString()).toBe(PROMPT);
    const row = rowStatus().closest('li');
    if (row === null) throw new Error('the status is outside its row');
    await vi.waitFor(() => expect(shownInstruction(row)).toBeDefined());
    expect(write).toHaveBeenCalledExactlyOnceWith(PROMPT);
    expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy');
  });
});

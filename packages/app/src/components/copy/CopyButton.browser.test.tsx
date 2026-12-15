import { I18nProvider } from '@lingui/react';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { Input } from '@/components/ui/input';
import {
  Tooltip as NeighborTooltip,
  TooltipContent as NeighborTooltipContent,
  TooltipTrigger as NeighborTooltipTrigger,
  TooltipProvider,
} from '@/components/ui/tooltip';
import { i18n } from '@/lib/i18n';
import {
  advanceTime,
  clickAndFlush,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { CopyButton } from './CopyButton';
import { CopyContent } from './CopyContent';
import { CopyFailureLine } from './CopyFailureLine';
import { useCopyAction } from './use-copy';

const LINK = 'https://app.openknowledge.com/acme/product-specs';
const OTHER_LINK = 'https://app.openknowledge.com/acme/launch-plan';
const COMMAND = 'npm install -g @slidev/cli';
const OTHER_COMMAND = 'npm install -g @slidev/cli@latest';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

afterEach(() => {
  vi.restoreAllMocks();
});

function Providers({ children }: { readonly children: ReactNode }) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}

function mount(ui: ReactNode) {
  return render(ui, { wrapper: Providers });
}

function InstallCommand({ command = COMMAND }: { readonly command?: string }) {
  const copy = useCopyAction(command, { valueId: 'install-command' });
  return (
    <>
      <Button>Before</Button>
      <Input id="install-command" readOnly value={command} aria-label="Install command" />
      <CopyButton action={copy} label="Copy install command" />
      <div data-testid="manual-copy-line">
        <CopyFailureLine action={copy} />
      </div>
    </>
  );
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

function refusal() {
  return new DOMException('Write permission denied.', 'NotAllowedError');
}

function tooltip() {
  return document.querySelector('[data-slot="tooltip-content"]');
}

function shownTooltips() {
  const texts = Array.from(document.querySelectorAll('[data-slot="tooltip-content"]'))
    .filter(drawn)
    .map((element) => element.textContent ?? '');
  return {
    copy: texts.some((text) => text.includes('Copy message')),
    edit: texts.some((text) => text.includes('Edit')),
  };
}

function drawn(element: Element) {
  const box = element.getBoundingClientRect();
  return box.width > 1 && box.height > 1;
}

async function settle(release: () => void) {
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('CopyButton', () => {
  test('copying confirms "Copied" at the button while its name stays the label', async () => {
    const write = clipboardAccepts();
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(write).toHaveBeenCalledWith(LINK);
    expect(screen.getByRole('button', { name: 'Copy link' })).toBe(button);
  });

  test('the tooltip names the action, then confirms the copy without closing', async () => {
    clipboardAccepts();
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.hover(button);
    await vi.waitFor(() => expect(tooltip()).toHaveTextContent('Copy link'));
    await userEvent.click(button);

    await vi.waitFor(() => expect(tooltip()).toHaveTextContent('Copied'));
    expect(tooltip()).toHaveAttribute('data-open');
  });

  test('a refused copy with nothing to select keeps the tooltip open, saying only "Couldn\'t copy"', async () => {
    clipboardRefuses();
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.hover(button);
    await vi.waitFor(() => expect(tooltip()).toHaveTextContent('Copy link'));
    await userEvent.click(button);

    await vi.waitFor(() => expect(tooltip()).toMatchTextContent(/^Couldn't copy$/));
    expect(tooltip()).toHaveAttribute('data-open');
    expect(document.activeElement).toBe(button);
  });

  test("moving from the button to a flush neighbor leaves only the neighbor's tooltip", async () => {
    mount(
      <TooltipProvider>
        <CopyButton text={LINK} label="Copy message" />
        <NeighborTooltip>
          <NeighborTooltipTrigger asChild>
            <Button size="icon-xs" variant="ghost" aria-label="Edit" />
          </NeighborTooltipTrigger>
          <NeighborTooltipContent>Edit</NeighborTooltipContent>
        </NeighborTooltip>
      </TooltipProvider>,
    );

    await userEvent.hover(screen.getByRole('button', { name: 'Copy message' }));
    await expect.poll(shownTooltips).toEqual({ copy: true, edit: false });
    await userEvent.hover(screen.getByRole('button', { name: 'Edit' }));

    await expect.poll(shownTooltips).toEqual({ copy: false, edit: true });
  });

  test('copying again while "Copied" shows keeps it for the full period after the newer copy', async () => {
    useControlledTime();
    clipboardAccepts();
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });
    const status = screen.getByRole('status');

    await clickAndFlush(button);
    expect(status).toHaveTextContent('Copied');
    await advanceTime(1000);
    await clickAndFlush(button);
    await advanceTime(1000);
    expect(status).toHaveTextContent('Copied');
    await advanceTime(1000);

    expect(status.textContent).toBe('');
  });

  test('a slow earlier copy that fails cannot replace the result of a newer copy', async () => {
    const held = Promise.withResolvers<void>();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockImplementationOnce(() => held.promise)
      .mockResolvedValue();
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });
    const status = screen.getByRole('status');

    await userEvent.click(button);
    expect(write).toHaveBeenCalledTimes(1);
    expect(status.textContent).toBe('');
    await userEvent.click(button);
    await vi.waitFor(() => expect(status).toHaveTextContent('Copied'));
    held.reject(refusal());
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[copy] copy failed:', expect.any(DOMException)),
    );

    expect(status).toHaveTextContent('Copied');
  });

  test('a slow earlier copy that succeeds cannot replace the refusal of a newer copy', async () => {
    const held = Promise.withResolvers<void>();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockImplementationOnce(() => held.promise)
      .mockRejectedValue(refusal());
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });
    const status = screen.getByRole('status');

    await userEvent.click(button);
    await userEvent.click(button);
    await vi.waitFor(() => expect(status).toHaveTextContent("Couldn't copy"));
    await settle(() => held.resolve());

    expect(write).toHaveBeenCalledTimes(2);
    expect(status).toHaveTextContent("Couldn't copy");
  });

  test('a refused copy reads "Couldn\'t copy" until the next attempt, which can succeed', async () => {
    useControlledTime();
    const write = clipboardRefuses();
    mount(<CopyButton text={LINK} label="Copy link" />);
    const button = screen.getByRole('button', { name: 'Copy link' });
    const status = screen.getByRole('status');

    await clickAndFlush(button);
    expect(status).toHaveTextContent("Couldn't copy");
    await advanceTime(10_000);
    expect(status).toHaveTextContent("Couldn't copy");
    write.mockResolvedValue();
    await clickAndFlush(button);

    expect(status).toHaveTextContent('Copied');
  });

  test('a refused copy selects the field it copies from and says under it how to copy by hand', async () => {
    clipboardRefuses();
    mount(<InstallCommand />);
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Install command' });
    const line = screen.getByTestId('manual-copy-line');
    expect(drawn(line)).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Copy install command' }));

    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    expect(line).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
    expect(drawn(line)).toBe(true);
    expect(screen.getByRole('status')).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
  });

  test('pressed from the keyboard, a refused copy keeps the instruction on screen after focus moves into the selected field', async () => {
    clipboardRefuses();
    mount(<InstallCommand />);
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Install command' });
    const copy = screen.getByRole('button', { name: 'Copy install command' });
    screen.getByRole('button', { name: 'Before' }).focus();
    await userEvent.keyboard('{Tab}{Tab}');
    expect(document.activeElement).toBe(copy);

    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    const line = screen.getByTestId('manual-copy-line');
    expect(line).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
    expect(drawn(line)).toBe(true);
  });

  test('a copy result belongs to the text it was made for, so it clears when the text changes', async () => {
    clipboardAccepts();
    const view = mount(<CopyButton text={LINK} label="Copy link" />);
    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));

    view.rerender(<CopyButton text={OTHER_LINK} label="Copy link" />);

    expect(screen.getByRole('status').textContent).toBe('');
  });

  test('a refused copy stays cleared when its text changes and then changes back', async () => {
    clipboardRefuses();
    const view = mount(<InstallCommand />);
    const copy = screen.getByRole('button', { name: 'Copy install command' });
    await userEvent.click(copy);
    await vi.waitFor(() => expect(drawn(screen.getByTestId('manual-copy-line'))).toBe(true));

    view.rerender(<InstallCommand command={OTHER_COMMAND} />);
    view.rerender(<InstallCommand />);

    expect(screen.getByRole('status').textContent).toBe('');
    expect(drawn(screen.getByTestId('manual-copy-line'))).toBe(false);
    expect(copy).not.toHaveAttribute('data-copy-state');
  });

  test('a copy that settles after its text changed shows nothing and selects nothing', async () => {
    const held = Promise.withResolvers<void>();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementationOnce(() => held.promise);
    const view = mount(<InstallCommand />);
    const copy = screen.getByRole('button', { name: 'Copy install command' });
    await userEvent.click(copy);

    view.rerender(<InstallCommand command={OTHER_COMMAND} />);
    await settle(() => held.reject(refusal()));

    expect(screen.getByRole('status').textContent).toBe('');
    expect(document.activeElement).toBe(copy);
    expect(drawn(screen.getByTestId('manual-copy-line'))).toBe(false);
  });

  test('text given as a function is read when the button is pressed', async () => {
    const write = clipboardAccepts();
    let source = '<Chart data={[]} />';
    mount(<CopyButton text={() => source} label="Copy source" />);
    source = '<Chart data={[1, 2]} />';

    await userEvent.click(screen.getByRole('button', { name: 'Copy source' }));

    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('<Chart data={[1, 2]} />'));
  });

  test('text that cannot be produced reads as a refused copy and writes nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = clipboardAccepts();
    mount(
      <CopyButton
        text={() => {
          throw new Error('the block has no source');
        }}
        label="Copy source"
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Copy source' }));

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(write).not.toHaveBeenCalled();
  });
});

describe('CopyContent', () => {
  test('the value is the button: a refused copy selects it and a line under it says how to copy it by hand', async () => {
    clipboardRefuses();
    mount(
      <CopyContent text="WDJB-MJHT" label="Copy the code WDJB-MJHT">
        WDJB-MJHT
      </CopyContent>,
    );
    const status = screen.getByRole('status');

    await userEvent.click(screen.getByRole('button', { name: 'Copy the code WDJB-MJHT' }));

    await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe('WDJB-MJHT'));
    expect(status).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
    expect(drawn(status)).toBe(true);
    await vi.waitFor(() => expect(tooltip()).toHaveTextContent("Couldn't copy"));
  });

  test('the value button spans a centred column, as wide before a refusal as after it', async () => {
    clipboardRefuses();
    mount(
      <div data-testid="column" className="flex w-72 flex-col items-center">
        <CopyContent text="WDJB-MJHT" label="Copy the code WDJB-MJHT">
          WDJB-MJHT
        </CopyContent>
      </div>,
    );
    const column = screen.getByTestId('column').getBoundingClientRect().width;
    const button = screen.getByRole('button', { name: 'Copy the code WDJB-MJHT' });
    expect(button.getBoundingClientRect().width).toBe(column);

    await userEvent.click(button);

    await vi.waitFor(() => expect(drawn(screen.getByRole('status'))).toBe(true));
    expect(button.getBoundingClientRect().width).toBe(column);
  });
});

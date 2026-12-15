import { I18nProvider } from '@lingui/react';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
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
import { CopyValue } from './CopyValue';

const ADDRESS = 'https://app.openknowledge.com/acme/product-specs/mcp';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

afterEach(() => {
  vi.restoreAllMocks();
});

function mount(ui: ReactNode) {
  return render(
    <I18nProvider i18n={i18n}>
      <div className="w-[36rem] p-8">{ui}</div>
      <div data-testid="elsewhere" className="fixed right-0 bottom-0 size-8" />
    </I18nProvider>,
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

async function pointElsewhere() {
  const elsewhere = screen.getByTestId('elsewhere');
  await userEvent.hover(elsewhere);
  expect(elsewhere.matches(':hover')).toBe(true);
}

function drawn(element: Element) {
  const box = element.getBoundingClientRect();
  return box.width > 1 && box.height > 1;
}

function shown(element: Element) {
  return (
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && drawn(element)
  );
}

describe('CopyValue', () => {
  test('the copy icon shows with nothing pointed at it, and Tab reaches it', async () => {
    mount(
      <>
        <Button>Before</Button>
        <p>
          <CopyValue text={ADDRESS} label="Copy MCP address">
            <span>{ADDRESS}</span>
          </CopyValue>
        </p>
      </>,
    );
    await pointElsewhere();
    await transitionsSettled();
    const copy = screen.getByRole('button', { name: 'Copy MCP address' });
    expect(shown(copy)).toBe(true);

    screen.getByRole('button', { name: 'Before' }).focus();
    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(copy);
  });

  test('the copy icon stays shown through a copy and after "Copied" ends', async () => {
    const write = clipboardAccepts();
    mount(
      <p>
        <CopyValue text={ADDRESS} label="Copy MCP address">
          <span>{ADDRESS}</span>
        </CopyValue>
      </p>,
    );
    await pointElsewhere();
    const copy = screen.getByRole('button', { name: 'Copy MCP address' });
    const status = screen.getByRole('status');
    useControlledTime();

    await clickAndFlush(copy);
    expect(write).toHaveBeenLastCalledWith(ADDRESS);
    expect(status).toHaveTextContent('Copied');
    await transitionsSettled();
    expect(shown(copy)).toBe(true);

    await advanceTime(1500);
    expect(status.textContent).toBe('');
    await transitionsSettled();
    expect(shown(copy)).toBe(true);
  });

  test('a refused copy selects the value and says under it how to copy it by hand', async () => {
    const write = clipboardRefuses();
    mount(
      <p>
        <CopyValue text={ADDRESS} label="Copy MCP address">
          <span>{ADDRESS}</span>
        </CopyValue>
      </p>,
    );
    const copy = screen.getByRole('button', { name: 'Copy MCP address' });
    const status = screen.getByRole('status');

    await userEvent.click(copy);
    await vi.waitFor(() => expect(status).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
    expect(window.getSelection()?.toString()).toBe(ADDRESS);
    expect(drawn(status)).toBe(true);

    write.mockResolvedValue();
    await userEvent.click(copy);
    await vi.waitFor(() => expect(status).toHaveTextContent('Copied'));
    expect(drawn(status)).toBe(false);
  });
});

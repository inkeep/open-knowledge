import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { Button } from './base-button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './base-tooltip';

afterEach(cleanup);

function openPopup(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-slot="tooltip-content"]:not([data-closed])');
}

async function nextFrames(count: number): Promise<void> {
  for (let frame = 0; frame < count; frame += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}

test('on a touch screen, keyboard focus opens a tooltip and focus that follows a touch does not', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  render(
    <TooltipProvider>
      <Button>Before</Button>
      <Tooltip>
        <TooltipTrigger render={<Button aria-label="Bold" />}>B</TooltipTrigger>
        <TooltipContent>Bold, Command B</TooltipContent>
      </Tooltip>
    </TooltipProvider>,
  );
  const before = screen.getByRole('button', { name: 'Before' });
  const trigger = screen.getByRole('button', { name: 'Bold' });

  before.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
  trigger.focus({ focusVisible: true } as FocusOptions);
  expect(document.activeElement).toBe(trigger);
  await nextFrames(2);
  expect(openPopup()).toBeNull();

  before.focus();
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(trigger);
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Bold, Command B');
});

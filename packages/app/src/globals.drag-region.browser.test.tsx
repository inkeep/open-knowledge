import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test } from 'vitest';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import * as BaseUiTooltip from '@/components/ui/base-tooltip';
import * as RadixTooltip from '@/components/ui/tooltip';
import { ParkingActivity } from '@/lib/activity-park';

afterEach(cleanup);

function TitleBar() {
  return (
    <>
      <style>{'[data-title-bar] { -webkit-app-region: drag; }'}</style>
      <div data-electron-drag="" data-title-bar="" data-testid="title-bar" />
    </>
  );
}

function titleBarRegion(): string {
  return getComputedStyle(screen.getByTestId('title-bar')).getPropertyValue('-webkit-app-region');
}

function Documents({ shown, children }: { shown: 'first' | 'notes'; children: ReactNode }) {
  return (
    <>
      <TitleBar />
      <ParkingActivity visible={shown === 'first'}>
        <div>{children}</div>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'notes'}>
        <p>Notes</p>
      </ParkingActivity>
    </>
  );
}

const formulaProperties = (
  <Popover open>
    <PopoverTrigger>Formula</PopoverTrigger>
    <PopoverContent>Inline Math Properties</PopoverContent>
  </Popover>
);

const rowOptions = (
  <DropdownMenu open>
    <DropdownMenuTrigger>Row options</DropdownMenuTrigger>
    <DropdownMenuContent>
      <DropdownMenuItem>Delete row</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
);

test('a popover open in the shown document stops the title bar dragging, and one left in a hidden document does not', async () => {
  const view = render(<Documents shown="first">{formulaProperties}</Documents>);
  await screen.findByText('Inline Math Properties');
  expect(titleBarRegion()).toBe('no-drag');

  view.rerender(<Documents shown="notes">{formulaProperties}</Documents>);
  expect(titleBarRegion()).toBe('drag');

  view.rerender(<Documents shown="first">{formulaProperties}</Documents>);
  expect(titleBarRegion()).toBe('no-drag');
});

test('a menu open in the shown document stops the title bar dragging, and one left in a hidden document does not', async () => {
  const view = render(<Documents shown="first">{rowOptions}</Documents>);
  await screen.findByRole('menu');
  expect(titleBarRegion()).toBe('no-drag');

  view.rerender(<Documents shown="notes">{rowOptions}</Documents>);
  expect(titleBarRegion()).toBe('drag');
});

test.each([
  { name: 'Radix', ui: RadixTooltip },
  { name: 'Base UI', ui: BaseUiTooltip },
])(
  'a $name tooltip open in the shown document stops the title bar dragging, and one left in a hidden document does not',
  async ({ ui }) => {
    const propertyHint = (
      <ui.TooltipProvider>
        <ui.Tooltip open>
          <ui.TooltipTrigger>Status</ui.TooltipTrigger>
          <ui.TooltipContent>Property status</ui.TooltipContent>
        </ui.Tooltip>
      </ui.TooltipProvider>
    );
    const view = render(<Documents shown="first">{propertyHint}</Documents>);
    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-content"]')?.textContent)
      .toContain('Property status');
    expect(titleBarRegion()).toBe('no-drag');

    view.rerender(<Documents shown="notes">{propertyHint}</Documents>);
    expect(titleBarRegion()).toBe('drag');

    view.rerender(<Documents shown="first">{propertyHint}</Documents>);
    expect(titleBarRegion()).toBe('no-drag');
  },
);

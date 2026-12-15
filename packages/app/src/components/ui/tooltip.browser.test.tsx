import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import * as BaseUiTooltip from './base-tooltip';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip';

afterEach(cleanup);

describe('tooltips beside a window drag region', () => {
  withAppStylesheet();

  const primitives = [
    { name: 'Radix', ui: { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } },
    { name: 'Base UI', ui: BaseUiTooltip },
  ];

  test.each(primitives)(
    'a $name tooltip turns the drag strip no-drag while open, and the strip is drag again once the pointer crossing it closes the tooltip',
    async ({ ui }) => {
      render(
        <ui.TooltipProvider>
          <header className="flex h-10 items-center">
            <ui.Tooltip>
              <ui.TooltipTrigger
                data-testid="trigger"
                className="[-webkit-app-region:no-drag]"
                type="button"
              >
                Cloud
              </ui.TooltipTrigger>
              <ui.TooltipContent>Cloud build</ui.TooltipContent>
            </ui.Tooltip>
            <div
              data-electron-drag=""
              data-testid="drag-strip"
              className="h-10 w-[300px] [-webkit-app-region:drag]"
            />
          </header>
        </ui.TooltipProvider>,
      );
      const dragStrip = screen.getByTestId('drag-strip');
      const appRegion = () => getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region');
      const tooltip = () => document.querySelector('[data-slot="tooltip-content"]');
      expect(appRegion()).toBe('drag');

      await userEvent.hover(screen.getByTestId('trigger'));
      await expect.poll(tooltip).not.toBeNull();
      expect(appRegion()).toBe('no-drag');

      await userEvent.hover(dragStrip, { position: { x: 150, y: 20 } });
      await userEvent.hover(dragStrip, { position: { x: 250, y: 20 } });
      await expect.poll(tooltip).toBeNull();
      expect(appRegion()).toBe('drag');
    },
  );
});

test('a side tooltip stays inside the window when neither side has room for its full width', async () => {
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(900, 800);
  render(
    <TooltipProvider>
      <Tooltip open>
        <TooltipTrigger asChild>
          <span style={{ position: 'fixed', left: 265, top: 180, width: 384, height: 32 }}>
            .claude/skills/note-taking
          </span>
        </TooltipTrigger>
        <TooltipContent side="right">
          Installed at .claude/skills/note-taking, click to remove it from this location and every
          agent that reads it there
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>,
  );

  await screen.findByRole('tooltip');
  const content = document.querySelector<HTMLElement>('[data-slot="tooltip-content"]');
  if (content === null) throw new Error('tooltip content missing');
  const inside = () => {
    const { left, right } = content.getBoundingClientRect();
    return left >= 0 && right <= innerWidth;
  };
  await expect.poll(inside).toBe(true);
});

test('a Radix tooltip reopens when focus returns during its exit animation', async () => {
  const style = document.createElement('style');
  style.textContent = `
    @keyframes held-tooltip-exit { to { opacity: 0; } }
    [data-testid="radix-refocus-content"][data-state="closed"] {
      animation: held-tooltip-exit 1s paused !important;
    }
  `;
  document.head.append(style);
  onTestFinished(() => style.remove());

  render(
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger data-testid="radix-refocus-trigger">Agents</TooltipTrigger>
        <TooltipContent data-testid="radix-refocus-content">Agents shortcut</TooltipContent>
      </Tooltip>
      <button type="button">Away</button>
    </TooltipProvider>,
  );

  const trigger = screen.getByTestId('radix-refocus-trigger');
  const content = () =>
    document.querySelector<HTMLElement>('[data-testid="radix-refocus-content"]');

  trigger.focus();
  await expect.poll(() => content()?.dataset.state).toMatch(/open/);
  const opened = content();

  await userEvent.tab();
  await expect.poll(() => content()?.dataset.state).toBe('closed');
  expect(content()).toBe(opened);

  await userEvent.tab({ shift: true });
  await expect.poll(() => document.activeElement === trigger).toBe(true);
  await expect.poll(() => content()?.dataset.state ?? 'missing').toMatch(/open/);
  expect(content()).toBe(opened);
  await expect.poll(() => document.querySelector('[role="tooltip"]')).not.toBeNull();
});

test('opening a Radix tooltip closes another one that is still open', async () => {
  render(
    <TooltipProvider delayDuration={0}>
      <div className="flex gap-40 p-16">
        <Tooltip>
          <TooltipTrigger data-testid="hovered-trigger">Share</TooltipTrigger>
          <TooltipContent data-testid="hovered-content">Share this page</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger data-testid="focused-trigger">Export</TooltipTrigger>
          <TooltipContent data-testid="focused-content">Export this page</TooltipContent>
        </Tooltip>
      </div>
    </TooltipProvider>,
  );
  const state = (testId: string) =>
    document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.dataset.state ?? 'missing';

  await userEvent.hover(screen.getByTestId('hovered-trigger'));
  await expect.poll(() => state('hovered-content')).toMatch(/open/);

  screen.getByTestId('focused-trigger').focus();
  await expect.poll(() => state('focused-content')).toMatch(/open/);
  await expect.poll(() => state('hovered-content')).not.toMatch(/open/);
});

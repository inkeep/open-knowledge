import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';
import {
  advanceTime,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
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
  const viewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(viewport.width, viewport.height));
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
      <button type="button">Before Agents</button>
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

  screen.getByRole('button', { name: 'Before Agents' }).focus();
  await userEvent.tab();
  expect(trigger).toHaveFocus();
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

const UPSTREAM_MOTION_TOKENS = [
  'data-[side=bottom]:slide-in-from-top-2',
  'data-[side=left]:slide-in-from-right-2',
  'data-[side=right]:slide-in-from-left-2',
  'data-[side=top]:slide-in-from-bottom-2',
  'data-[state=delayed-open]:animate-in',
  'data-[state=delayed-open]:fade-in-0',
  'data-[state=delayed-open]:zoom-in-95',
  'data-open:animate-in',
  'data-open:fade-in-0',
  'data-open:zoom-in-95',
  'data-closed:animate-out',
  'data-closed:fade-out-0',
  'data-closed:zoom-out-95',
] as const;

const A11Y_OPT_IN_TOKENS = [
  'motion-reduce:data-open:animate-none',
  'motion-reduce:data-closed:animate-none',
  'motion-reduce:data-[state=delayed-open]:animate-none',
  'motion-reduce:duration-0',
] as const;

const SNAPPY_TOKENS = [
  'transition-[opacity,scale]',
  'ease-(--ease-out-strong)',
  'starting:opacity-0',
  'starting:scale-95',
  'data-closed:duration-0',
  'duration-100',
  'FORKED FROM radix-nova',
] as const;

async function renderOpenTooltip() {
  await act(async () => {
    render(
      <TooltipProvider>
        <Tooltip open={true}>
          <TooltipTrigger asChild>
            <button type="button">Target</button>
          </TooltipTrigger>
          <TooltipContent forceMount={true}>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    await Promise.resolve();
  });
}

describe('Tooltip runtime contracts', () => {
  withAppStylesheet();

  test('exports the full Tooltip API surface', async () => {
    const mod = await import('./tooltip');
    for (const name of ['Tooltip', 'TooltipContent', 'TooltipProvider', 'TooltipTrigger']) {
      expect(typeof (mod as Record<string, unknown>)[name]).toBe('function');
    }
  });

  async function openFirstHoverAtZeroDelay() {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Target</button>
          </TooltipTrigger>
          <TooltipContent>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    fireEvent.pointerMove(screen.getByRole('button', { name: 'Target' }), {
      pointerType: 'mouse',
      movementX: 4,
    });
    await advanceTime(0);
  }

  test('default provider delay opens the first hover without waiting for a timer', async () => {
    useControlledTime();
    await openFirstHoverAtZeroDelay();
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip body');
  });

  function touchTap(target: HTMLElement) {
    const browserTouchTapSequence = [
      () =>
        target.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }),
        ),
      () =>
        target.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }),
        ),
      () => target.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'touch' })),
      () => target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
      () => target.focus(),
      () => target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })),
      () => target.click(),
    ];
    for (const step of browserTouchTapSequence) act(step);
  }

  function renderTouchTarget() {
    const appearances: string[] = [];
    const collect = (records: MutationRecord[]) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        if (!(node instanceof Element)) continue;
        const content =
          node.closest('[data-slot="tooltip-content"]') ??
          node.querySelector('[data-slot="tooltip-content"]');
        if (content) appearances.push(content.textContent ?? '');
      }
    };
    const observer = new MutationObserver(collect);
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());
    render(
      <TooltipProvider>
        <button type="button">Elsewhere</button>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Target</button>
          </TooltipTrigger>
          <TooltipContent>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    const target = screen.getByRole('button', { name: 'Target' });
    return {
      target,
      shown: () => appearances,
      stop: () => {
        collect(observer.takeRecords());
        observer.disconnect();
      },
    };
  }

  test('a touch tap activates the trigger without flashing its tooltip', () => {
    const { target, shown, stop } = renderTouchTarget();
    let clicks = 0;
    target.addEventListener('click', () => {
      clicks += 1;
    });

    touchTap(target);
    touchTap(target);
    stop();

    expect(clicks).toBe(2);
    expect(document.activeElement).toBe(target);
    expect(shown()).toEqual([]);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  test('a stationary synthetic mouse move after a touch tap does not open the tooltip, a real one does', async () => {
    useControlledTime();
    const { target, shown, stop } = renderTouchTarget();
    const mouseMove = async (movementX: number) => {
      act(() => {
        target.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', movementX }),
        );
      });
      await advanceTime(0);
    };

    touchTap(target);
    await mouseMove(0);
    expect(shown()).toEqual([]);

    await mouseMove(4);
    stop();
    expect(screen.getByRole('tooltip').textContent).toBe('Tooltip body');
  });

  test('keyboard focus after a touch tap still opens the tooltip', async () => {
    const { target, stop } = renderTouchTarget();

    touchTap(screen.getByRole('button', { name: 'Elsewhere' }));
    await userEvent.tab();
    stop();

    expect(document.activeElement).toBe(target);
    expect(screen.getByRole('tooltip').textContent).toBe('Tooltip body');
  });

  test('Escape dismisses an open tooltip', async () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Target</button>
          </TooltipTrigger>
          <TooltipContent>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    await userEvent.hover(page.getByRole('button', { name: 'Target' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Tooltip body');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  test.each([
    { arrow: undefined, svgs: 1 },
    { arrow: false, svgs: 0 },
  ])('renders the arrow unless arrow=false ($arrow)', async ({ arrow, svgs }) => {
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger asChild>
            <button type="button">Target</button>
          </TooltipTrigger>
          <TooltipContent arrow={arrow}>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const content = document.querySelector('[data-slot="tooltip-content"]');
    expect(content).toBeTruthy();
    expect(content?.querySelectorAll('svg')).toHaveLength(svgs);
  });

  test('content carries delayed-open motion and reduced-motion opt-in at runtime', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    useControlledTime();
    await openFirstHoverAtZeroDelay();
    const content = screen.getByText('Tooltip body', { selector: '[data-slot="tooltip-content"]' });
    expect(content).toHaveAttribute('data-state', 'delayed-open');
    expect(getComputedStyle(content).animationName).not.toBe('none');
    expectVisualClassTokens(content.className, [
      ...UPSTREAM_MOTION_TOKENS,
      'origin-(--radix-tooltip-content-transform-origin)',
      ...A11Y_OPT_IN_TOKENS,
    ]);

    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    expect(getComputedStyle(content).animationName).toBe('none');
  });

  test('snappy transition tier does not return', async () => {
    await renderOpenTooltip();

    const className =
      document.querySelector('[data-slot="tooltip-content"]')?.getAttribute('class') ?? '';

    expectVisualClassTokensAbsent(className, SNAPPY_TOKENS);
  });
});

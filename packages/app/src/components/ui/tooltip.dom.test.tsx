import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';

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
  const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import('./tooltip');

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
  afterEach(() => cleanup());

  test('exports the full Tooltip API surface', async () => {
    const mod = await import('./tooltip');
    for (const name of ['Tooltip', 'TooltipContent', 'TooltipProvider', 'TooltipTrigger']) {
      expect(typeof (mod as Record<string, unknown>)[name]).toBe('function');
    }
  });

  test('default provider delay opens the first hover without waiting for a timer', async () => {
    const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import('./tooltip');
    const user = userEvent.setup();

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

    await user.hover(screen.getByRole('button', { name: 'Target' }));
    await Promise.resolve();

    expect(screen.getByRole('tooltip').textContent).toBe('Tooltip body');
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

  async function renderTouchTarget() {
    const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import('./tooltip');
    const user = userEvent.setup();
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
      user,
      target,
      shown: () => appearances,
      stop: () => {
        collect(observer.takeRecords());
        observer.disconnect();
      },
    };
  }

  test('a touch tap activates the trigger without flashing its tooltip', async () => {
    const { target, shown, stop } = await renderTouchTarget();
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
    const { target, shown, stop } = await renderTouchTarget();
    const mouseMove = (movementX: number) =>
      act(() => {
        target.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', movementX }),
        );
      });

    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    touchTap(target);
    mouseMove(0);
    await settle();
    expect(shown()).toEqual([]);

    mouseMove(4);
    await settle();
    stop();
    expect(screen.getByRole('tooltip').textContent).toBe('Tooltip body');
  });

  test('keyboard focus after a touch tap still opens the tooltip', async () => {
    const { user, target, stop } = await renderTouchTarget();

    touchTap(screen.getByRole('button', { name: 'Elsewhere' }));
    await user.tab();
    stop();

    expect(document.activeElement).toBe(target);
    expect(screen.getByRole('tooltip').textContent).toBe('Tooltip body');
  });

  test('Escape dismisses an open tooltip', async () => {
    const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import('./tooltip');
    const user = userEvent.setup();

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

    await user.hover(screen.getByRole('button', { name: 'Target' }));
    expect(screen.getByRole('tooltip').textContent).toBe('Tooltip body');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  test.each([
    { arrow: undefined, svgs: 1 },
    { arrow: false, svgs: 0 },
  ])('renders the arrow unless arrow=false ($arrow)', async ({ arrow, svgs }) => {
    const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import('./tooltip');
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
    expect(content?.querySelectorAll('svg').length).toBe(svgs);
  });

  test('content carries delayed-open motion and reduced-motion opt-in at runtime', async () => {
    await renderOpenTooltip();

    const content = document.querySelector('[data-slot="tooltip-content"]');
    expect(content).toBeTruthy();
    const className = content?.getAttribute('class') ?? '';

    expectVisualClassTokens(className, [
      ...UPSTREAM_MOTION_TOKENS,
      'origin-(--radix-tooltip-content-transform-origin)',
      ...A11Y_OPT_IN_TOKENS,
    ]);
  });

  test('snappy transition tier does not return', async () => {
    await renderOpenTooltip();

    const className =
      document.querySelector('[data-slot="tooltip-content"]')?.getAttribute('class') ?? '';

    expectVisualClassTokensAbsent(className, SNAPPY_TOKENS);
  });
});

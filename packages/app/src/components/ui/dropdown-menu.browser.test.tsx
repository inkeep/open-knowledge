import { act, render } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';

const A11Y_OPT_IN = [
  'motion-reduce:data-open:animate-none',
  'motion-reduce:data-closed:animate-none',
  'motion-reduce:duration-0',
] as const;

const UPSTREAM_MOTION_TOKENS = [
  'duration-100',
  'data-open:animate-in',
  'data-open:fade-in-0',
  'data-open:zoom-in-95',
  'data-closed:animate-out',
  'data-closed:fade-out-0',
  'data-closed:zoom-out-95',
  'data-[side=bottom]:slide-in-from-top-2',
  'data-[side=left]:slide-in-from-right-2',
  'data-[side=right]:slide-in-from-left-2',
  'data-[side=top]:slide-in-from-bottom-2',
] as const;

const SNAPPY_TOKENS = [
  'transition-[opacity,scale]',
  'ease-(--ease-out-strong)',
  'starting:opacity-0',
  'starting:scale-95',
  'data-closed:duration-0',
  'FORKED FROM radix-nova',
] as const;

async function renderDropdownMenu(dir: 'ltr' | 'rtl' = 'ltr') {
  const {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
  } = await import('./dropdown-menu');

  await act(async () => {
    render(
      <DropdownMenu open={true} dir={dir}>
        <DropdownMenuTrigger>Target</DropdownMenuTrigger>
        <DropdownMenuContent forceMount={true}>
          <DropdownMenuItem>Open</DropdownMenuItem>
          <DropdownMenuItem inset={true}>Inset</DropdownMenuItem>
          <DropdownMenuCheckboxItem checked={true}>Checked</DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup value="selected">
            <DropdownMenuRadioItem value="selected">Selected</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuLabel inset={true}>Label</DropdownMenuLabel>
          <DropdownMenuSub open={true}>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent forceMount={true}>
              <DropdownMenuItem>Nested</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    await Promise.resolve();
  });
}

describe('DropdownMenu runtime class contracts', () => {
  withAppStylesheet();

  test('exports the full DropdownMenu API surface', async () => {
    const mod = await import('./dropdown-menu');
    for (const name of [
      'DropdownMenu',
      'DropdownMenuCheckboxItem',
      'DropdownMenuContent',
      'DropdownMenuGroup',
      'DropdownMenuItem',
      'DropdownMenuLabel',
      'DropdownMenuPortal',
      'DropdownMenuRadioGroup',
      'DropdownMenuRadioItem',
      'DropdownMenuSeparator',
      'DropdownMenuShortcut',
      'DropdownMenuSub',
      'DropdownMenuSubContent',
      'DropdownMenuSubTrigger',
      'DropdownMenuTrigger',
    ]) {
      expect(typeof (mod as Record<string, unknown>)[name]).toBe('function');
    }
  });

  test.each(['dropdown-menu-content', 'dropdown-menu-sub-content'] as const)(
    '%s carries keyframe motion and reduced-motion opt-in at runtime',
    async (slot) => {
      onTestFinished(async () => {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      });
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
      });
      await renderDropdownMenu();

      const surface = document.querySelector(`[data-slot="${slot}"]`);
      expect.assert(surface);
      const className = surface.getAttribute('class');

      expectVisualClassTokens(className, [
        ...UPSTREAM_MOTION_TOKENS,
        'origin-(--radix-dropdown-menu-content-transform-origin)',
        ...A11Y_OPT_IN,
      ]);
      expect(getComputedStyle(surface).animationName).not.toBe('none');

      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
      expect(getComputedStyle(surface).animationName).toBe('none');
    },
  );

  test('content keeps its closed-state overflow clip and subtrigger highlight classes', async () => {
    await renderDropdownMenu();

    const content = document.querySelector('[data-slot="dropdown-menu-content"]');
    expectVisualClassTokens(content?.getAttribute('class'), [
      'data-[state=closed]:overflow-hidden',
    ]);

    const trigger = document.querySelector('[data-slot="dropdown-menu-sub-trigger"]');
    expectVisualClassTokens(trigger?.getAttribute('class'), [
      'data-open:bg-accent',
      'data-open:text-accent-foreground',
    ]);
  });

  test('subtrigger chevrons use logical spacing for trailing RTL alignment', async () => {
    await renderDropdownMenu('rtl');

    const trigger = document.querySelector('[data-slot="dropdown-menu-sub-trigger"]');
    expect.assert(trigger);
    const chevron = trigger.querySelector('svg');
    expect.assert(chevron);
    expectVisualClassTokens(chevron.getAttribute('class'), ['ms-auto']);
    expectVisualClassTokensAbsent(chevron.getAttribute('class'), ['ml-auto']);
    expect(getComputedStyle(trigger).direction).toBe('rtl');
    const item = trigger.getBoundingClientRect();
    const icon = chevron.getBoundingClientRect();
    expect(icon.width).toBeGreaterThan(0);
    expect(icon.right).toBeLessThan(item.left + item.width / 2);
  });

  test('item insets and selection indicators use logical positioning', async () => {
    await renderDropdownMenu();

    for (const slot of [
      'dropdown-menu-item',
      'dropdown-menu-checkbox-item',
      'dropdown-menu-radio-item',
      'dropdown-menu-label',
      'dropdown-menu-sub-trigger',
    ]) {
      const element = document.querySelector(`[data-slot="${slot}"]`);
      expectVisualClassTokens(element?.getAttribute('class'), ['data-inset:ps-7']);
      expectVisualClassTokensAbsent(element?.getAttribute('class'), ['data-inset:pl-7']);
    }

    for (const slot of [
      'dropdown-menu-checkbox-item-indicator',
      'dropdown-menu-radio-item-indicator',
    ]) {
      const indicator = document.querySelector(`[data-slot="${slot}"]`);
      expectVisualClassTokens(indicator?.getAttribute('class'), ['end-2']);
      expectVisualClassTokensAbsent(indicator?.getAttribute('class'), ['right-2']);
    }
  });

  test('snappy transition tier and long-form state drift do not return', async () => {
    await renderDropdownMenu();

    const surfaces = [
      ...document.querySelectorAll(
        '[data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="dropdown-menu-sub-trigger"]',
      ),
    ]
      .map((el) => el.getAttribute('class') ?? '')
      .join(' ');

    expectVisualClassTokensAbsent(surfaces, SNAPPY_TOKENS);
    expect(surfaces).not.toMatch(
      /data-\[state=(?:open|closed)\]:(?:animate|fade|zoom|slide|bg|text)/,
    );
  });
});

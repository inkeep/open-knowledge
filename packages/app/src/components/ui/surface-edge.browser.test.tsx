import { screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  rgba,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import {
  AlertDialog as BaseAlertDialog,
  AlertDialogContent as BaseAlertDialogContent,
  AlertDialogDescription as BaseAlertDialogDescription,
  AlertDialogTitle as BaseAlertDialogTitle,
} from './base-alert-dialog';
import { Card, CardContent } from './base-card';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  Dialog as BaseDialog,
  DialogContent as BaseDialogContent,
  DialogDescription as BaseDialogDescription,
  DialogTitle as BaseDialogTitle,
} from './base-dialog';
import {
  DropdownMenu as BaseMenu,
  DropdownMenuContent as BaseMenuContent,
  DropdownMenuItem as BaseMenuItem,
  DropdownMenuSub as BaseMenuSub,
  DropdownMenuSubContent as BaseMenuSubContent,
  DropdownMenuSubTrigger as BaseMenuSubTrigger,
  DropdownMenuTrigger as BaseMenuTrigger,
} from './base-dropdown-menu';
import {
  Menubar,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from './base-menubar';
import { Popover, PopoverContent, PopoverTrigger } from './base-popover';
import {
  Tooltip as BaseTooltip,
  TooltipContent as BaseTooltipContent,
  TooltipProvider as BaseTooltipProvider,
  TooltipTrigger as BaseTooltipTrigger,
} from './base-tooltip';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from './combobox';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip';

function TwoRowCombobox() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox items={['First row', 'Second row']} multiple defaultOpen>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Rows" />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxList>
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {item}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

interface SurfaceKind {
  name: string;
  slot: string;
  ui: ReactElement;
  open?: () => Promise<void>;
}

const SURFACES: SurfaceKind[] = [
  {
    name: 'dialog',
    slot: 'dialog-content',
    ui: (
      <Dialog open>
        <DialogContent>
          <DialogTitle>Rename page</DialogTitle>
          <DialogDescription>Choose a new name.</DialogDescription>
        </DialogContent>
      </Dialog>
    ),
  },
  {
    name: 'Base UI dialog',
    slot: 'dialog-content',
    ui: (
      <BaseDialog open>
        <BaseDialogContent>
          <BaseDialogTitle>Rename page</BaseDialogTitle>
          <BaseDialogDescription>Choose a new name.</BaseDialogDescription>
        </BaseDialogContent>
      </BaseDialog>
    ),
  },
  {
    name: 'Base UI alert dialog',
    slot: 'alert-dialog-content',
    ui: (
      <BaseAlertDialog open>
        <BaseAlertDialogContent>
          <BaseAlertDialogTitle>Delete page?</BaseAlertDialogTitle>
          <BaseAlertDialogDescription>This cannot be undone.</BaseAlertDialogDescription>
        </BaseAlertDialogContent>
      </BaseAlertDialog>
    ),
  },
  {
    name: 'dropdown menu',
    slot: 'dropdown-menu-content',
    ui: (
      <DropdownMenu open modal={false}>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Rename</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ),
  },
  {
    name: 'dropdown submenu',
    slot: 'dropdown-menu-sub-content',
    ui: (
      <DropdownMenu open modal={false}>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>Move to</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Archive</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    ),
  },
  {
    name: 'Base UI menu',
    slot: 'dropdown-menu-content',
    ui: (
      <BaseMenu open>
        <BaseMenuTrigger>Menu</BaseMenuTrigger>
        <BaseMenuContent>
          <BaseMenuItem>Rename</BaseMenuItem>
        </BaseMenuContent>
      </BaseMenu>
    ),
  },
  {
    name: 'Base UI submenu',
    slot: 'dropdown-menu-sub-content',
    ui: (
      <BaseMenu open>
        <BaseMenuTrigger>Menu</BaseMenuTrigger>
        <BaseMenuContent>
          <BaseMenuSub open>
            <BaseMenuSubTrigger>Move to</BaseMenuSubTrigger>
            <BaseMenuSubContent>
              <BaseMenuItem>Archive</BaseMenuItem>
            </BaseMenuSubContent>
          </BaseMenuSub>
        </BaseMenuContent>
      </BaseMenu>
    ),
  },
  {
    name: 'context menu',
    slot: 'context-menu-content',
    ui: (
      <ContextMenu>
        <ContextMenuTrigger>Page</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Rename</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    ),
    open: () => userEvent.click(screen.getByText('Page'), { button: 'right' }),
  },
  {
    name: 'context submenu',
    slot: 'context-menu-sub-content',
    ui: (
      <ContextMenu>
        <ContextMenuTrigger>Page</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuSub open>
            <ContextMenuSubTrigger>Move to</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Archive</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>
    ),
    open: () => userEvent.click(screen.getByText('Page'), { button: 'right' }),
  },
  {
    name: 'menubar menu',
    slot: 'menubar-content',
    ui: (
      <Menubar>
        <MenubarMenu defaultOpen>
          <MenubarTrigger>File</MenubarTrigger>
          <MenubarContent>
            <MenubarItem>Rename</MenubarItem>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>
    ),
  },
  {
    name: 'menubar submenu',
    slot: 'menubar-sub-content',
    ui: (
      <Menubar>
        <MenubarMenu defaultOpen>
          <MenubarTrigger>File</MenubarTrigger>
          <MenubarContent>
            <MenubarSub open>
              <MenubarSubTrigger>Move to</MenubarSubTrigger>
              <MenubarSubContent>
                <MenubarItem>Archive</MenubarItem>
              </MenubarSubContent>
            </MenubarSub>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>
    ),
  },
  {
    name: 'popover',
    slot: 'popover-content',
    ui: (
      <Popover open>
        <PopoverTrigger>Details</PopoverTrigger>
        <PopoverContent>Last edited today</PopoverContent>
      </Popover>
    ),
  },
  {
    name: 'combobox',
    slot: 'combobox-content',
    ui: <TwoRowCombobox />,
  },
  {
    name: 'tooltip',
    slot: 'tooltip-content',
    ui: (
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Share</TooltipTrigger>
          <TooltipContent>Copy a link to this page</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    ),
  },
  {
    name: 'Base UI tooltip',
    slot: 'tooltip-content',
    ui: (
      <BaseTooltipProvider>
        <BaseTooltip open>
          <BaseTooltipTrigger>Share</BaseTooltipTrigger>
          <BaseTooltipContent>Copy a link to this page</BaseTooltipContent>
        </BaseTooltip>
      </BaseTooltipProvider>
    ),
  },
  {
    name: 'card',
    slot: 'card',
    ui: (
      <div className="p-4">
        <Card>
          <CardContent>Weekly summary</CardContent>
        </Card>
      </div>
    ),
  },
];

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

function edgeContrast(surface: Element) {
  const style = getComputedStyle(surface);
  const background = textMeasurement(surface).background;
  const against = (color: string) => fillContrast(rgba(color).slice(0, 3), background);
  if (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 1) {
    return against(style.outlineColor);
  }
  const borders = SIDES.map((side) => ({
    style: style.getPropertyValue(`border-${side}-style`),
    width: Number.parseFloat(style.getPropertyValue(`border-${side}-width`)),
    color: style.getPropertyValue(`border-${side}-color`),
  }));
  if (borders.every((border) => border.style !== 'none' && border.width >= 1)) {
    return Math.min(...borders.map((border) => against(border.color)));
  }
  return 1;
}

function arrowContrast(surface: Element) {
  const arrow = surface.querySelector('svg, [aria-hidden="true"]');
  if (arrow === null) throw new Error('No tooltip arrow rendered');
  const style = getComputedStyle(arrow);
  const paint = arrow instanceof SVGElement ? style.fill : style.backgroundColor;
  return fillContrast(rgba(paint).slice(0, 3), textMeasurement(surface).background);
}

describe('floating surfaces and cards, under forced colors', () => {
  withAppStylesheet();

  for (const kind of SURFACES) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`the ${kind.name} draws an edge that stands out from its background, ${scheme}`, async () => {
        await emulateForcedColors(scheme);
        renderWithI18n(kind.ui);
        await kind.open?.();

        await vi.waitFor(() => {
          const surface = document.querySelector(`[data-slot="${kind.slot}"]`);
          if (surface === null) throw new Error(`${kind.name} did not open`);
          expect(
            edgeContrast(surface),
            `${kind.name} forced colors ${scheme}`,
          ).toBeGreaterThanOrEqual(3);
        });
      });
    }
  }
});

describe('tooltip arrows, under forced colors', () => {
  withAppStylesheet();

  for (const kind of SURFACES.filter((surface) => surface.slot === 'tooltip-content')) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`the ${kind.name} arrow stands out from the tooltip it points from, ${scheme}`, async () => {
        await emulateForcedColors(scheme);
        renderWithI18n(kind.ui);

        await vi.waitFor(() => {
          const surface = document.querySelector(`[data-slot="${kind.slot}"]`);
          if (surface === null) throw new Error(`${kind.name} did not open`);
          expect(
            arrowContrast(surface),
            `${kind.name} arrow, forced colors ${scheme}`,
          ).toBeGreaterThanOrEqual(3);
        });
      });
    }
  }
});

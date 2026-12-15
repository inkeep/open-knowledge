import { Collapsible as BaseCollapsible } from '@base-ui/react/collapsible';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  AlertDialog as BaseAlertDialog,
  AlertDialogContent as BaseAlertDialogContent,
  AlertDialogTitle as BaseAlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Collapsible, CollapsibleContent } from '@/components/ui/base-collapsible';
import {
  Dialog as BaseDialog,
  DialogContent as BaseDialogContent,
  DialogTitle as BaseDialogTitle,
} from '@/components/ui/base-dialog';
import {
  DropdownMenu as BaseDropdownMenu,
  DropdownMenuContent as BaseDropdownMenuContent,
  DropdownMenuItem as BaseDropdownMenuItem,
  DropdownMenuTrigger as BaseDropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import {
  Popover as BasePopover,
  PopoverContent as BasePopoverContent,
  PopoverTrigger as BasePopoverTrigger,
} from '@/components/ui/base-popover';
import {
  Select as BaseSelect,
  SelectContent as BaseSelectContent,
  SelectItem as BaseSelectItem,
  SelectTrigger as BaseSelectTrigger,
  SelectValue as BaseSelectValue,
} from '@/components/ui/base-select';
import {
  Tooltip as BaseTooltip,
  TooltipContent as BaseTooltipContent,
  TooltipProvider as BaseTooltipProvider,
  TooltipTrigger as BaseTooltipTrigger,
} from '@/components/ui/base-tooltip';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { isOverlayLayerOpen } from './overlay-layers';

afterEach(cleanup);

describe('isOverlayLayerOpen', () => {
  test('false with nothing open', () => {
    renderWithI18n(<div>plain content</div>);

    expect(isOverlayLayerOpen()).toBe(false);
  });

  test('true while a modal dialog is open', async () => {
    renderWithI18n(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Overlay</DialogTitle>
          <DialogDescription>Overlay body</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    await screen.findByRole('dialog');

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test('false once the dialog closes', async () => {
    const dialog = (open: boolean) => (
      <Dialog open={open}>
        <DialogContent>
          <DialogTitle>Overlay</DialogTitle>
          <DialogDescription>Overlay body</DialogDescription>
        </DialogContent>
      </Dialog>
    );
    const view = renderWithI18n(dialog(true));
    await screen.findByRole('dialog');

    view.rerender(dialog(false));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(isOverlayLayerOpen()).toBe(false);
  });

  test('true while a dropdown menu is open', async () => {
    renderWithI18n(
      <BaseDropdownMenu open>
        <BaseDropdownMenuContent>
          <BaseDropdownMenuItem>Item</BaseDropdownMenuItem>
        </BaseDropdownMenuContent>
      </BaseDropdownMenu>,
    );
    await screen.findByRole('menu');

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test('false while a tooltip is showing — a tooltip takes no focus', async () => {
    renderWithI18n(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Trigger</TooltipTrigger>
          <TooltipContent>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    await waitFor(() => expect(screen.getAllByText('Tooltip body').length).toBeGreaterThan(0));

    expect(isOverlayLayerOpen()).toBe(false);
  });

  test('true while a dialog is open even with focus fallen back to the body', async () => {
    renderWithI18n(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Overlay</DialogTitle>
          <DialogDescription>Overlay body</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    await screen.findByRole('dialog');

    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test('an Escape handler can read the layer capture-phase, or bail on defaultPrevented', async () => {
    renderWithI18n(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Overlay</DialogTitle>
          <DialogDescription>Overlay body</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    await screen.findByRole('dialog');

    let sawLayerInCapture: boolean | null = null;
    let cancelledByBubble: boolean | null = null;
    const onCapture = () => {
      sawLayerInCapture = isOverlayLayerOpen();
    };
    const onBubble = (event: Event) => {
      cancelledByBubble = event.defaultPrevented;
    };
    window.addEventListener('keydown', onCapture, { capture: true });
    window.addEventListener('keydown', onBubble);

    try {
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
    } finally {
      window.removeEventListener('keydown', onCapture, { capture: true });
      window.removeEventListener('keydown', onBubble);
    }

    expect(sawLayerInCapture).toBe(true);
    expect(cancelledByBubble).toBe(true);
  });

  test('false while a collapsible is expanded — inline disclosure, not a layer', async () => {
    renderWithI18n(
      <Collapsible open>
        <CollapsibleContent>Collapsible body</CollapsibleContent>
      </Collapsible>,
    );
    await screen.findByText('Collapsible body');

    expect(isOverlayLayerOpen()).toBe(false);
  });
});

function LanguagesCombobox() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox items={['English', 'French']} multiple defaultOpen>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Languages" />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxList>
          {(language: string) => (
            <ComboboxItem key={language} value={language}>
              {language}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

describe('isOverlayLayerOpen with Base UI layers', () => {
  test('true while a dialog is open, and false once it closes', async () => {
    const dialog = (open: boolean) => (
      <BaseDialog open={open}>
        <BaseDialogContent>
          <BaseDialogTitle>Overlay</BaseDialogTitle>
        </BaseDialogContent>
      </BaseDialog>
    );
    const view = renderWithI18n(dialog(true));
    await screen.findByRole('dialog', { name: 'Overlay' });

    expect(isOverlayLayerOpen()).toBe(true);

    view.rerender(dialog(false));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(isOverlayLayerOpen()).toBe(false);
  });

  test('true while an alert dialog is open', async () => {
    renderWithI18n(
      <BaseAlertDialog open>
        <BaseAlertDialogContent>
          <BaseAlertDialogTitle>Stop uploads?</BaseAlertDialogTitle>
        </BaseAlertDialogContent>
      </BaseAlertDialog>,
    );
    await screen.findByRole('alertdialog', { name: 'Stop uploads?' });

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test('true while a menu a press opened is open', async () => {
    renderWithI18n(
      <BaseDropdownMenu>
        <BaseDropdownMenuTrigger>Actions</BaseDropdownMenuTrigger>
        <BaseDropdownMenuContent>
          <BaseDropdownMenuItem>Rename</BaseDropdownMenuItem>
        </BaseDropdownMenuContent>
      </BaseDropdownMenu>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await screen.findByRole('menu');

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test('true while a popover a press opened is open', async () => {
    renderWithI18n(
      <BasePopover>
        <BasePopoverTrigger>Inbox</BasePopoverTrigger>
        <BasePopoverContent aria-label="Notifications">Nothing new</BasePopoverContent>
      </BasePopover>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Inbox' }));
    await screen.findByRole('dialog', { name: 'Notifications' });

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test("true while a select's list is open", async () => {
    renderWithI18n(
      <BaseSelect items={[{ value: 'all', label: 'All' }]} defaultValue="all">
        <BaseSelectTrigger aria-label="Show">
          <BaseSelectValue />
        </BaseSelectTrigger>
        <BaseSelectContent>
          <BaseSelectItem value="all">All</BaseSelectItem>
        </BaseSelectContent>
      </BaseSelect>,
    );
    await userEvent.click(screen.getByRole('combobox', { name: 'Show' }));
    await screen.findByRole('listbox');

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test("true while a combobox's list is open", async () => {
    renderWithI18n(<LanguagesCombobox />);
    await screen.findByRole('listbox');

    expect(isOverlayLayerOpen()).toBe(true);
  });

  test('false while a tooltip is showing', async () => {
    renderWithI18n(
      <BaseTooltipProvider>
        <BaseTooltip open>
          <BaseTooltipTrigger>Home</BaseTooltipTrigger>
          <BaseTooltipContent>Home tooltip</BaseTooltipContent>
        </BaseTooltip>
      </BaseTooltipProvider>,
    );
    await screen.findByText('Home tooltip');

    expect(isOverlayLayerOpen()).toBe(false);
  });

  test('false while a collapsible panel is open', async () => {
    renderWithI18n(
      <BaseCollapsible.Root defaultOpen>
        <BaseCollapsible.Trigger>Details</BaseCollapsible.Trigger>
        <BaseCollapsible.Panel>Panel body</BaseCollapsible.Panel>
      </BaseCollapsible.Root>,
    );
    await screen.findByText('Panel body');

    expect(isOverlayLayerOpen()).toBe(false);
  });

  test('false while a popover that declines the keyboard is open', async () => {
    renderWithI18n(
      <BasePopover defaultOpen>
        <BasePopoverTrigger>Projects</BasePopoverTrigger>
        <BasePopoverContent aria-label="Projects in Acme" data-ok-declines-keyboard="">
          <div role="listbox" aria-label="Projects" />
        </BasePopoverContent>
      </BasePopover>,
    );
    await screen.findByRole('dialog', { name: 'Projects in Acme' });

    expect(isOverlayLayerOpen()).toBe(false);
  });
});

describe('isOverlayLayerOpen across documents', () => {
  function Documents({ shown }: { shown: 'formulas' | 'notes' }) {
    return (
      <>
        <ParkingActivity visible={shown === 'formulas'}>
          <div>
            <BasePopover open>
              <BasePopoverTrigger>Formula</BasePopoverTrigger>
              <BasePopoverContent>Inline Math Properties</BasePopoverContent>
            </BasePopover>
          </div>
        </ParkingActivity>
        <ParkingActivity visible={shown === 'notes'}>
          <p>Notes</p>
        </ParkingActivity>
      </>
    );
  }

  test('a popover left open in a document that is not shown does not hold the keyboard', async () => {
    const view = renderWithI18n(<Documents shown="formulas" />);
    await screen.findByText('Inline Math Properties');
    expect(isOverlayLayerOpen()).toBe(true);

    view.rerender(<Documents shown="notes" />);
    expect(isOverlayLayerOpen()).toBe(false);

    view.rerender(<Documents shown="formulas" />);
    await waitFor(() => expect(isOverlayLayerOpen()).toBe(true));
  });
});

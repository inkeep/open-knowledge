import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { Button } from './base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './base-tooltip';

function References() {
  return (
    <>
      <span data-testid="muted-fill" className="bg-muted text-foreground" />
      <Button variant="ghost" size="sm" aria-label="Closed ghost button" tabIndex={-1}>
        Closed
      </Button>
    </>
  );
}

async function settledStyle(element: HTMLElement): Promise<CSSStyleDeclaration> {
  await settleAnimations();
  return getComputedStyle(element);
}

describe('base DropdownMenu trigger', () => {
  withAppStylesheet();

  test('a ghost trigger takes the muted fill and foreground text while its menu is open', async () => {
    renderWithI18n(
      <div>
        <References />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="sm" aria-label="More actions" />}
          >
            More
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Rename</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'More actions' });
    const reference = getComputedStyle(screen.getByTestId('muted-fill'));

    trigger.focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(screen.getByRole('menuitem', { name: 'Rename' })).toBeVisible();

    const style = await settledStyle(trigger);
    expect(style.backgroundColor).toBe(reference.backgroundColor);
    expect(style.color).toBe(reference.color);
  });

  test('a ghost trigger that also shows a tooltip takes the fill for its open menu, not for its tooltip', async () => {
    renderWithI18n(
      <TooltipProvider>
        <References />
        <Tooltip>
          <DropdownMenu>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={<Button variant="ghost" size="icon-sm" aria-label="Copy page" />}
                />
              }
            >
              E
            </TooltipTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Download</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <TooltipContent role="tooltip">Copy page</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Copy page' });
    const closed = getComputedStyle(screen.getByRole('button', { name: 'Closed ghost button' }));
    const reference = getComputedStyle(screen.getByTestId('muted-fill'));

    await userEvent.hover(document.body);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(trigger);
    await expect.element(screen.getByRole('tooltip')).toBeVisible();
    const withTooltip = await settledStyle(trigger);
    expect(withTooltip.backgroundColor).toBe(closed.backgroundColor);
    expect(withTooltip.color).toBe(closed.color);

    await userEvent.keyboard('{Enter}');
    await expect.element(screen.getByRole('menuitem', { name: 'Download' })).toBeVisible();
    const withMenu = await settledStyle(trigger);
    expect(withMenu.backgroundColor).toBe(reference.backgroundColor);
    expect(withMenu.color).toBe(reference.color);
  });
});

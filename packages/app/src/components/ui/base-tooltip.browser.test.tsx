import { cleanup, render, screen } from '@testing-library/react';
import { SettingsIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { parkPointerInCorner } from '../../../tests/foundation/color-contrast.test-helper';
import { Button } from './base-button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './base-tooltip';

afterEach(cleanup);

function openPopup(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-slot="tooltip-content"]:not([data-closed])');
}

function watchDescribedBy(trigger: HTMLElement): () => readonly MutationRecord[] {
  const seen: MutationRecord[] = [];
  const observer = new MutationObserver((records) => {
    seen.push(...records);
  });
  observer.observe(trigger, { attributeFilter: ['aria-describedby'] });
  onTestFinished(() => observer.disconnect());
  return () => {
    seen.push(...observer.takeRecords());
    return seen;
  };
}

describe('Base UI tooltip kit', () => {
  test('a tooltip describes its trigger with its text only while it is open', async () => {
    await parkPointerInCorner(userEvent);
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger render={<Button aria-label="Bold" />}>B</TooltipTrigger>
          <TooltipContent>Bold, Command B</TooltipContent>
        </Tooltip>
        <div data-testid="away" style={{ height: 40 }} />
      </TooltipProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Bold' });
    const describedByChanges = watchDescribedBy(trigger);
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);

    await userEvent.hover(trigger);

    const tooltip = page.getByRole('tooltip');
    await expect.element(tooltip).toHaveTextContent('Bold, Command B');
    await expect.element(trigger).toHaveAccessibleDescription('Bold, Command B');
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.element().id);
    expect(describedByChanges()).not.toEqual([]);

    await userEvent.hover(screen.getByTestId('away'));
    await expect.poll(openPopup).toBeNull();
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);
  });

  test.each<{ readonly nameSource: string; readonly name: string; readonly tooltip: ReactNode }>([
    {
      nameSource: 'an aria-label',
      name: 'Bold',
      tooltip: (
        <Tooltip>
          <TooltipTrigger render={<Button aria-label="Bold" />}>B</TooltipTrigger>
          <TooltipContent>Bold</TooltipContent>
        </Tooltip>
      ),
    },
    {
      nameSource: 'an aria-labelledby element',
      name: 'Rename page',
      tooltip: (
        <>
          <span id="rename-page-label">{'Rename\n    page'}</span>
          <Tooltip>
            <TooltipTrigger render={<Button aria-labelledby="rename-page-label" />}>
              R
            </TooltipTrigger>
            <TooltipContent>Rename page</TooltipContent>
          </Tooltip>
        </>
      ),
    },
    {
      nameSource: 'visually hidden text',
      name: 'Settings',
      tooltip: (
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost" size="icon" />}>
            <SettingsIcon className="size-4" />
            <span className="sr-only">Settings</span>
          </TooltipTrigger>
          <TooltipContent>Settings</TooltipContent>
        </Tooltip>
      ),
    },
  ])(
    'a tooltip that only repeats the name its trigger gets from $nameSource never describes the trigger',
    async ({ name, tooltip }) => {
      render(<TooltipProvider>{tooltip}</TooltipProvider>);
      const trigger = screen.getByRole('button', { name });
      const describedByChanges = watchDescribedBy(trigger);

      await userEvent.hover(trigger);

      await expect.element(page.getByRole('tooltip')).toHaveTextContent(name);
      expect(openPopup()).not.toBeNull();
      expect(trigger).not.toHaveAccessibleDescription();
      expect(describedByChanges()).toEqual([]);
    },
  );

  test('a tooltip whose text comes to add to its trigger name describes the trigger from then on', async () => {
    function CopyLink({ copied }: { readonly copied: boolean }) {
      return (
        <TooltipProvider>
          <Tooltip open>
            <TooltipTrigger render={<Button aria-label="Copy link" />}>C</TooltipTrigger>
            <TooltipContent>{copied ? 'Copied' : 'Copy link'}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      );
    }
    const { rerender } = render(<CopyLink copied={false} />);
    const trigger = screen.getByRole('button', { name: 'Copy link' });
    await expect.element(page.getByRole('tooltip')).toHaveTextContent('Copy link');
    expect(trigger).not.toHaveAccessibleDescription();

    rerender(<CopyLink copied />);

    await expect.element(page.getByRole('tooltip')).toHaveTextContent('Copied');
    await expect.element(trigger).toHaveAccessibleDescription('Copied');
  });

  test("a trigger's own description wins over its tooltip's", async () => {
    render(
      <TooltipProvider>
        <p id="open-in-window">Opens in a new window</p>
        <Tooltip open>
          <TooltipTrigger aria-describedby="open-in-window" render={<Button aria-label="Open" />}>
            O
          </TooltipTrigger>
          <TooltipContent>Open, Command O</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Open' });
    await expect.element(page.getByRole('tooltip')).toHaveTextContent('Open, Command O');

    expect(trigger.getAttribute('aria-describedby')).toBe('open-in-window');
    expect(trigger).toHaveAccessibleDescription('Opens in a new window');
  });

  test('an undefined description on the trigger keeps the tooltip as its description', async () => {
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger aria-describedby={undefined} render={<Button aria-label="Save" />}>
            S
          </TooltipTrigger>
          <TooltipContent>Save, Command S</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Save' });
    await expect.element(page.getByRole('tooltip')).toHaveTextContent('Save, Command S');

    await expect.element(trigger).toHaveAccessibleDescription('Save, Command S');
  });

  test('a ref given to the trigger keeps the trigger element while its tooltip opens and closes', async () => {
    const refCalls: Array<HTMLElement | null> = [];
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger
            ref={(element) => {
              refCalls.push(element);
            }}
            render={<Button aria-label="Bold" />}
          >
            B
          </TooltipTrigger>
          <TooltipContent>Bold, Command B</TooltipContent>
        </Tooltip>
        <div data-testid="away" style={{ height: 40 }} />
      </TooltipProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Bold' });

    await userEvent.hover(trigger);
    await expect.element(trigger).toHaveAccessibleDescription('Bold, Command B');
    await userEvent.hover(screen.getByTestId('away'));
    await expect.poll(openPopup).toBeNull();

    expect(refCalls).toEqual([trigger]);
  });

  test('a trigger never submits the form around it, whether it renders its own button or a kit button', async () => {
    const submitted = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <TooltipProvider>
        <form
          ref={(form) => {
            form?.addEventListener('submit', submitted);
          }}
        >
          <Tooltip>
            <TooltipTrigger>Own button</TooltipTrigger>
            <TooltipContent>Own</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<Button />}>Kit button</TooltipTrigger>
            <TooltipContent>Kit</TooltipContent>
          </Tooltip>
          <button type="submit">Submit</button>
        </form>
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Own button' }));
    await userEvent.click(screen.getByRole('button', { name: 'Kit button' }));
    expect(submitted).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(submitted).toHaveBeenCalledOnce();
  });

  test.each([
    { provider: 'a hoverable', disableHoverablePopup: false, staysOpen: true },
    { provider: 'a non-hoverable', disableHoverablePopup: true, staysOpen: false },
  ])(
    'under $provider provider, moving the pointer onto the popup keeps it open: $staysOpen',
    async ({ disableHoverablePopup, staysOpen }) => {
      const openChanges: boolean[] = [];
      render(
        <TooltipProvider disableHoverablePopup={disableHoverablePopup}>
          <div style={{ paddingTop: 80 }}>
            <Tooltip onOpenChange={(open) => openChanges.push(open)}>
              <TooltipTrigger>Trigger</TooltipTrigger>
              <TooltipContent>A long enough tooltip to land the pointer on</TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>,
      );
      await userEvent.hover(screen.getByRole('button', { name: 'Trigger' }));
      const popup = await expect.poll(openPopup).not.toBeNull().then(openPopup);
      if (popup === null) throw new Error('the tooltip did not open');
      const box = popup.getBoundingClientRect();

      await userEvent.hover(popup, {
        force: true,
        position: { x: box.width / 2, y: box.height / 2 },
      });

      if (staysOpen) {
        expect(openChanges).toEqual([true]);
        expect(openPopup()).toBe(popup);
      } else {
        await expect.poll(openPopup).toBeNull();
        expect(openChanges).toEqual([true, false]);
      }
    },
  );

  test('a side tooltip stays inside the window when neither side has room for its full width', async () => {
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(900, 800);
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger
            render={
              <span style={{ position: 'fixed', left: 265, top: 180, width: 384, height: 32 }} />
            }
          >
            .claude/skills/note-taking
          </TooltipTrigger>
          <TooltipContent side="right">
            Installed at .claude/skills/note-taking, click to remove it from this location and every
            agent that reads it there
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    await expect.element(page.getByRole('tooltip')).toBeInTheDocument();
    await expect
      .poll(() => {
        const box = openPopup()?.getBoundingClientRect();
        return box !== undefined && box.left >= 0 && box.right <= innerWidth;
      })
      .toBe(true);
  });
});

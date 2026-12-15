import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SuggestionInput } from '@/editor/components/SuggestionInput';
import { ParkingActivity } from '@/lib/activity-park';
import { toast as notices } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Button } from './base-button';
import { Popover, PopoverContent, PopoverTrigger } from './base-popover';
import { BaseToaster } from './base-toast';

afterEach(() => {
  cleanup();
  notices.clearAll();
});

function nextFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

test('a popover stays open when a toast is pressed, and closes on a press elsewhere', async () => {
  renderWithI18n(
    <>
      <button type="button">Elsewhere</button>
      <Popover>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent>Popover body</PopoverContent>
      </Popover>
      <BaseToaster />
    </>,
  );
  act(() => {
    notices.show({
      title: 'Saved',
      lifetime: { kind: 'until-closed' },
      actions: { main: { kind: 'act', label: 'Toast action', onSelect: () => {} } },
    });
  });
  const toastAction = await screen.findByRole('button', { name: 'Toast action' });
  await userEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(await screen.findByText('Popover body')).toBeTruthy();

  await userEvent.click(toastAction);
  await nextFrames();
  expect(screen.getByRole('button', { name: 'Open' }).getAttribute('aria-expanded')).toBe('true');

  await userEvent.click(screen.getByRole('button', { name: 'Elsewhere' }));
  await waitFor(() => expect(screen.queryByText('Popover body')).toBeNull());
});

test('a Base notice action keeps the popover open and a click through the tray gap closes it', async () => {
  renderWithI18n(
    <>
      <Button className="fixed right-0 bottom-0 h-60 w-96">Outside</Button>
      <Popover>
        <PopoverTrigger>Open options</PopoverTrigger>
        <PopoverContent>Options</PopoverContent>
      </Popover>
      <BaseToaster />
    </>,
  );
  const untilClosed = { kind: 'until-closed' } as const;
  act(() => {
    notices.show({
      title: 'Draft available',
      actions: {
        main: {
          kind: 'act',
          label: 'Restore',
          completion: 'keep',
          onSelect: () => {
            notices.show({ title: 'Draft restored', lifetime: untilClosed });
          },
        },
      },
      lifetime: untilClosed,
    });
  });
  const trigger = page.getByRole('button', { name: 'Open options' });
  await trigger.click();
  const body = page.getByText('Options', { exact: true });
  await expect.element(body).toBeVisible();
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const draft = tray.getByRole('dialog', { name: 'Draft available' });
  await draft.getByRole('button', { name: 'Restore' }).click();
  const restored = tray.getByRole('dialog', { name: 'Draft restored' });
  await expect.element(restored).toBeVisible();
  expect(trigger.element()).toHaveAttribute('aria-expanded', 'true');
  expect(body.element()).toBeVisible();

  const bottom = restored.element().getBoundingClientRect();
  const top = draft.element().getBoundingClientRect();
  expect(top.bottom).toBeLessThan(bottom.top);
  const x = bottom.x + bottom.width / 2;
  const y = (bottom.top + top.bottom) / 2;
  const outside = page.getByRole('button', { name: 'Outside' });
  expect(document.elementFromPoint(x, y)).toBe(outside.element());
  const bounds = outside.element().getBoundingClientRect();
  await outside.click({ position: { x: x - bounds.x, y: y - bounds.y } });
  await expect.element(body).not.toBeInTheDocument();
});

test('an Escape that a layer above already handled leaves the popover open, and the next Escape closes it', async () => {
  renderWithI18n(
    <Popover defaultOpen>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent>
        <button type="button">Inside</button>
      </PopoverContent>
    </Popover>,
  );
  const inside = await screen.findByRole('button', { name: 'Inside' });
  inside.focus();
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') event.preventDefault();
    },
    { capture: true, once: true },
  );

  await userEvent.keyboard('{Escape}');
  await nextFrames();
  expect(screen.getByRole('button', { name: 'Open' }).getAttribute('aria-expanded')).toBe('true');

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Inside' })).toBeNull());
});

test('suggestions match the width of their input', async ({ annotate }) => {
  renderWithI18n(
    <div className="w-80">
      <label htmlFor="suggestion-width">Image source</label>
      <SuggestionInput
        id="suggestion-width"
        value=""
        onChange={() => {}}
        suggestionsFor={() => [{ value: '/assets/photo.png', label: 'photo.png' }]}
        listLabel="Asset suggestions"
      />
    </div>,
  );
  const input = screen.getByRole('combobox', { name: 'Image source' });
  await userEvent.click(input);
  const popup = await screen.findByRole('dialog', { name: 'Asset suggestions' });

  await waitFor(() => {
    const inputWidth = input.getBoundingClientRect().width;
    expect(inputWidth).toBeGreaterThan(0);
    expect(popup.getBoundingClientRect().width).toBe(inputWidth);
  });
  await annotate(
    JSON.stringify({
      inputWidth: input.getBoundingClientRect().width,
      popupWidth: popup.getBoundingClientRect().width,
    }),
    'geometry',
  );
});

function Documents({ shown, open }: { shown: 'formulas' | 'notes'; open: boolean }) {
  return (
    <>
      <ParkingActivity visible={shown === 'formulas'}>
        <div>
          <Popover open={open}>
            <PopoverTrigger>Formula</PopoverTrigger>
            <PopoverContent>Inline Math Properties</PopoverContent>
          </Popover>
        </div>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'notes'}>
        <p>Notes</p>
      </ParkingActivity>
    </>
  );
}

test('a popover left open when its document is left stays out of the next document, and is open again when its document returns', async () => {
  const view = renderWithI18n(<Documents shown="formulas" open />);
  const properties = await screen.findByText('Inline Math Properties');

  view.rerender(<Documents shown="notes" open />);
  expect(properties.checkVisibility()).toBe(false);

  view.rerender(<Documents shown="formulas" open />);
  await waitFor(() => expect(properties.checkVisibility()).toBe(true));
  expect(screen.getByText('Inline Math Properties')).toBe(properties);
});

test('a popover closed just before its document is left stays out of the next document, and finishes closing when its document returns', async () => {
  const view = renderWithI18n(<Documents shown="formulas" open />);
  const properties = await screen.findByText('Inline Math Properties');
  await waitFor(() => expect(properties.getAnimations()).toHaveLength(0));

  view.rerender(<Documents shown="formulas" open={false} />);
  expect(properties.getAnimations()).not.toHaveLength(0);
  view.rerender(<Documents shown="notes" open={false} />);
  expect(properties.checkVisibility()).toBe(false);

  view.rerender(<Documents shown="formulas" open={false} />);
  await waitFor(() => expect(properties.isConnected).toBe(false));
});

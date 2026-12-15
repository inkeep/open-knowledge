import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './base-dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './base-select';

afterEach(cleanup);

function Documents({ shown, children }: { shown: 'table' | 'notes'; children: ReactNode }) {
  return (
    <>
      <ParkingActivity visible={shown === 'table'}>
        <div>{children}</div>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'notes'}>
        <p>Notes</p>
      </ParkingActivity>
    </>
  );
}

function RowMenu({ open }: { open: boolean }) {
  return (
    <DropdownMenu open={open}>
      <DropdownMenuTrigger>Row options</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Delete row</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

test('a menu left open when its document is left stays out of the next document, and is open again when its document returns', async () => {
  const view = renderWithI18n(
    <Documents shown="table">
      <RowMenu open />
    </Documents>,
  );
  const menu = await screen.findByRole('menu');

  view.rerender(
    <Documents shown="notes">
      <RowMenu open />
    </Documents>,
  );
  expect(menu.checkVisibility()).toBe(false);

  view.rerender(
    <Documents shown="table">
      <RowMenu open />
    </Documents>,
  );
  await waitFor(() => expect(menu.checkVisibility()).toBe(true));
  expect(screen.getByRole('menu')).toBe(menu);
});

test('a menu closed just before its document is left stays out of the next document, and finishes closing when its document returns', async () => {
  const view = renderWithI18n(
    <Documents shown="table">
      <RowMenu open />
    </Documents>,
  );
  const menu = await screen.findByRole('menu');
  await waitFor(() => expect(menu.getAnimations()).toHaveLength(0));

  view.rerender(
    <Documents shown="table">
      <RowMenu open={false} />
    </Documents>,
  );
  expect(menu.getAnimations()).not.toHaveLength(0);
  view.rerender(
    <Documents shown="notes">
      <RowMenu open={false} />
    </Documents>,
  );
  expect(menu.checkVisibility()).toBe(false);

  view.rerender(
    <Documents shown="table">
      <RowMenu open={false} />
    </Documents>,
  );
  await waitFor(() => expect(menu.isConnected).toBe(false));
});

test("a select's list left open when its document is left stays out of the next document", async () => {
  const alignment = (
    <Select open value="left">
      <SelectTrigger aria-label="Alignment">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="left">Left</SelectItem>
        <SelectItem value="center">Center</SelectItem>
      </SelectContent>
    </Select>
  );
  const view = renderWithI18n(<Documents shown="table">{alignment}</Documents>);
  const list = await screen.findByRole('listbox');

  view.rerender(<Documents shown="notes">{alignment}</Documents>);
  expect(list.checkVisibility()).toBe(false);
});

test('a context menu left open when its document is left stays out of the next document', async () => {
  const assetMenu = (
    <ContextMenu>
      <ContextMenuTrigger>Report.pdf</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem>Open file</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
  const view = renderWithI18n(<Documents shown="table">{assetMenu}</Documents>);
  await userEvent.click(screen.getByText('Report.pdf'), { button: 'right' });
  const menu = await screen.findByRole('menu');

  view.rerender(<Documents shown="notes">{assetMenu}</Documents>);
  expect(menu.checkVisibility()).toBe(false);
});

import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { ConfigSelectSub } from './config-menu-items';

withAppStylesheet();
afterEach(cleanup);

test('shows the distinguishing ends of long model names inside their rows', async () => {
  const prefix = 'AtlasExtendedContext'.repeat(4);
  const choices = ['East', 'West'].map((region) => ({
    value: region,
    name: prefix + region,
    description: 'General purpose',
  }));
  await page.viewport(288, 720);
  render(
    <DropdownMenu>
      <DropdownMenuTrigger>Settings</DropdownMenuTrigger>
      <DropdownMenuContent>
        <ConfigSelectSub
          agentId="atlas"
          option={{
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'compact',
            options: [{ value: 'compact', name: 'Compact' }, ...choices],
          }}
          onSelect={() => {}}
        />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('menuitem', { name: /^Model/ }).click();

  for (const { name } of choices) {
    const row = page.getByRole('menuitemradio', { name, exact: true });
    await expect.element(row).toBeVisible();
    const label = row.getByText(name, { exact: true }).element();
    const text = document.createRange();
    text.selectNodeContents(label);
    const ink = text.getBoundingClientRect();
    const bounds = row.element().getBoundingClientRect();
    const labelBounds = label.getBoundingClientRect();
    expect(ink.width).toBeGreaterThan(0);
    expect(bounds.width).toBeLessThanOrEqual(window.innerWidth);
    expect.soft(ink.right, name).toBeLessThanOrEqual(Math.min(labelBounds.right, bounds.right) + 1);
    expect
      .soft(ink.bottom, name)
      .toBeLessThanOrEqual(Math.min(labelBounds.bottom, bounds.bottom) + 1);
  }
});

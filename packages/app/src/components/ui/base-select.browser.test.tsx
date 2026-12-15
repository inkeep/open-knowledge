import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './base-select';

afterEach(cleanup);

describe('a select beside a window drag region', () => {
  withAppStylesheet();

  test('an open select turns the drag strip no-drag so a click there reaches the page, and the strip is drag again once the select closes', async () => {
    renderWithI18n(
      <header className="flex h-10 items-center">
        <Select
          defaultValue="left"
          items={[
            { value: 'left', label: 'Left' },
            { value: 'center', label: 'Center' },
          ]}
        >
          <SelectTrigger aria-label="Alignment" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="left">Left</SelectItem>
            <SelectItem value="center">Center</SelectItem>
          </SelectContent>
        </Select>
        <div
          data-electron-drag=""
          data-testid="drag-strip"
          className="h-10 w-[300px] [-webkit-app-region:drag]"
        />
      </header>,
    );
    const dragStrip = screen.getByTestId('drag-strip');
    const appRegion = () => getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region');
    expect(appRegion()).toBe('drag');

    await userEvent.click(screen.getByRole('combobox', { name: 'Alignment' }));
    expect(await screen.findByRole('option', { name: 'Center' })).toBeVisible();
    expect(appRegion()).toBe('no-drag');

    await userEvent.keyboard('{Escape}');
    await expect.poll(appRegion).toBe('drag');
  });
});

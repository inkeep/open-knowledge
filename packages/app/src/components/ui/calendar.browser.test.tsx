import { render, screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { Calendar } from './calendar';

const january = new Date(2026, 0, 1);
const today = new Date(2026, 2, 15);

describe('Calendar', () => {
  test('renders a labelled month grid for the given month', () => {
    render(<Calendar month={january} today={today} />);

    expect(screen.getByRole('grid', { name: 'January 2026' })).toBeVisible();
  });

  test('shows all 31 January dates in the January grid', () => {
    render(<Calendar month={january} today={today} />);

    const grid = within(screen.getByRole('grid', { name: 'January 2026' }));
    expect(grid.getAllByRole('gridcell', { name: /January \d/ })).toHaveLength(31);
    expect(grid.getByRole('gridcell', { name: 'Thursday, January 1st, 2026' })).toBeVisible();
    expect(grid.getByRole('gridcell', { name: 'Saturday, January 31st, 2026' })).toBeVisible();
  });

  test('a caller can still override the month grid styling', () => {
    render(
      <Calendar month={january} today={today} classNames={{ month_grid: 'ok-custom-grid' }} />,
    );

    expect(screen.getByRole('grid', { name: 'January 2026' }).classList).toContain(
      'ok-custom-grid',
    );
  });
});

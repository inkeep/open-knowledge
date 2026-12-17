import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { Input } from '@/components/ui/input';
import { PropertyDisplayRow } from './PropertyDisplayRow';

describe('PropertyDisplayRow', () => {
  test('the editable label focuses its field and the shared gutter reserves space', async () => {
    const { container } = render(
      <PropertyDisplayRow icon={<span>icon</span>} label="name" htmlFor="name-input">
        <Input id="name-input" />
      </PropertyDisplayRow>,
    );

    await page.getByText('name', { exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: 'name' })).toHaveFocus();

    const gutter = container.querySelector('[data-slot="property-row-gutter"]');
    expect(gutter?.getBoundingClientRect().width).toBeGreaterThan(0);
  });

  test('renders static keys without claiming a label relationship', () => {
    render(
      <PropertyDisplayRow icon={<span>icon</span>} label="tags">
        <span>Empty</span>
      </PropertyDisplayRow>,
    );

    expect(screen.getByText('tags').closest('label')).toBeNull();
  });
});

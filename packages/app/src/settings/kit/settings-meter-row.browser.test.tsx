import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { SettingsMeterRow } from './settings-meter-row';

afterEach(cleanup);

describe('SettingsMeterRow', () => {
  test('a limited amount is one meter named by its label and read by its value text', () => {
    const { container } = render(
      <SettingsMeterRow
        label="Files"
        description="Pages and other editable documents"
        value="12 GB of 10 GB"
        valueText="12 GB of 10 GB, 2 GB over the plan"
        meter={{ value: 10, max: 10 }}
        exceeded
      />,
    );

    const meter = screen.getByRole('meter', { name: 'Files' });
    expect(meter.getAttribute('aria-valuetext')).toBe('12 GB of 10 GB, 2 GB over the plan');
    expect(meter.getAttribute('aria-valuenow')).toBe('10');
    expect(meter.getAttribute('aria-valuemax')).toBe('10');
    expect(screen.getByText('12 GB of 10 GB').closest('[aria-hidden="true"]')).toBeTruthy();
    expect(screen.getByText('Pages and other editable documents')).toBeTruthy();
    expect(container.querySelector('[data-slot="meter-track"]')).not.toBeNull();
  });

  test('an amount with no limit still reads its value and draws no bar', () => {
    const { container } = render(
      <SettingsMeterRow label="Assets" value="5 GB used" valueText="5 GB used, no limit" />,
    );

    expect(screen.getByRole('meter', { name: 'Assets' }).getAttribute('aria-valuetext')).toBe(
      '5 GB used, no limit',
    );
    expect(screen.getByText('5 GB used')).toBeTruthy();
    expect(container.querySelector('[data-slot="meter-track"]')).toBeNull();
  });
});

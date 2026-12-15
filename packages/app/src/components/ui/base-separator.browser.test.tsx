import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Separator } from './base-separator';

function separator() {
  const element = document.querySelector('[data-slot="separator"]');
  if (element === null) throw new Error('No separator rendered');
  return element;
}

describe('Separator', () => {
  test('stays out of the accessibility tree unless asked to be announced', () => {
    renderWithI18n(<Separator orientation="vertical" />);

    expect(screen.queryByRole('separator')).toBeNull();
    expect(separator().getAttribute('role')).toBe('none');
    expect(separator().hasAttribute('aria-orientation')).toBe(false);
    expect(separator().getAttribute('data-orientation')).toBe('vertical');
  });

  test('is announced with its orientation when it is not decorative', () => {
    renderWithI18n(<Separator decorative={false} orientation="vertical" />);

    expect(screen.getByRole('separator').getAttribute('aria-orientation')).toBe('vertical');
  });
});

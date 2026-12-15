import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { Button } from './base-button';

const FOCUS_FINDER = 'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

afterEach(cleanup);

test('a focus finder that reads tabindex skips a disabled button for the next control', () => {
  render(
    <div data-testid="row">
      <Button disabled>Retry</Button>
      <Button>Dismiss</Button>
    </div>,
  );

  const found = screen.getByTestId('row').querySelector<HTMLElement>(FOCUS_FINDER);

  expect(found).toBe(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.getByRole('button', { name: 'Retry' }).hasAttribute('tabindex')).toBe(false);
});

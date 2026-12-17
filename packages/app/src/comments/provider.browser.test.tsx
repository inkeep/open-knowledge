import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  __resetCommentsAvailabilityForTests,
  setCommentsAvailable,
  useCommentsAvailable,
} from './provider';

function Value() {
  return <output>{useCommentsAvailable() ? 'available' : 'unavailable'}</output>;
}

afterEach(() => {
  cleanup();
  __resetCommentsAvailabilityForTests();
});

describe('comments provider capability', () => {
  test('switches mounted comments surfaces when config reports comments', () => {
    render(<Value />);
    expect(screen.getByRole('status').textContent).toBe('unavailable');

    act(() => setCommentsAvailable(true));

    expect(screen.getByRole('status').textContent).toBe('available');
  });
});

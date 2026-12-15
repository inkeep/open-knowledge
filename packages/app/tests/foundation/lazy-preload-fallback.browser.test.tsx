import { act, render, screen } from '@testing-library/react';
import { type ReactNode, Suspense } from 'react';
import { expect, test } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

let loadStarted = false;
const held = Promise.withResolvers<{ default: () => ReactNode }>();
const Lazy = lazyWithPreload(() => {
  loadStarted = true;
  return held.promise;
});

test('allows a file to exercise the real Suspense fallback before releasing its chunk', async () => {
  expect(loadStarted).toBe(false);
  render(
    <Suspense fallback={<span>Waiting for the chunk</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(loadStarted).toBe(true);
  expect(screen.getByText('Waiting for the chunk')).not.toBeNull();
  await act(async () => {
    held.resolve({ default: () => <span>Released content</span> });
  });
  expect(screen.getByText('Released content')).not.toBeNull();
});

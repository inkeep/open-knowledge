import { render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { framesPassed } from './controlled-time.test-helper';

function Count({ expose }: { expose: (set: (value: number) => void) => void }) {
  const [value, setValue] = useState(0);
  expose(setValue);
  return <output>{value}</output>;
}

test('a frame wait for a test that already expired rejects without requesting a frame', async () => {
  const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame');
  onTestFinished(() => requestFrame.mockRestore());
  const controller = new AbortController();
  controller.abort(new Error('the test expired'));

  await expect(framesPassed(controller.signal)).rejects.toThrow('the test expired');
  expect(requestFrame).not.toHaveBeenCalled();
});

test('a frame wait aborted while it waits rejects only after React applies the work queued during it', async () => {
  let setValue: (value: number) => void = () => {};
  render(
    <Count
      expose={(set) => {
        setValue = set;
      }}
    />,
  );
  expect(screen.getByRole('status')).toHaveTextContent('0');
  const controller = new AbortController();

  const waiting = framesPassed(controller.signal);
  setValue(1);
  controller.abort(new Error('the test expired'));

  await expect(waiting).rejects.toThrow('the test expired');
  expect(screen.getByRole('status')).toHaveTextContent('1');
});

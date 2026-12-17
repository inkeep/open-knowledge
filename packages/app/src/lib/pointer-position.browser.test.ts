import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { getLastPointerPosition, installPointerPositionTracker } from './pointer-position';

beforeEach(async ({ onTestFinished }) => {
  await commands.parkPointerOutsideViewport();
  onTestFinished(() => commands.parkPointerOutsideViewport());
});

function startTracker(): () => void {
  const stop = installPointerPositionTracker();
  onTestFinished(stop);
  return stop;
}

async function movePointerTo(x: number, y: number): Promise<void> {
  await userEvent.pointer({ coords: { x, y } });
}

describe('last-known pointer position', () => {
  test('reports nothing until the pointer moves, then where it moved to', async () => {
    startTracker();
    expect(getLastPointerPosition()).toBeNull();

    await movePointerTo(120, 48);
    expect(getLastPointerPosition()).toEqual({ x: 120, y: 48 });

    await movePointerTo(200, 90);
    expect(getLastPointerPosition()).toEqual({ x: 200, y: 90 });
  });

  test('forgets the position once the pointer leaves the window', async () => {
    const target = document.createElement('div');
    target.style.cssText = 'position: fixed; inset: 0 auto 0 0; width: 160px;';
    document.body.append(target);
    onTestFinished(() => target.remove());
    startTracker();

    const pointerOut = vi.fn();
    const listener = new AbortController();
    onTestFinished(() => listener.abort());
    window.addEventListener(
      'pointerout',
      (event) => {
        if (event.target === target && event.relatedTarget !== null)
          pointerOut(getLastPointerPosition());
      },
      { signal: listener.signal },
    );

    await movePointerTo(120, 48);
    expect(getLastPointerPosition()).toEqual({ x: 120, y: 48 });

    await movePointerTo(200, 90);
    expect(pointerOut).toHaveBeenCalledExactlyOnceWith({ x: 120, y: 48 });
    expect(getLastPointerPosition()).toEqual({ x: 200, y: 90 });

    await commands.parkPointerOutsideViewport();
    expect(getLastPointerPosition()).toBeNull();
  });

  test('a second install does not let the first disposer blind the second', async () => {
    const stop = startTracker();
    const stopAgain = installPointerPositionTracker();
    await movePointerTo(200, 90);

    expect(stopAgain).toBe(stop);
    expect(getLastPointerPosition()).toEqual({ x: 200, y: 90 });

    stop();
    expect(getLastPointerPosition()).toBeNull();

    startTracker();
    await movePointerTo(15, 25);
    expect(getLastPointerPosition()).toEqual({ x: 15, y: 25 });
  });

  test('reports nothing once uninstalled, and stops recording', async () => {
    const stop = startTracker();
    await movePointerTo(120, 48);
    expect(getLastPointerPosition()).toEqual({ x: 120, y: 48 });

    stop();
    expect(getLastPointerPosition()).toBeNull();

    await movePointerTo(200, 90);
    expect(getLastPointerPosition()).toBeNull();
  });
});

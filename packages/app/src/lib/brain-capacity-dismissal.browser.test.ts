import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  dismissBrainCapacityWarning,
  forgetBrainCapacityWarningDismissal,
  useBrainCapacityWarningDismissed,
} from './brain-capacity-dismissal';
import { enterBrain, switchBrainScope } from './brain-scope';

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showLocalBrain(id: string): void {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4100',
  });
}

const frames: HTMLIFrameElement[] = [];

function anotherWindow(): Window {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  const view = frame.contentWindow;
  if (view === null) throw new Error('the second window did not open');
  return view;
}

afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe('the capacity warning dismissal', () => {
  test("is stored under the shown brain's name, holds for that brain only, and is forgotten on request", () => {
    showLocalBrain(LOCAL_BRAIN);
    const { result } = renderHook(() => useBrainCapacityWarningDismissed());
    expect(result.current).toBe(false);

    act(() => dismissBrainCapacityWarning());

    expect(
      localStorage.getItem(
        'ok@local/11111111-2222-4333-8444-555555555555:capacity-warning-dismissed-v1',
      ),
    ).toBe('1');
    expect(result.current).toBe(true);

    act(() => showLocalBrain(OTHER_LOCAL_BRAIN));
    expect(result.current).toBe(false);

    act(() => showLocalBrain(LOCAL_BRAIN));
    expect(result.current).toBe(true);

    act(() => forgetBrainCapacityWarningDismissal());
    expect(result.current).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  test('a dismissal made in another window for the brain shown here hides the warning here', async () => {
    showLocalBrain(OTHER_LOCAL_BRAIN);
    const { result } = renderHook(() => useBrainCapacityWarningDismissed());
    act(() => showLocalBrain(LOCAL_BRAIN));

    anotherWindow().localStorage.setItem(
      'ok@local/11111111-2222-4333-8444-555555555555:capacity-warning-dismissed-v1',
      '1',
    );

    await vi.waitFor(() => expect(result.current).toBe(true));
  });

  test('with no brain shown nothing is dismissed and nothing is stored', () => {
    const { result } = renderHook(() => useBrainCapacityWarningDismissed());

    act(() => dismissBrainCapacityWarning());

    expect(result.current).toBe(false);
    expect(localStorage.length).toBe(0);
  });
});

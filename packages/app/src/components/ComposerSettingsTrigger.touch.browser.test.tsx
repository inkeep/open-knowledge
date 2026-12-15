import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { ComposerSettingsTrigger } from '@/components/ComposerSettingsTrigger';

afterEach(cleanup);

function triggerHeight(): number {
  render(
    <ComposerSettingsTrigger label="Model: Sol" testId="trigger">
      Sol
    </ComposerSettingsTrigger>,
  );
  return page.getByTestId('trigger').element().getBoundingClientRect().height;
}

test('the composer settings trigger is 28px tall for a mouse', () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(false);
  expect(triggerHeight()).toBe(28);
});

test('the composer settings trigger grows to a 40px touch target on a touch screen', async () => {
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(triggerHeight()).toBe(40);
});

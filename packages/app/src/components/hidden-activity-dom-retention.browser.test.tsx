import { cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { ParkingActivity } from '@/lib/activity-park';

function EffectProbe({ onMount, onUnmount }: { onMount: () => void; onUnmount: () => void }) {
  useEffect(() => {
    onMount();
    return onUnmount;
  }, [onMount, onUnmount]);
  return <div data-testid="activity-probe">probe</div>;
}

afterEach(cleanup);

describe('ParkingActivity retains DOM while unmounting effects', () => {
  test('flipping visible to hidden keeps the same DOM node and runs the effect cleanup', () => {
    let mounts = 0;
    let unmounts = 0;
    const onMount = () => {
      mounts += 1;
    };
    const onUnmount = () => {
      unmounts += 1;
    };

    const { container, rerender } = render(
      <ParkingActivity visible>
        <EffectProbe onMount={onMount} onUnmount={onUnmount} />
      </ParkingActivity>,
    );
    const before = container.querySelector('[data-testid="activity-probe"]');
    expect(before).toBeVisible();
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);

    rerender(
      <ParkingActivity visible={false}>
        <EffectProbe onMount={onMount} onUnmount={onUnmount} />
      </ParkingActivity>,
    );

    const after = container.querySelector('[data-testid="activity-probe"]');
    expect(after).toBe(before);
    expect(after).not.toBeVisible();
    expect(unmounts).toBe(1);
    expect(mounts).toBe(1);

    rerender(
      <ParkingActivity visible>
        <EffectProbe onMount={onMount} onUnmount={onUnmount} />
      </ParkingActivity>,
    );
    expect(container.querySelector('[data-testid="activity-probe"]')).toBe(before);
    expect(before).toBeVisible();
    expect(mounts).toBe(2);
    expect(unmounts).toBe(1);
  });
});

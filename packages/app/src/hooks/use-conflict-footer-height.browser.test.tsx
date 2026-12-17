import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { useConflictFooterHeightVar } from './use-conflict-footer-height';

const HEIGHT_VAR = '--conflict-footer-height';

function Footer({ height, enabled = true }: { height: number; enabled?: boolean }) {
  const ref = useConflictFooterHeightVar(enabled);
  return <div ref={ref} style={{ height }} />;
}

function publishedHeight() {
  return document.documentElement.style.getPropertyValue(HEIGHT_VAR);
}

describe('useConflictFooterHeightVar ownership', () => {
  afterEach(() => {
    cleanup();
    document.documentElement.style.removeProperty(HEIGHT_VAR);
  });

  test('publishes while enabled and removes on unmount', async () => {
    const { rerender, unmount } = render(<Footer height={24} />);
    expect(publishedHeight()).toBe('24px');

    rerender(<Footer height={56} />);
    await expect.poll(publishedHeight).toBe('56px');

    unmount();
    expect(publishedHeight()).toBe('');
  });

  test('a stale instance unmounting after a newer publisher does not clear the var', () => {
    const first = render(<Footer height={24} />);
    expect(publishedHeight()).toBe('24px');
    const second = render(<Footer height={56} />);
    expect(publishedHeight()).toBe('56px');

    first.unmount();
    expect(publishedHeight()).toBe('56px');
    second.unmount();
    expect(publishedHeight()).toBe('');
  });

  test('disabled instances neither publish nor claim ownership', () => {
    const active = render(<Footer height={24} />);
    render(<Footer height={56} enabled={false} />);
    expect(publishedHeight()).toBe('24px');

    active.unmount();
    expect(publishedHeight()).toBe('');
  });
});

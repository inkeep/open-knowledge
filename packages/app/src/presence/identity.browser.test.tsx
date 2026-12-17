import { renderHook } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { useIdentity } from './identity';

describe('useIdentity', () => {
  test('shares one tab identity across editor mounts', () => {
    const first = renderHook(() => useIdentity());
    first.unmount();
    const second = renderHook(() => useIdentity());

    expect(first.result.current.tabId).toBeTruthy();
    expect(second.result.current.tabId).toBe(first.result.current.tabId);
  });
});

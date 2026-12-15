import { renderHook } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { useIdentity } from './identity';

describe('useIdentity', () => {
  test('shares one tab identity across editor mounts', () => {
    const first = renderHook(() => useIdentity());
    const second = renderHook(() => useIdentity());

    expect(second.result.current).toBe(first.result.current);
    expect(second.result.current.tabId).toBe(first.result.current.tabId);
  });
});

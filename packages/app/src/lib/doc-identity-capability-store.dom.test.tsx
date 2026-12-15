import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  __resetDocIdentityCapabilityStoreForTests,
  setStoreOwnsDocIdentity,
  useStoreOwnsDocIdentity,
} from './doc-identity-capability-store';

describe('useStoreOwnsDocIdentity', () => {
  afterEach(() => {
    cleanup();
    __resetDocIdentityCapabilityStoreForTests();
  });

  test('reads the capability a fetch reported before this consumer mounted', () => {
    setStoreOwnsDocIdentity(true);
    const { result } = renderHook(() => useStoreOwnsDocIdentity());
    expect(result.current).toBe(true);
  });

  test('re-renders when the fetch reports the capability after mount', () => {
    const { result } = renderHook(() => useStoreOwnsDocIdentity());
    expect(result.current).toBe(false);

    act(() => setStoreOwnsDocIdentity(true));
    expect(result.current).toBe(true);
  });
});

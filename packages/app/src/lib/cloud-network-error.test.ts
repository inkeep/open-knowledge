import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { isCloudNetworkError } from './cloud-network-error';

describe('cloud network error messages', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { pathname: '/test-workspace/test-brain' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each([
    'Failed to fetch',
    'Load failed',
    'NetworkError when attempting to fetch resource.',
    'Failed to fetch (cloud.example)',
    'Load failed (cloud.example)',
    'NetworkError when attempting to fetch resource. (cloud.example)',
    'Failed to fetch (127.0.0.1:35027)',
    'Load failed (127.0.0.1:35027)',
    'NetworkError when attempting to fetch resource. (127.0.0.1:35027)',
  ])('recognizes the network failure "%s"', (message) => {
    expect(isCloudNetworkError(new TypeError(message))).toBe(true);
  });

  test.each([
    'Invalid URL (cloud.example:443)',
    'Request failed: Failed to fetch (cloud.example)',
    'Failed to fetch (cloud.example) after retry',
    'Failed to fetch ()',
    'Failed to fetch (cloud example)',
  ])('rejects the different failure "%s"', (message) => {
    expect(isCloudNetworkError(new TypeError(message))).toBe(false);
  });

  test('rejects a non-network error with the same message', () => {
    expect(isCloudNetworkError(new Error('Failed to fetch (cloud.example)'))).toBe(false);
  });
});

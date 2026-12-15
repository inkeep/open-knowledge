import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  __resetUploadLimitsForTests,
  getUploadLimits,
  setUploadLimits,
  subscribeToUploadLimits,
} from './upload-limits-store';

const RAISED = { ...CLOUD_UPLOAD_LIMITS, maxSize: 6 * 1024 * 1024 * 1024 };

afterEach(() => {
  __resetUploadLimitsForTests();
  vi.restoreAllMocks();
});

describe('upload limits store', () => {
  test('notifies subscribers when the advertised limits change, not when the same limits arrive again', () => {
    let notifications = 0;
    const unsubscribe = subscribeToUploadLimits(() => {
      notifications += 1;
    });

    setUploadLimits(RAISED);
    setUploadLimits({ ...RAISED });
    setUploadLimits(CLOUD_UPLOAD_LIMITS);
    unsubscribe();
    setUploadLimits(RAISED);

    expect({ notifications, limits: getUploadLimits() }).toEqual({
      notifications: 2,
      limits: RAISED,
    });
  });

  test('a subscriber that throws neither stops the others nor the caller publishing the limits', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reached: string[] = [];
    subscribeToUploadLimits(() => {
      throw new Error('a broken view');
    });
    subscribeToUploadLimits(() => {
      reached.push('second');
    });

    expect(() => setUploadLimits(RAISED)).not.toThrow();
    expect({ reached, warned: warn.mock.calls.length }).toEqual({ reached: ['second'], warned: 1 });
  });

  test('reset clears the limits and drops subscribers', () => {
    let notifications = 0;
    subscribeToUploadLimits(() => {
      notifications += 1;
    });
    setUploadLimits(RAISED);

    __resetUploadLimitsForTests();
    setUploadLimits(RAISED);

    expect({ notifications, limits: getUploadLimits() }).toEqual({
      notifications: 1,
      limits: RAISED,
    });
  });
});

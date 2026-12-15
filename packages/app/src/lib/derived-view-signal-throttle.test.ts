import { CC1_MAX_SCOPED_DIRECTORIES } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DerivedViewChannel } from '@/lib/cc1';
import type { DocumentsChangedScope } from '@/lib/documents-events';
import {
  createDerivedViewSignalThrottle,
  DERIVED_VIEW_SIGNAL_INTERVAL_MS,
} from './derived-view-signal-throttle';

interface Emission {
  readonly channels: DerivedViewChannel[];
  readonly dirs: readonly string[] | undefined;
}

describe('createDerivedViewSignalThrottle', () => {
  let emissions: Emission[];
  let throttle: ReturnType<typeof createDerivedViewSignalThrottle>;

  beforeEach(() => {
    vi.useFakeTimers();
    emissions = [];
    throttle = createDerivedViewSignalThrottle(
      (channels: DerivedViewChannel[], scope?: DocumentsChangedScope) => {
        emissions.push({ channels, dirs: scope?.dirs === undefined ? undefined : [...scope.dirs] });
      },
    );
  });

  afterEach(() => {
    throttle.dispose();
    vi.useRealTimers();
  });

  test('passes an isolated signal through immediately with its directory scope', () => {
    throttle.signal('files', ['notes']);

    expect(emissions).toEqual([{ channels: ['files'], dirs: ['notes'] }]);
  });

  test('an agent writing every 370 ms for 12 s refreshes each view once per interval, ending on the latest state', () => {
    for (let write = 0; write < 32; write += 1) {
      throttle.signal('files', [`meetings/${write}`]);
      vi.advanceTimersByTime(370);
    }
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);

    const burstMs = 32 * 370;
    expect(emissions.length).toBeLessThanOrEqual(
      Math.ceil(burstMs / DERIVED_VIEW_SIGNAL_INTERVAL_MS) + 1,
    );
    expect(emissions.at(-1)?.dirs).toContain('meetings/31');
  });

  test('signals inside one interval collapse into one trailing refresh carrying every directory', () => {
    throttle.signal('files', ['a']);
    throttle.signal('files', ['b']);
    throttle.signal('files', ['c', 'b']);
    expect(emissions).toHaveLength(1);

    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS - 1);
    expect(emissions).toHaveLength(1);
    vi.advanceTimersByTime(1);

    expect(emissions).toHaveLength(2);
    expect(emissions[1]?.channels).toEqual(['files']);
    expect([...(emissions[1]?.dirs ?? [])].sort()).toEqual(['b', 'c']);
  });

  test('an unscoped signal inside the interval makes the trailing refresh unscoped', () => {
    throttle.signal('files', ['a']);
    throttle.signal('files', ['b']);
    throttle.signal('files');
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);

    expect(emissions.at(-1)).toEqual({ channels: ['files'], dirs: undefined });
  });

  test('a trailing scope wider than the CC1 directory cap falls back to unscoped', () => {
    throttle.signal('files', ['first']);
    for (let dir = 0; dir <= CC1_MAX_SCOPED_DIRECTORIES; dir += 1) {
      throttle.signal('files', [`dir-${dir}`]);
    }
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);

    expect(emissions.at(-1)).toEqual({ channels: ['files'], dirs: undefined });
  });

  test('each channel has its own interval, so comments are not held behind files', () => {
    throttle.signal('files');
    throttle.signal('comments');
    throttle.signal('files');

    expect(emissions.map((emission) => emission.channels)).toEqual([['files'], ['comments']]);
  });

  test('after a quiet interval the next signal is immediate again', () => {
    throttle.signal('comments');
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
    throttle.signal('comments');

    expect(emissions).toHaveLength(2);
  });

  test('dispose drops a pending trailing refresh', () => {
    throttle.signal('files');
    throttle.signal('files');
    throttle.dispose();
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
    throttle.signal('files');

    expect(emissions).toHaveLength(1);
  });
});

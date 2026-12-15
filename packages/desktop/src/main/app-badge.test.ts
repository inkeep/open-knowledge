import { describe, expect, test, vi } from 'vitest';
import {
  createAppBadge,
  dockBadgeText,
  type OverlayWindow,
  UNREAD_OVERLAY_SIZE,
  unreadOverlayBitmap,
} from './app-badge.ts';

type Call =
  | { readonly op: 'dock'; readonly text: string }
  | { readonly op: 'count'; readonly count: number }
  | {
      readonly op: 'overlay';
      readonly window: string;
      readonly icon: string | null;
      readonly description: string;
    };

function overlayWindow(name: string, calls: Call[], destroyed = false): OverlayWindow<string> {
  return {
    isDestroyed: () => destroyed,
    setOverlayIcon: (icon, description) => {
      calls.push({ op: 'overlay', window: name, icon, description });
    },
  };
}

function rig(
  platform: NodeJS.Platform,
  options: { label?: string | null; launcherSupported?: boolean } = {},
) {
  const calls: Call[] = [];
  const windows: OverlayWindow<string>[] = [];
  const log = { info: vi.fn() };
  const badge = createAppBadge<string>({
    platform,
    dock: { setBadge: (text) => calls.push({ op: 'dock', text }) },
    setBadgeCount: (count) => {
      calls.push({ op: 'count', count });
      return options.launcherSupported ?? true;
    },
    windows: () => windows,
    overlayIcon: () => 'unread-dot',
    describe: (count) => `${count} unread notifications`,
    label: options.label ?? null,
    log,
  });
  return { badge, calls, windows, log };
}

describe('macOS Dock badge', () => {
  test('shows the unread count and clears it at zero', () => {
    const { badge, calls } = rig('darwin');
    badge.setUnread(3);
    badge.setUnread(0);
    expect(calls).toEqual([
      { op: 'dock', text: '3' },
      { op: 'dock', text: '' },
    ]);
  });

  test('keeps a development instance label beside the count instead of replacing it', () => {
    const { badge, calls } = rig('darwin', { label: 'Cloud · dev2' });
    badge.setUnread(4);
    badge.setUnread(0);
    expect(calls).toEqual([
      { op: 'dock', text: 'Cloud · dev2' },
      { op: 'dock', text: 'Cloud · dev2 · 4' },
      { op: 'dock', text: 'Cloud · dev2' },
    ]);
  });

  test('never touches the launcher count or window overlays', () => {
    const { badge, calls, windows } = rig('darwin');
    windows.push(overlayWindow('main', calls));
    badge.setUnread(2);
    expect(calls.every((call) => call.op === 'dock')).toBe(true);
  });
});

describe('Linux launcher badge', () => {
  test('sets the launcher count', () => {
    const { badge, calls } = rig('linux');
    badge.setUnread(7);
    badge.setUnread(0);
    expect(calls).toEqual([
      { op: 'count', count: 7 },
      { op: 'count', count: 0 },
    ]);
  });

  test('a desktop without launcher badges is reported once', () => {
    const { badge, log } = rig('linux', { launcherSupported: false });
    badge.setUnread(1);
    badge.setUnread(2);
    expect(log.info).toHaveBeenCalledTimes(1);
  });
});

describe('Windows overlay icon', () => {
  test('marks every open window and describes the count, then clears it', () => {
    const { badge, calls, windows } = rig('win32');
    windows.push(overlayWindow('main', calls), overlayWindow('closed', calls, true));
    windows.push(overlayWindow('second', calls));
    badge.setUnread(5);
    badge.setUnread(0);
    expect(calls).toEqual([
      {
        op: 'overlay',
        window: 'main',
        icon: 'unread-dot',
        description: '5 unread notifications',
      },
      {
        op: 'overlay',
        window: 'second',
        icon: 'unread-dot',
        description: '5 unread notifications',
      },
      { op: 'overlay', window: 'main', icon: null, description: '' },
      { op: 'overlay', window: 'second', icon: null, description: '' },
    ]);
  });

  test('a window opened while something is unread gets the overlay at once', () => {
    const { badge, calls } = rig('win32');
    badge.attach(overlayWindow('early', calls));
    badge.setUnread(2);
    badge.attach(overlayWindow('late', calls));
    expect(calls).toEqual([
      {
        op: 'overlay',
        window: 'late',
        icon: 'unread-dot',
        description: '2 unread notifications',
      },
    ]);
  });
});

describe('unread counts', () => {
  test('an unchanged count repaints nothing, and negatives read as zero', () => {
    const { badge, calls } = rig('linux');
    badge.setUnread(2);
    badge.setUnread(2);
    badge.setUnread(-4);
    expect(calls).toEqual([
      { op: 'count', count: 2 },
      { op: 'count', count: 0 },
    ]);
  });

  test('the Dock text shows the count alone when no label is set', () => {
    expect(dockBadgeText(null, 12)).toBe('12');
    expect(dockBadgeText(null, 0)).toBe('');
    expect(dockBadgeText('Beta', 0)).toBe('Beta');
  });
});

describe('the Windows overlay dot', () => {
  test('is an opaque dot on a transparent square', () => {
    const pixels = unreadOverlayBitmap();
    expect(pixels).toHaveLength(UNREAD_OVERLAY_SIZE * UNREAD_OVERLAY_SIZE * 4);
    const pixel = (x: number, y: number) => {
      const offset = (y * UNREAD_OVERLAY_SIZE + x) * 4;
      return [...pixels.subarray(offset, offset + 4)];
    };
    expect(pixel(8, 8)).toEqual([0x4d, 0x48, 0xe5, 255]);
    expect(pixel(0, 0)[3]).toBe(0);
    expect(pixel(UNREAD_OVERLAY_SIZE - 1, UNREAD_OVERLAY_SIZE - 1)[3]).toBe(0);
  });
});

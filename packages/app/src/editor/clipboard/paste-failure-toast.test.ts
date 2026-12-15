import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as actualToast from '@/lib/toast';

const show = vi.fn<typeof actualToast.toast.show>();
vi.doMock('@/lib/toast', () => ({ ...actualToast, toast: { ...actualToast.toast, show } }));

// biome-ignore lint/suspicious/noExplicitAny: test-scoped dynamic import
let mod: any;

beforeEach(async () => {
  show.mockClear();
  mod = await import('./paste-failure-toast.ts');
  mod.resetPasteFailureThrottle();
});

afterEach(() => {
  show.mockClear();
});

describe('notifyPasteDegraded', () => {
  test('fires a toast on first call within a scope', () => {
    const fired = mod.notifyPasteDegraded('wysiwyg');
    expect(fired).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);
  });

  test('throttles a second call in the same scope within the window', () => {
    mod.notifyPasteDegraded('wysiwyg');
    const fired = mod.notifyPasteDegraded('wysiwyg');
    expect(fired).toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
  });

  test('separate scopes have independent throttle counters', () => {
    const a = mod.notifyPasteDegraded('wysiwyg');
    const b = mod.notifyPasteDegraded('source');
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(show).toHaveBeenCalledTimes(2);
  });

  test('custom message is passed through to the error notice', () => {
    mod.notifyPasteDegraded('wysiwyg', 'Paste was too large.');
    expect(show).toHaveBeenCalledTimes(1);
    const msg = show.mock.calls[0]?.[0].title;
    expect(msg).toBe('Paste was too large.');
  });

  test('default message mentions plain-text degradation', () => {
    mod.notifyPasteDegraded('wysiwyg');
    const msg = show.mock.calls[0]?.[0].title;
    expect(msg).toContain('plain text');
  });

  test('reset clears the throttle so next call fires again', () => {
    mod.notifyPasteDegraded('wysiwyg');
    expect(show).toHaveBeenCalledTimes(1);
    mod.resetPasteFailureThrottle();
    mod.notifyPasteDegraded('wysiwyg');
    expect(show).toHaveBeenCalledTimes(2);
  });
});

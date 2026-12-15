import { describe, expect, test, vi } from 'vitest';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { installCollaborationLifecycle } from './install-collaboration-lifecycle';

function createEvents() {
  const listeners = new Map<string, () => void>();
  return {
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    emit(type: string) {
      listeners.get(type)?.();
    },
    listeners,
  };
}

describe('installCollaborationLifecycle', () => {
  test('honors initial hidden state and removes every browser listener on cleanup', () => {
    const lifecycle = new CollaborationLifecycle();
    const windowObj = createEvents();
    const documentObj: ReturnType<typeof createEvents> & { hidden: boolean } = {
      ...createEvents(),
      hidden: true,
    };
    const cleanup = installCollaborationLifecycle({ lifecycle, windowObj, documentObj });

    expect(lifecycle.getSnapshot().hidden).toBe(true);
    expect([...windowObj.listeners.keys()]).toEqual(['pagehide', 'pageshow', 'online']);
    expect([...documentObj.listeners.keys()]).toEqual(['visibilitychange', 'freeze', 'resume']);

    cleanup?.();

    expect(windowObj.listeners.size).toBe(0);
    expect(documentObj.listeners.size).toBe(0);
  });

  test('does not resume a hidden tab when connectivity returns', () => {
    const lifecycle = new CollaborationLifecycle();
    const resume = vi.spyOn(lifecycle, 'resume');
    const windowObj = createEvents();
    const documentObj: ReturnType<typeof createEvents> & { hidden: boolean } = {
      ...createEvents(),
      hidden: true,
    };
    const cleanup = installCollaborationLifecycle({ lifecycle, windowObj, documentObj });

    windowObj.emit('online');

    expect(resume).not.toHaveBeenCalled();
    cleanup?.();
  });

  test('re-evaluates visibility before page restoration and reconnects a visible owner online', () => {
    const lifecycle = new CollaborationLifecycle();
    const owner = { suspend: vi.fn(() => {}), resume: vi.fn(() => {}) };
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    const windowObj = createEvents();
    const documentObj = { ...createEvents(), hidden: true };
    const cleanup = installCollaborationLifecycle({ lifecycle, windowObj, documentObj });

    windowObj.emit('pageshow');
    expect(owner.resume).not.toHaveBeenCalled();

    documentObj.hidden = false;
    windowObj.emit('online');
    expect(owner.resume).toHaveBeenCalledTimes(1);
    cleanup?.();
  });
});

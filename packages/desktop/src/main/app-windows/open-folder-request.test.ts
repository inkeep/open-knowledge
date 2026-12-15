import { describe, expect, it } from 'vitest';
import { createOpenFolderRequests } from './open-folder-request.ts';
import type { AppWindowId } from './registry.ts';

const id = (n: number) => n as AppWindowId;

function requestRig(options: { reported?: AppWindowId[] } = {}) {
  const reported = [...(options.reported ?? [])];
  const listeners = new Set<() => void>();
  const asked: AppWindowId[] = [];
  let opened = 0;
  const requests = createOpenFolderRequests({
    reportedWindows: () => reported,
    onReport: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openNewWindow: () => {
      opened += 1;
    },
    askToOpenFolder: (window) => asked.push(window),
  });
  const report = (window: AppWindowId) => {
    if (!reported.includes(window)) reported.push(window);
    for (const listener of listeners) listener();
  };
  return {
    requests,
    report,
    asked,
    opened: () => opened,
    listening: () => listeners.size,
  };
}

describe('Open Folder asked from a menu', () => {
  it('asks the main window that asked to open a folder, and opens no window', () => {
    const rig = requestRig({ reported: [id(1), id(2)] });

    rig.requests.request(id(2));

    expect(rig.asked).toEqual([id(2)]);
    expect(rig.opened()).toBe(0);
    expect(rig.listening()).toBe(0);
  });

  it('with no main window asking, opens one and asks it once its page has reported', () => {
    const rig = requestRig({ reported: [id(1)] });

    rig.requests.request(undefined);
    expect(rig.opened()).toBe(1);
    expect(rig.asked).toEqual([]);

    rig.report(id(1));
    expect(rig.asked).toEqual([]);

    rig.report(id(3));
    rig.report(id(3));
    expect(rig.asked).toEqual([id(3)]);
    expect(rig.listening()).toBe(0);
  });

  it('a second request replaces one still waiting, so the folder is asked for once', () => {
    const rig = requestRig();

    rig.requests.request(undefined);
    rig.requests.request(undefined);
    expect(rig.listening()).toBe(1);

    rig.report(id(4));
    expect(rig.asked).toEqual([id(4)]);
  });

  it('a main window asking drops a request still waiting for a new window', () => {
    const rig = requestRig({ reported: [id(2)] });

    rig.requests.request(undefined);
    rig.requests.request(id(2));
    rig.report(id(4));

    expect(rig.asked).toEqual([id(2)]);
    expect(rig.listening()).toBe(0);
  });

  it('stops waiting when disposed', () => {
    const rig = requestRig();

    rig.requests.request(undefined);
    rig.requests.dispose();
    rig.report(id(4));

    expect(rig.asked).toEqual([]);
    expect(rig.listening()).toBe(0);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopNotifications,
  dispatchShellWindowNotification,
} from '../main/desktop-notifications.ts';
import { localBrain } from '../main/landing/references.test-helper.ts';
import { translateEnglish } from '../main/menu-translator.ts';
import { windowKindArg } from '../shared/window-kind-arg.ts';

const exposed = new Map<string, Record<string, unknown>>();
const invocations: Array<{ readonly channel: string; readonly args: unknown[] }> = [];

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: Record<string, unknown>) => {
      exposed.set(key, value);
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      invocations.push({ channel, args });
      return Promise.resolve(undefined);
    },
    on: () => {},
    removeListener: () => {},
    send: () => {},
  },
  webUtils: { getPathForFile: () => '' },
}));

type NotificationsBridge = {
  notifications: {
    show(request: {
      subject: string;
      content:
        | { kind: 'agent-session'; state: 'needs-input' | 'stopped-waiting'; session: string }
        | { kind: 'agent-reply'; agentName: string | null; title: string | null; thread: string };
    }): Promise<void>;
    withdraw(subject: string): Promise<void>;
  };
};

async function loadBridge(): Promise<NotificationsBridge> {
  exposed.clear();
  vi.resetModules();
  const argv = process.argv;
  process.argv = [...argv, windowKindArg('main')];
  try {
    await import('./index.ts');
  } finally {
    process.argv = argv;
  }
  const bridge = exposed.get('okDesktop');
  if (bridge === undefined) throw new Error('preload did not expose okDesktop');
  return bridge as unknown as NotificationsBridge;
}

function mainService() {
  const ops: string[] = [];
  const notifications = createDesktopNotifications({
    platform: 'win32',
    api: {
      isSupported: () => true,
      removeGroup: () => ops.push('removeGroup'),
      create: (options) => {
        ops.push(`create:${options.title}|${options.body}|silent=${options.silent}`);
        return {
          show: () => ops.push('show'),
          close: () => ops.push('close'),
          on: () => undefined,
        };
      },
    },
    translate: () => translateEnglish,
    open: () => {},
    log: { info: () => {}, warn: () => {} },
  });
  return { notifications, ops };
}

const ROADMAP = { brain: localBrain(1), brainName: 'Roadmap' };

function deliverToMain(notifications: ReturnType<typeof mainService>['notifications']): void {
  for (const { channel, args } of invocations.splice(0)) {
    expect(channel).toBe('ok:menu:dispatch');
    dispatchShellWindowNotification(notifications, ROADMAP, args[0]);
  }
}

beforeEach(() => {
  invocations.length = 0;
});

describe('desktop notifications a window asks for, from preload to the main-side service', () => {
  it('an agent reply is shown under the asking brain and withdrawn again', async () => {
    const bridge = await loadBridge();
    const { notifications, ops } = mainService();

    await bridge.notifications.show({
      subject: 'thread-7',
      content: { kind: 'agent-reply', agentName: 'Codex', title: 'Spec', thread: 'thread-7' },
    });
    deliverToMain(notifications);
    await bridge.notifications.withdraw('thread-7');
    deliverToMain(notifications);

    expect(ops).toEqual(['create:Codex replied in Spec|Roadmap|silent=false', 'show', 'close']);
  });

  it('a waiting agent is replaced by a quiet banner under the same subject', async () => {
    const bridge = await loadBridge();
    const { notifications, ops } = mainService();

    await bridge.notifications.show({
      subject: 'session-1',
      content: { kind: 'agent-session', state: 'needs-input', session: 'thread-a' },
    });
    await bridge.notifications.show({
      subject: 'session-1',
      content: { kind: 'agent-session', state: 'stopped-waiting', session: 'thread-a' },
    });
    deliverToMain(notifications);

    expect(ops).toEqual([
      'create:Agent needs input in Roadmap||silent=false',
      'show',
      'close',
      'create:Agent stopped waiting in Roadmap||silent=true',
      'show',
    ]);
  });
});

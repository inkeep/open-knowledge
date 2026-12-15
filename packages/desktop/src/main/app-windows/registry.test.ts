import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, it } from 'vitest';
import { type AppWindowHandle, type AppWindowSender, createAppWindowRegistry } from './registry.ts';

const APP_ADDRESS = 'ok-app://localhost/brains/b1';

interface WindowStandIn extends AppWindowHandle {
  readonly sent: Array<{ channel: string; payload: unknown }>;
  url: string;
  destroyed: boolean;
}

function windowStandIn(id: number, webContentsId: number, url = APP_ADDRESS): WindowStandIn {
  const standIn: WindowStandIn = {
    id,
    sent: [],
    url,
    destroyed: false,
    isDestroyed: () => standIn.destroyed,
    webContents: {
      id: webContentsId,
      getURL: () => standIn.url,
      isDestroyed: () => standIn.destroyed,
      send: (channel, payload) => {
        standIn.sent.push({ channel, payload });
      },
    },
  };
  return standIn;
}

function sender(webContentsId: number, frame: { tree: number; url: string }): AppWindowSender {
  return {
    sender: { id: webContentsId, mainFrame: { frameTreeNodeId: 1 } },
    senderFrame: { frameTreeNodeId: frame.tree, url: frame.url },
  };
}

const target: WindowTarget = {
  kind: 'this-mac-home',
  arrival: { kind: 'folder-not-a-brain', folder: '/Users/someone/notes' },
};

describe('the registry of app windows', () => {
  it('admits a sender only from a registered window’s main frame at the app’s address', () => {
    const { registry, add } = createAppWindowRegistry<WindowStandIn>();
    const registered = add(windowStandIn(7, 70), 'main', null);

    expect(registry.windowOf(sender(70, { tree: 1, url: APP_ADDRESS }))).toBe(registered);
    expect(registry.windowOf(sender(70, { tree: 2, url: APP_ADDRESS }))).toBeUndefined();
    expect(registry.windowOf(sender(70, { tree: 1, url: 'https://example.com/' }))).toBeUndefined();
    expect(registry.windowOf(sender(70, { tree: 1, url: 'file:///index.html' }))).toBeUndefined();
    expect(registry.windowOf(sender(70, { tree: 1, url: '' }))).toBeUndefined();
    expect(registry.windowOf(sender(71, { tree: 1, url: APP_ADDRESS }))).toBeUndefined();
  });

  it('sends only to a live registered window whose page is at the app’s address', () => {
    const { registry, add } = createAppWindowRegistry<WindowStandIn>();
    const showing = windowStandIn(1, 10);
    const elsewhere = windowStandIn(2, 20, 'https://example.com/');
    const gone = windowStandIn(3, 30);
    const ids = [add(showing, 'main', null).id, add(elsewhere, 'main', null).id];
    const goneId = add(gone, 'note', null).id;
    gone.destroyed = true;
    const endpoint = { state: 'none-yet' } as const;

    expect(ids.map((id) => registry.send(id, 'ok:shell-window:local-endpoint', endpoint))).toEqual([
      true,
      false,
    ]);
    expect(registry.send(goneId, 'ok:shell-window:local-endpoint', endpoint)).toBe(false);
    expect(showing.sent).toEqual([
      { channel: 'ok:shell-window:local-endpoint', payload: endpoint },
    ]);
    expect(elsewhere.sent).toEqual([]);
    expect(gone.sent).toEqual([]);
  });

  it('hands a window its start target once', () => {
    const { registry, add } = createAppWindowRegistry<WindowStandIn>();
    const withTarget = add(windowStandIn(1, 10), 'main', target).id;
    const without = add(windowStandIn(2, 20), 'main', null).id;

    expect(registry.takeStartTarget(withTarget)).toEqual(target);
    expect(registry.takeStartTarget(withTarget)).toBeNull();
    expect(registry.takeStartTarget(without)).toBeNull();
  });

  it('makes a target handed before the page takes its start the start it takes', () => {
    const { registry, add } = createAppWindowRegistry<WindowStandIn>();
    const loading = windowStandIn(1, 10, '');
    const withTarget = add(loading, 'main', target).id;
    const without = add(windowStandIn(2, 20, ''), 'main', null).id;
    const later: WindowTarget = { kind: 'home', place: { host: 'device' } };

    expect(registry.handTarget(withTarget, later, 1)).toBe('start');
    expect(registry.handTarget(without, later, 2)).toBe('start');

    expect(registry.takeStartTarget(withTarget)).toEqual(later);
    expect(registry.takeStartTarget(without)).toEqual(later);
    expect(loading.sent).toEqual([]);
  });

  it('sends a target as an event once the page has taken its start, and says when it cannot', () => {
    const { registry, add, closed } = createAppWindowRegistry<WindowStandIn>();
    const showing = windowStandIn(1, 10);
    const navigatedAway = windowStandIn(2, 20);
    const showingId = add(showing, 'main', null).id;
    const awayId = add(navigatedAway, 'main', null).id;
    const closedId = add(windowStandIn(3, 30), 'main', null).id;
    registry.takeStartTarget(showingId);
    registry.takeStartTarget(awayId);
    navigatedAway.url = 'https://example.com/';
    closed(closedId);

    expect(registry.handTarget(showingId, target, 1)).toBe('event');
    expect(registry.handTarget(awayId, target, 2)).toBe('gone');
    expect(registry.handTarget(closedId, target, 3)).toBe('gone');
    expect(showing.sent).toEqual([
      { channel: 'ok:landing:target', payload: { target, delivery: 1 } },
    ]);
    expect(registry.takeStartTarget(showingId)).toBeNull();
  });

  it('tells closed listeners after the window has left the registry, start target included', () => {
    const { registry, add, closed } = createAppWindowRegistry<WindowStandIn>();
    const appWindow = add(windowStandIn(4, 40), 'terminal', target);
    const seen: Array<{ kind: string; stillRegistered: boolean }> = [];
    registry.onClosed((left) => {
      seen.push({ kind: left.kind, stillRegistered: registry.window(left.id) !== undefined });
    });
    const unsubscribed: unknown[] = [];
    registry.onClosed((left) => unsubscribed.push(left))();

    closed(appWindow.id);

    expect(seen).toEqual([{ kind: 'terminal', stillRegistered: false }]);
    expect(unsubscribed).toEqual([]);
    expect(registry.byWebContents(40)).toBeUndefined();
    expect(registry.takeStartTarget(appWindow.id)).toBeNull();
    expect(registry.windows()).toEqual([]);
  });
});

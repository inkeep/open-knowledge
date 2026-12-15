import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { CLOUD_DESKTOP } from '@inkeep/openknowledge-core';
import { FOLDER_SYNC_STATUS_LINK } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { describe, expect, test, vi } from 'vitest';
import { cloudBrain } from './landing/references.test-helper.ts';
import {
  type AppLink,
  NEW_WINDOW_ARGUMENT,
  parseAppLink,
  registerProtocolHandler,
} from './url-scheme.ts';

const CLOUD_URL = 'https://app.example/brains/3f2504e0-4f89-41d3-9a0c-000000000001';
const folder = resolve(tmpdir(), 'notes');

describe('an app link names what it opens', () => {
  test.each<[string, string, AppLink | null]>([
    [
      'a document in a brain by its folder',
      `openknowledge://open?brain=${encodeURIComponent(folder)}&path=plans/q3.md`,
      {
        kind: 'folder',
        folder,
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ],
    [
      'a folder in a brain by its folder',
      `openknowledge://open?brain=${encodeURIComponent(folder)}&folder=plans`,
      { kind: 'folder', folder, destination: { kind: 'folder', folder: 'plans' } },
    ],
    [
      'a lone file',
      `openknowledge://open?file=${encodeURIComponent(resolve(tmpdir(), 'todo.md'))}`,
      { kind: 'file', path: resolve(tmpdir(), 'todo.md') },
    ],
    ["this computer's settings", 'openknowledge://screen?name=settings', { kind: 'settings' }],
    [
      "the background process's settings",
      'openknowledge://screen?name=settings&section=background-process',
      { kind: 'settings', section: 'background-process' },
    ],
    [
      'the agent connections settings',
      'openknowledge://screen?name=settings&section=agent-connections',
      { kind: 'settings', section: 'agent-connections' },
    ],
    ['the bug report', 'openknowledge://screen?name=report-bug', { kind: 'report-bug' }],
    ['a malformed link', 'openknowledge://open?path=plans.md', null],
    [
      'a page named under doc',
      `openknowledge://open?brain=${encodeURIComponent(folder)}&doc=plans/q3.md`,
      null,
    ],
    ['a link of another scheme', 'https://app.example/brains/x', null],
  ])('%s', (_name, url, link) => {
    expect(parseAppLink(url)).toEqual(link);
  });

  test("the Cloud build's links name a Cloud brain by its identity, with a document, an agent session or the folder-sync status", () => {
    const scheme = CLOUD_DESKTOP.protocolScheme;
    const thread = parseAppLink(
      `${scheme}://open?brain=${encodeURIComponent(CLOUD_URL)}&thread=session-1`,
      scheme,
      { cloudProjects: true },
    );
    expect(thread).toEqual({
      kind: 'cloud-brain',
      brain: cloudBrain(1),
      destination: { kind: 'agent-session', agentSession: 'session-1' },
    });
    const folderSync = parseAppLink(
      `${scheme}://open?brain=${encodeURIComponent(CLOUD_URL)}&${FOLDER_SYNC_STATUS_LINK.param}=${FOLDER_SYNC_STATUS_LINK.value}`,
      scheme,
      { cloudProjects: true },
    );
    expect(folderSync?.kind === 'cloud-brain' ? folderSync.destination : null).toEqual({
      kind: 'folder-sync',
    });
    const local = parseAppLink(
      `${scheme}://open?brain=${encodeURIComponent(folder)}&thread=session-1`,
      scheme,
      { cloudProjects: true },
    );
    expect(local).toEqual({
      kind: 'folder',
      folder,
      destination: { kind: 'agent-session', agentSession: 'session-1' },
    });
  });

  test("the Cloud build's Home chat links name the Home's place and the chat, as the menu writes them", () => {
    const scheme = CLOUD_DESKTOP.protocolScheme;
    const options = { cloudProjects: true };
    expect(
      parseAppLink(`${scheme}://open?home=this-computer&thread=t-mac`, scheme, options),
    ).toEqual({
      kind: 'home',
      place: { host: 'device' },
      destination: { kind: 'agent-session', agentSession: 't-mac' },
    });
    expect(
      parseAppLink(
        `${scheme}://open?home=https%253A%252F%252Fapp.example%2Fa%2Facct-1%2Fw%2Fws-1&thread=t-ws`,
        scheme,
        options,
      ),
    ).toEqual({
      kind: 'home',
      place: {
        host: 'cloud',
        account: { server: 'https://app.example', accountId: 'acct-1' },
        workspaceId: 'ws-1',
      },
      destination: { kind: 'agent-session', agentSession: 't-ws' },
    });
    expect(parseAppLink(`${scheme}://open?home=elsewhere&thread=t-1`, scheme, options)).toBeNull();
    expect(
      parseAppLink(`${scheme}://open?home=this-computer&thread=..%2Fx`, scheme, options),
    ).toBeNull();
  });

  test('a Cloud permalink names the Cloud brain and the document, with its anchor', () => {
    const scheme = CLOUD_DESKTOP.protocolScheme;
    const link = parseAppLink(
      `${scheme}://brain?brain=${encodeURIComponent(CLOUD_URL)}&path=plans%2Fq3.md&anchor=goals`,
      scheme,
    );
    expect(link).toEqual({
      kind: 'cloud-brain',
      brain: cloudBrain(1),
      destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md'), anchor: 'goals' },
    });
  });
});

test("a brain page's web address names that page only in a build with Cloud brains", () => {
  const address = 'https://app.example/acme/team-wiki/~/plans/q3.md?thread=thread_1#goals';
  expect(parseAppLink(address, CLOUD_DESKTOP.protocolScheme, { cloudProjects: true })).toEqual({
    kind: 'cloud-page',
    server: 'https://app.example',
    path: '/acme/team-wiki/~/plans/q3.md?thread=thread_1#goals',
  });
  expect(parseAppLink(address)).toBeNull();
});

function linkHandler(
  argv: readonly string[] = ['/Applications/OpenKnowledge'],
  platform: NodeJS.Platform = 'win32',
) {
  const events = new EventEmitter();
  const ready = Promise.withResolvers<void>();
  const routed: AppLink[] = [];
  const timers: (() => void)[] = [];
  const onRelaunchWithoutTarget = vi.fn();
  const control = registerProtocolHandler({
    app: {
      on: events.on.bind(events),
      whenReady: () => ready.promise,
      isPackaged: true,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    routeLink: (link) => {
      routed.push(link);
    },
    cloudProjects: true,
    cloudServer: () => 'https://app.example' as CloudServer,
    getInitialArgv: () => argv,
    onRelaunchWithoutTarget,
    platform,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    setTimeout: (cb) => {
      timers.push(cb);
    },
  });
  let launchSettled = false;
  void control.waitForUrlLaunchSettled().then(() => {
    launchSettled = true;
  });
  return {
    control,
    routed,
    onRelaunchWithoutTarget,
    launchSettled: async () => {
      await Promise.resolve();
      return launchSettled;
    },
    runTimers: () => {
      for (const timer of timers.splice(0)) timer();
    },
    ready: async () => {
      ready.resolve();
      await ready.promise;
    },
    emit: (event: string, ...args: unknown[]) => {
      let taken = false;
      const preventDefault = () => {
        taken = true;
      };
      events.emit(event, { preventDefault }, ...args);
      return taken;
    },
  };
}

describe('links that arrive before the windows are restored', () => {
  test('wait until the landing drains them, even after the app is ready, and then route in order', async () => {
    const file = resolve(tmpdir(), 'todo.md');
    const h = linkHandler([
      'OpenKnowledge.exe',
      `openknowledge://open?file=${encodeURIComponent(file)}`,
    ]);
    h.emit('open-url', 'openknowledge://screen?name=settings');
    await h.ready();
    expect(h.routed).toEqual([]);
    h.control.drainQueuedUrls();
    expect(h.routed).toEqual([{ kind: 'file', path: file }, { kind: 'settings' }]);
    h.emit('open-file', file);
    expect(h.routed.at(-1)).toEqual({ kind: 'file', path: file });
  });

  test("the taskbar's New Window argument opens a window, and a launch with no target reveals one", () => {
    const h = linkHandler();
    h.control.drainQueuedUrls();
    h.emit('second-instance', ['OpenKnowledge.exe', NEW_WINDOW_ARGUMENT]);
    expect(h.routed).toEqual([{ kind: 'new-window' }]);
    expect(h.onRelaunchWithoutTarget).not.toHaveBeenCalled();
    h.emit('second-instance', ['OpenKnowledge.exe']);
    expect(h.onRelaunchWithoutTarget).toHaveBeenCalledTimes(1);
  });

  test('a launch that starts with the New Window argument queues it like any link', () => {
    const h = linkHandler(['OpenKnowledge.exe', NEW_WINDOW_ARGUMENT]);
    expect(h.routed).toEqual([]);
    h.control.drainQueuedUrls();
    expect(h.routed).toEqual([{ kind: 'new-window' }]);
  });
});

describe('a launch on macOS waits briefly for a link the system hands over after the app is ready', () => {
  test('a link that arrives in that time ends the wait at once and waits for the landing to drain it', async () => {
    const h = linkHandler(['/Applications/OpenKnowledge'], 'darwin');
    await h.ready();
    expect(await h.launchSettled()).toBe(false);
    h.emit('open-url', 'openknowledge://screen?name=settings');
    expect(await h.launchSettled()).toBe(true);
    expect(h.routed).toEqual([]);
    h.control.drainQueuedUrls();
    expect(h.routed).toEqual([{ kind: 'settings' }]);
  });

  test('with no link, the wait ends when the grace that starts at ready runs out', async () => {
    const h = linkHandler(['/Applications/OpenKnowledge'], 'darwin');
    h.runTimers();
    expect(await h.launchSettled()).toBe(false);
    await h.ready();
    expect(await h.launchSettled()).toBe(false);
    h.runTimers();
    expect(await h.launchSettled()).toBe(true);
  });

  test('off macOS there is nothing to wait for', async () => {
    const h = linkHandler();
    expect(await h.launchSettled()).toBe(true);
  });
});

describe('a web address macOS hands to the app because the app is associated with its site', () => {
  const WEB_PAGE = 'NSUserActivityTypeBrowsingWeb';
  const page = 'https://app.example/acme/team-wiki/~/plans/q3.md';
  const cloudPage: AppLink = {
    kind: 'cloud-page',
    server: 'https://app.example' as CloudServer,
    path: '/acme/team-wiki/~/plans/q3.md',
  };

  test('that starts the app ends the launch wait and routes once the landing drains it', async () => {
    const h = linkHandler(['/Applications/OpenKnowledge'], 'darwin');
    await h.ready();
    expect(await h.launchSettled()).toBe(false);
    h.emit('continue-activity', WEB_PAGE, {}, { webpageURL: page });
    expect(await h.launchSettled()).toBe(true);
    expect(h.routed).toEqual([]);
    h.control.drainQueuedUrls();
    expect(h.routed).toEqual([cloudPage]);
  });

  test('that reaches a running app routes at once, and the app tells macOS that it took the address', () => {
    const h = linkHandler(['/Applications/OpenKnowledge'], 'darwin');
    h.control.drainQueuedUrls();
    expect(h.emit('continue-activity', WEB_PAGE, {}, { webpageURL: page })).toBe(true);
    expect(h.routed).toEqual([cloudPage]);
  });

  test.each([
    ['names no page of a brain', WEB_PAGE, { webpageURL: 'https://app.example/auth/authorize' }],
    ['has no address', WEB_PAGE, {}],
    [
      'names a page of a brain on another Cloud',
      WEB_PAGE,
      { webpageURL: 'https://other.example/acme/team-wiki/~/plans/q3.md' },
    ],
    ['belongs to another kind of activity', 'com.example.reading', { webpageURL: page }],
  ])('that %s routes nowhere, and the app leaves it to macOS', (_name, type, details) => {
    const h = linkHandler(['/Applications/OpenKnowledge'], 'darwin');
    h.control.drainQueuedUrls();
    expect(h.emit('continue-activity', type, {}, details)).toBe(false);
    expect(h.routed).toEqual([]);
  });
});

import { brainKey } from '@inkeep/openknowledge-core/names';
import { describe, expect, test, vi } from 'vitest';
import { MENU_CATALOG_DIR, recordingNotificationApi } from './desktop-notifications.test-helper.ts';
import {
  createDesktopNotifications,
  type DesktopNotificationContent,
  type DesktopNotificationSpec,
  type DesktopNotificationTarget,
  desktopNotificationKey,
  desktopNotificationText,
  dispatchShellWindowNotification,
  landingTargetOf,
  MAX_LIVE_DESKTOP_NOTIFICATIONS,
  windowNotificationSubject,
} from './desktop-notifications.ts';
import { brainId, CLOUD_SERVER, cloudBrain, localBrain } from './landing/references.test-helper.ts';
import { createMenuTranslator } from './main-i18n.ts';

const english = createMenuTranslator(MENU_CATALOG_DIR, 'en');

function rig(platform: NodeJS.Platform, options: { supported?: boolean; locale?: string } = {}) {
  const recorder = recordingNotificationApi(options);
  const opened: DesktopNotificationTarget[] = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const translate = createMenuTranslator(MENU_CATALOG_DIR, options.locale ?? 'en');
  const notifications = createDesktopNotifications({
    platform,
    api: recorder.api,
    translate: () => translate,
    open: (target) => opened.push(target),
    log,
  });
  return { ...recorder, notifications, opened, log };
}

const ROADMAP_KEY = 'https://ok.example.com/projects/11111111-2222-3333-4444-555555555555';

function agentSpec(
  state: 'needs-input' | 'finished' | 'stopped-waiting',
  subject = 'session-1',
): DesktopNotificationSpec {
  return {
    subject,
    content: { kind: 'agent-session', state, project: 'Roadmap' },
    target: { kind: 'project', projectKey: ROADMAP_KEY, open: null },
  };
}

describe('showing a desktop notification', () => {
  test('macOS shows the banner under an id and group derived from its subject', () => {
    const { notifications, calls } = rig('darwin');
    notifications.show(agentSpec('finished'));
    const key = desktopNotificationKey('session-1');
    expect(calls).toEqual([
      {
        op: 'create',
        index: 0,
        options: {
          title: 'Agent finished in Roadmap',
          body: '',
          silent: false,
          id: key,
          groupId: key,
        },
      },
      { op: 'show', index: 0 },
    ]);
  });

  test('Windows identifies the banner the same way, Linux has no identifiers to give', () => {
    const windows = rig('win32');
    windows.notifications.show(agentSpec('finished'));
    const key = desktopNotificationKey('session-1');
    expect(windows.calls[0]).toMatchObject({ op: 'create', options: { id: key, groupId: key } });

    const linux = rig('linux');
    linux.notifications.show(agentSpec('finished'));
    expect(linux.calls).toEqual([
      {
        op: 'create',
        index: 0,
        options: { title: 'Agent finished in Roadmap', body: '', silent: false },
      },
      { op: 'show', index: 0 },
    ]);
  });

  test('the banner text comes from the catalog of the language main runs in', () => {
    const { notifications, calls } = rig('linux', { locale: 'es' });
    notifications.show(agentSpec('finished'));
    expect(calls[0]).toMatchObject({ options: { title: 'El agente terminó en Roadmap' } });
  });

  test('the quiet replacement for an expired request plays no sound', () => {
    const { notifications, calls } = rig('darwin');
    notifications.show(agentSpec('stopped-waiting'));
    expect(calls[0]).toMatchObject({
      options: { title: 'Agent stopped waiting in Roadmap', silent: true },
    });
  });

  test('nothing is created where the system has no notification support', () => {
    const { notifications, calls, log } = rig('linux', { supported: false });
    notifications.show(agentSpec('finished'));
    notifications.show(agentSpec('needs-input', 'session-2'));
    expect(calls).toEqual([]);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  test('distinguishes subjects and limits long notification IDs to 32 characters', () => {
    expect(desktopNotificationKey('session-1')).not.toBe(desktopNotificationKey('session-2'));
    expect(desktopNotificationKey('x'.repeat(5000))).toHaveLength(32);
  });
});

describe('replacing and withdrawing', () => {
  test('macOS replaces a banner in place under the same identifier and withdraws its group', () => {
    const { notifications, calls } = rig('darwin');
    notifications.show(agentSpec('needs-input'));
    notifications.show(agentSpec('stopped-waiting'));
    notifications.withdraw('session-1');
    const key = desktopNotificationKey('session-1');
    expect(calls).toEqual([
      { op: 'create', index: 0, options: expect.objectContaining({ id: key, groupId: key }) },
      { op: 'show', index: 0 },
      {
        op: 'create',
        index: 1,
        options: expect.objectContaining({
          id: key,
          groupId: key,
          title: 'Agent stopped waiting in Roadmap',
        }),
      },
      { op: 'show', index: 1 },
      { op: 'removeGroup', groupId: key },
    ]);
  });

  test('macOS withdraws a banner shown before a restart, with no live object to close', () => {
    const before = rig('darwin');
    before.notifications.show(agentSpec('needs-input'));
    const after = rig('darwin');
    after.notifications.withdraw('session-1');
    expect(after.calls).toEqual([
      { op: 'removeGroup', groupId: desktopNotificationKey('session-1') },
    ]);
  });

  for (const platform of ['win32', 'linux'] as const) {
    test(`${platform} replaces by closing the live banner and withdraws by closing it, never by group removal`, () => {
      const { notifications, calls } = rig(platform);
      notifications.show(agentSpec('needs-input'));
      notifications.show(agentSpec('stopped-waiting'));
      notifications.withdraw('session-1');
      expect(calls.map((call) => call.op)).toEqual([
        'create',
        'show',
        'close',
        'create',
        'show',
        'close',
      ]);
      expect(calls.filter((call) => call.op === 'close')).toEqual([
        { op: 'close', index: 0 },
        { op: 'close', index: 1 },
      ]);
    });

    test(`${platform} withdraws nothing it no longer holds`, () => {
      const { notifications, calls, dismiss } = rig(platform);
      notifications.show(agentSpec('needs-input'));
      dismiss(0);
      notifications.withdraw('session-1');
      notifications.withdraw('never-shown');
      expect(calls.map((call) => call.op)).toEqual(['create', 'show']);
    });
  }

  test('Windows closes the replacement even when the old banner reports its dismissal late', () => {
    const { notifications, calls, dismiss } = rig('win32');
    notifications.show(agentSpec('needs-input'));
    notifications.show(agentSpec('stopped-waiting'));
    dismiss(0);
    notifications.withdraw('session-1');
    expect(calls.filter((call) => call.op === 'close')).toEqual([
      { op: 'close', index: 0 },
      { op: 'close', index: 1 },
    ]);
  });

  test('withdrawing one subject leaves the others alone', () => {
    const { notifications, calls } = rig('linux');
    notifications.show(agentSpec('needs-input', 'session-1'));
    notifications.show(agentSpec('needs-input', 'session-2'));
    notifications.withdraw('session-2');
    expect(calls.filter((call) => call.op === 'close')).toEqual([{ op: 'close', index: 1 }]);
  });

  test('a banner that failed to show is not closed later', () => {
    const { notifications, calls, fail, log } = rig('win32');
    notifications.show(agentSpec('needs-input'));
    fail(0, 'toast refused');
    notifications.withdraw('session-1');
    expect(calls.map((call) => call.op)).toEqual(['create', 'show']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'desktop-notification.failed', error: 'toast refused' }),
      expect.any(String),
    );
  });

  test('main keeps a bounded number of live banners, dropping the oldest', () => {
    const { notifications, calls } = rig('linux');
    for (let index = 0; index <= MAX_LIVE_DESKTOP_NOTIFICATIONS; index += 1) {
      notifications.show(agentSpec('needs-input', `session-${index}`));
    }
    notifications.withdraw('session-0');
    notifications.withdraw(`session-${MAX_LIVE_DESKTOP_NOTIFICATIONS}`);
    expect(calls.filter((call) => call.op === 'close')).toEqual([
      { op: 'close', index: MAX_LIVE_DESKTOP_NOTIFICATIONS },
    ]);
  });
});

test('a banner shown again counts as the newest, so the bound drops an older one', () => {
  const { notifications, calls } = rig('linux');
  for (let index = 0; index < MAX_LIVE_DESKTOP_NOTIFICATIONS; index += 1) {
    notifications.show(agentSpec('needs-input', `session-${index}`));
  }
  notifications.show(agentSpec('stopped-waiting', 'session-0'));
  notifications.show(agentSpec('needs-input', 'session-new'));
  calls.length = 0;
  notifications.withdraw('session-1');
  notifications.withdraw('session-0');
  expect(calls).toEqual([{ op: 'close', index: MAX_LIVE_DESKTOP_NOTIFICATIONS }]);
});

describe('clicking a banner', () => {
  test('opens the target the banner was shown with', () => {
    const { notifications, opened, click } = rig('darwin');
    const target: DesktopNotificationTarget = {
      kind: 'project',
      projectKey: ROADMAP_KEY,
      open: { thread: 'thread-7' },
    };
    notifications.show({ ...agentSpec('finished'), target });
    click(0);
    expect(opened).toEqual([target]);
  });

  test('a clicked banner is gone, so withdrawing it closes nothing', () => {
    const { notifications, calls, click } = rig('linux');
    notifications.show(agentSpec('needs-input'));
    click(0);
    notifications.withdraw('session-1');
    expect(calls.map((call) => call.op)).toEqual(['create', 'show']);
  });

  test('a replaced banner still opens its own target when clicked', () => {
    const { notifications, opened, click } = rig('darwin');
    notifications.show({
      ...agentSpec('needs-input'),
      target: { kind: 'browser', url: 'https://ok.example.com/?view=inbox' },
    });
    notifications.show(agentSpec('stopped-waiting'));
    click(0);
    expect(opened).toEqual([{ kind: 'browser', url: 'https://ok.example.com/?view=inbox' }]);
  });
});

describe('banner text', () => {
  const cases: ReadonlyArray<readonly [DesktopNotificationContent, string, string]> = [
    [
      { kind: 'agent-session', state: 'needs-input', project: 'Roadmap' },
      'Agent needs input in Roadmap',
      '',
    ],
    [{ kind: 'agent-session', state: 'failed', project: 'Roadmap' }, 'Agent failed in Roadmap', ''],
    [
      { kind: 'agent-session', state: 'stopped-unanswered', project: 'Roadmap' },
      'Agent stopped in Roadmap: a permission request went unanswered',
      '',
    ],
    [
      { kind: 'agent-reply', agentName: 'Claude Code', title: 'Spec', project: 'Roadmap' },
      'Claude Code replied in Spec',
      'Roadmap',
    ],
    [
      { kind: 'agent-reply', agentName: null, title: null, project: 'Roadmap' },
      'An agent replied in a document',
      'Roadmap',
    ],
    [
      {
        kind: 'agent-reply',
        agentName: "Sam Rivera's Evil‮txt",
        title: 'Spec',
        project: 'Roadmap',
      },
      "Sam Rivera's Evil\\u202etxt replied in Spec",
      'Roadmap',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'comment_mention',
        actor: { name: 'Alex', agent: null },
        title: 'Roadmap',
        subjectKind: 'comment_thread',
        place: 'Acme · Wiki',
      },
      'Alex mentioned you in Roadmap',
      'Acme · Wiki',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'comment_reply',
        actor: { name: 'Priya', agent: 'Claude' },
        title: 'Roadmap',
        subjectKind: 'comment_thread',
        place: null,
      },
      "Priya's Claude replied in Roadmap",
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'comment_reply',
        actor: { name: 'Priya', agent: 'Evil\u202Etxt' },
        title: 'Roadmap',
        subjectKind: 'comment_thread',
        place: null,
      },
      "Priya's Evil\\u202etxt replied in Roadmap",
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'comment_reply',
        actor: { name: 'Priya', agent: 'Agent' },
        title: 'Roadmap',
        subjectKind: 'comment_thread',
        place: null,
      },
      "Priya's agent replied in Roadmap",
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'comment_reply',
        actor: { name: null, agent: 'Agent' },
        title: null,
        subjectKind: 'comment_thread',
        place: null,
      },
      'An agent replied in a document',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'membership_added',
        actor: { name: null, agent: null },
        title: null,
        subjectKind: 'project',
        place: null,
      },
      'Someone added you to a brain',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'membership_added',
        actor: { name: 'Alex', agent: null },
        title: null,
        subjectKind: 'workspace',
        place: null,
      },
      'Alex added you to a workspace',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'document_shared',
        actor: { name: 'Priya', agent: null },
        title: 'Q4 roadmap',
        subjectKind: 'document',
        place: null,
      },
      'Priya shared Q4 roadmap with you',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'invitation_sent',
        actor: { name: 'Alex', agent: null },
        title: 'nora@acme.test',
        subjectKind: 'invitation',
        place: null,
      },
      'Alex invited nora@acme.test',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'invitation_sent',
        actor: { name: 'Alex', agent: null },
        title: null,
        subjectKind: 'invitation',
        place: null,
      },
      'Alex sent an invitation',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'invitation_accepted',
        actor: { name: 'Nora', agent: null },
        title: 'nora@acme.test',
        subjectKind: 'invitation',
        place: null,
      },
      'Nora accepted an invitation',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: 'membership_joined',
        actor: { name: 'Nora', agent: null },
        title: null,
        subjectKind: 'member',
        place: null,
      },
      'Nora joined through the company domain',
      '',
    ],
    [
      {
        kind: 'hosted',
        eventName: null,
        actor: { name: 'Alex', agent: null },
        title: 'Roadmap',
        subjectKind: 'comment_thread',
        place: null,
      },
      'New activity in Roadmap',
      '',
    ],
    [{ kind: 'hosted-summary', count: 4 }, '4 new notifications', ''],
    [
      { kind: 'download-failed', fileName: 'plan.zip', project: 'Team Wiki' },
      "Couldn't download plan.zip",
      'Team Wiki',
    ],
  ];

  for (const [content, title, body] of cases) {
    test(`${content.kind} reads "${title}"`, () => {
      expect(desktopNotificationText(content, english)).toEqual({ title, body });
    });
  }

  test('a failed download names a file with a bidi override escaped', () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const { title } = desktopNotificationText(
      { kind: 'download-failed', fileName: `invoice${rlo}fdp.zip`, project: 'Team Wiki' },
      english,
    );
    expect(title).toBe(`Couldn't download invoice${shown}fdp.zip`);
  });

  test('a failed download is reported in the language it is shown in', () => {
    const polish = createMenuTranslator(MENU_CATALOG_DIR, 'pl');
    expect(
      desktopNotificationText(
        { kind: 'download-failed', fileName: 'plan.zip', project: 'Team Wiki' },
        polish,
      ),
    ).toEqual({ title: 'Nie udało się pobrać plan.zip', body: 'Team Wiki' });
  });

  test('a translated summary agrees with the count in the language it is shown in', () => {
    const polish = createMenuTranslator(MENU_CATALOG_DIR, 'pl');
    expect(desktopNotificationText({ kind: 'hosted-summary', count: 5 }, polish).title).toBe(
      '5 nowych powiadomień',
    );
  });
});

describe('banners a window asks for that are not shown', () => {
  const roadmap = { kind: 'brain' as const, brain: localBrain(1), brainName: 'Roadmap' };

  test('a window showing no brain, or a malformed request, shows nothing', () => {
    const { notifications, calls } = rig('linux');
    const valid = {
      kind: 'notification-show',
      request: {
        subject: 'session-1',
        content: { kind: 'agent-session', state: 'finished', session: 'thread-a' },
      },
    };
    dispatchShellWindowNotification(notifications, null, valid);
    for (const malformed of [
      null,
      'notification-show',
      { kind: 'notification-show' },
      { kind: 'notification-show', request: { subject: '', content: valid.request.content } },
      {
        kind: 'notification-show',
        request: {
          subject: 's',
          content: { kind: 'agent-session', state: 'asleep', session: 'thread-a' },
        },
      },
      {
        kind: 'notification-show',
        request: { subject: 's', content: { kind: 'agent-session', state: 'finished' } },
      },
      {
        kind: 'notification-show',
        request: {
          subject: 's',
          content: { kind: 'agent-session', state: 'finished', session: '' },
        },
      },
      { kind: 'notification-show', request: { subject: 's', content: { kind: 'mention' } } },
      {
        kind: 'notification-show',
        request: {
          subject: 's',
          content: {
            kind: 'agent-reply',
            agentName: 'Codex',
            title: 'x'.repeat(1001),
            thread: 't',
          },
        },
      },
      {
        kind: 'notification-show',
        request: {
          subject: 's',
          content: { kind: 'agent-reply', agentName: 1, title: null, thread: 't' },
        },
      },
      {
        kind: 'notification-show',
        request: { subject: 's', content: { kind: 'agent-reply', agentName: null, title: null } },
      },
      { kind: 'notification-withdraw' },
      { kind: 'notification-hide', subject: 's' },
    ]) {
      dispatchShellWindowNotification(notifications, roadmap, malformed);
    }
    expect(calls).toEqual([]);
  });
});

describe('banners a window asks for, under the brain it shows', () => {
  const finished = {
    kind: 'notification-show',
    request: {
      subject: 'session-1',
      content: { kind: 'agent-session', state: 'finished', session: 'thread-a' },
    },
  };

  test('an agent-session banner is named for the brain and lands at that session in the brain', () => {
    const { notifications, calls, opened, click } = rig('darwin');
    dispatchShellWindowNotification(
      notifications,
      { kind: 'brain', brain: localBrain(1), brainName: 'Roadmap' },
      finished,
    );
    const key = desktopNotificationKey(
      windowNotificationSubject(brainKey(localBrain(1)), 'session-1'),
    );
    expect(calls[0]).toMatchObject({
      op: 'create',
      options: { title: 'Agent finished in Roadmap', id: key, groupId: key },
    });
    click(0);
    expect(opened).toEqual([
      {
        kind: 'landing',
        target: {
          kind: 'brain',
          brain: localBrain(1),
          destination: { kind: 'agent-session', agentSession: 'thread-a' },
        },
      },
    ]);
  });

  test('an agent reply lands at its thread in the brain', () => {
    const { notifications, opened, click } = rig('linux');
    dispatchShellWindowNotification(
      notifications,
      { kind: 'brain', brain: cloudBrain(1), brainName: 'Wiki' },
      {
        kind: 'notification-show',
        request: {
          subject: 'thread-7',
          content: { kind: 'agent-reply', agentName: 'Codex', title: 'Spec', thread: 'thread-7' },
        },
      },
    );
    click(0);
    expect(opened).toEqual([
      {
        kind: 'landing',
        target: {
          kind: 'brain',
          brain: cloudBrain(1),
          destination: { kind: 'thread', thread: 'thread-7' },
        },
      },
    ]);
  });

  test('two brains asking with one subject keep separate banners, and a window showing no brain shows none', () => {
    const { notifications, calls } = rig('linux');
    dispatchShellWindowNotification(notifications, null, finished);
    expect(calls).toEqual([]);
    dispatchShellWindowNotification(
      notifications,
      { kind: 'brain', brain: localBrain(1), brainName: 'Roadmap' },
      finished,
    );
    dispatchShellWindowNotification(
      notifications,
      { kind: 'brain', brain: cloudBrain(1), brainName: 'Wiki' },
      finished,
    );
    dispatchShellWindowNotification(
      notifications,
      { kind: 'brain', brain: localBrain(1), brainName: 'Roadmap' },
      { kind: 'notification-withdraw', subject: 'session-1' },
    );
    expect(calls.map((call) => call.op)).toEqual(['create', 'show', 'create', 'show', 'close']);
    expect(calls.at(-1)).toEqual({ op: 'close', index: 0 });
  });
});

describe('banners a Home window asks for', () => {
  const needsInput = {
    kind: 'notification-show',
    request: {
      subject: 'session-1',
      content: { kind: 'agent-session', state: 'needs-input', session: 'thread-a' },
    },
  };

  test('a Home agent waiting for input shows a banner named for Home that opens that session on that Home', () => {
    const { notifications, calls, opened, click } = rig('darwin');
    const place = { host: 'device' } as const;
    dispatchShellWindowNotification(
      notifications,
      { kind: 'home', place, homeName: 'Home' },
      needsInput,
    );
    expect(calls[0]).toMatchObject({
      op: 'create',
      options: { title: 'Agent needs input in Home' },
    });
    click(0);
    expect(opened).toEqual([
      {
        kind: 'landing',
        target: {
          kind: 'home',
          place,
          destination: { kind: 'agent-session', agentSession: 'thread-a' },
        },
      },
    ]);
  });

  test("a workspace Home's banner names the workspace beside Home", () => {
    const { notifications, calls } = rig('darwin');
    const workspace = {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'acct-1' },
      workspaceId: 'ws-1',
    } as const;
    dispatchShellWindowNotification(
      notifications,
      { kind: 'home', place: workspace, homeName: 'Home', placeName: 'Acme' },
      needsInput,
    );
    expect(calls[0]).toMatchObject({
      op: 'create',
      options: { title: 'Agent needs input in Home · Acme' },
    });
  });

  test('two Homes asking with one subject keep separate banners, apart from a brain', () => {
    const { notifications, calls } = rig('linux');
    const workspace = {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'acct-1' },
      workspaceId: 'ws-1',
    } as const;
    dispatchShellWindowNotification(
      notifications,
      { kind: 'home', place: { host: 'device' }, homeName: 'Home' },
      needsInput,
    );
    dispatchShellWindowNotification(
      notifications,
      { kind: 'home', place: workspace, homeName: 'Home' },
      needsInput,
    );
    dispatchShellWindowNotification(
      notifications,
      { kind: 'brain', brain: localBrain(1), brainName: 'Roadmap' },
      needsInput,
    );
    dispatchShellWindowNotification(
      notifications,
      { kind: 'home', place: { host: 'device' }, homeName: 'Home' },
      { kind: 'notification-withdraw', subject: 'session-1' },
    );
    expect(calls.map((call) => call.op)).toEqual([
      'create',
      'show',
      'create',
      'show',
      'create',
      'show',
      'close',
    ]);
    expect(calls.at(-1)).toEqual({ op: 'close', index: 0 });
  });
});

describe('where a clicked banner lands', () => {
  const brainUrl = `${CLOUD_SERVER}/brains/${brainId(1)}`;

  test.each<[string, DesktopNotificationTarget, unknown]>([
    [
      'its thread',
      { kind: 'project', projectKey: brainUrl, open: { thread: 'thread-7' } },
      { kind: 'thread', thread: 'thread-7' },
    ],
    [
      'its agent session',
      { kind: 'project', projectKey: brainUrl, open: { agentSession: 'session-2' } },
      { kind: 'agent-session', agentSession: 'session-2' },
    ],
  ])('a banner for a Cloud brain lands at that brain, at %s', (_name, target, destination) => {
    expect(landingTargetOf(target)).toEqual({ kind: 'brain', brain: cloudBrain(1), destination });
  });

  test('a banner for a Cloud brain that names no place in it lands at the brain', () => {
    expect(landingTargetOf({ kind: 'project', projectKey: brainUrl, open: null })).toEqual({
      kind: 'brain',
      brain: cloudBrain(1),
    });
  });

  test('a banner that opens a page in the browser lands in no window', () => {
    expect(landingTargetOf({ kind: 'browser', url: `${CLOUD_SERVER}/inbox` })).toBeNull();
  });
});

import { QueryClientProvider, QueryObserver, useQuery } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { notificationSummary } from '@/notifications/notification-copy';
import {
  agentCredit,
  installNotificationsApi,
  type NotificationSpec,
  notification,
  personCredit,
  threadIdFor,
} from '@/notifications/notifications-api.test-helper';
import type { NotificationItem } from '@/notifications/notifications-client';
import { readShellQuery, readSignedInAccount, shellQueries } from './shell-data';
import type { ShellBrainIdentity } from './shell-lists';
import { type NotificationArrival, useNotificationArrivals } from './use-notification-arrivals';

const ACME = { workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const ROADMAP = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const LAUNCH = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c62',
  workspaceId: ACME.workspaceId,
  name: 'Launch',
  alias: 'launch',
};
const HANDBOOK = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c63',
  workspaceId: DOCS.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const KIM_ID = 'user_kim_00000000000000000000000';
const KIM = personCredit({ userId: KIM_ID, name: 'Kim' });
const MINUTE = 60_000;
const IN_ROADMAP = { workspaceId: ACME.workspaceId, brainId: ROADMAP.brainId };

let installed: SettingsApiFake | undefined;

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
  vi.unstubAllGlobals();
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

async function watchWorkspace({
  workspaceId = ACME.workspaceId,
  openBrain = null,
  beforeLoad = [],
}: {
  readonly workspaceId?: string;
  readonly openBrain?: ShellBrainIdentity | null;
  readonly beforeLoad?: readonly NotificationItem[];
} = {}) {
  const notifications = installNotificationsApi();
  notifications.items.push(...beforeLoad);
  const settings = installSettingsApi({
    workspaces: [ACME, DOCS],
    brains: [ROADMAP, LAUNCH, HANDBOOK],
  });
  installed = settings;
  const { userId: accountId } = await readSignedInAccount();
  const queries = shellQueries(accountId);
  const arrivals: NotificationArrival[] = [];
  const { result, unmount } = renderHook(
    () => {
      useNotificationArrivals({
        accountId,
        workspaceId,
        openBrain,
        onArrival: (arrived) => arrivals.push(arrived),
      });
      return useQuery(queries.newNotifications()).dataUpdatedAt;
    },
    { wrapper },
  );
  await waitFor(() => expect(notifications.listRequests).toHaveLength(1));
  await waitFor(() =>
    expect(queryClient.getQueryState(queries.newNotifications().queryKey)?.status).toBe('success'),
  );
  const poll = async (...items: readonly NotificationItem[]) => {
    notifications.items.push(...items);
    const before = queryClient.getQueryState(queries.newNotifications().queryKey)?.dataUpdatedAt;
    await vi.waitUntil(() => Date.now() > (before ?? 0));
    await queryClient.refetchQueries({ queryKey: queries.newNotifications().queryKey });
    const after = queryClient.getQueryState(queries.newNotifications().queryKey)?.dataUpdatedAt;
    expect(after).not.toBe(before);
  };
  const rendered = () =>
    waitFor(() =>
      expect(result.current).toBe(
        queryClient.getQueryState(queries.newNotifications().queryKey)?.dataUpdatedAt,
      ),
    );
  return { accountId, notifications, settings, queries, arrivals, poll, unmount, rendered };
}

type Overrides = Partial<Omit<NotificationSpec, 'id'>>;

function mention(id: string, overrides: Overrides = {}) {
  return notification({
    id,
    workspaceId: ACME.workspaceId,
    brainId: ROADMAP.brainId,
    eventName: 'comment_mention',
    subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
    title: 'Q3 plan',
    ...overrides,
  });
}

test('a mention in the open workspace arrives as the bell would word it, and a page load replays nothing', async () => {
  const watched = await watchWorkspace({ beforeLoad: [mention('before-load')] });
  expect(watched.notifications.listRequests[0]).toEqual({
    workspaceId: null,
    unread: true,
    cursor: null,
    limit: 100,
    includeTotalCount: false,
  });

  await watched.poll(mention('after-load'));

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  const [arrived] = watched.arrivals;
  expect({
    workspaceId: arrived?.workspaceId,
    threads: arrived?.entries.map((entry) => entry.subject.id),
    sentences: arrived?.entries.map(notificationSummary),
    projectListed: arrived?.brains?.some((brain) => brain.brainId === ROADMAP.brainId),
  }).toEqual({
    workspaceId: ACME.workspaceId,
    threads: [threadIdFor('thread-after-load')],
    sentences: ['Alex mentioned you in Q3 plan'],
    projectListed: true,
  });
  expect(watched.notifications.listRequests.every((request) => request.unread)).toBe(true);
});

test('a poll with nothing new hands on nothing, and nothing arrives twice', async () => {
  const watched = await watchWorkspace();
  await watched.poll(mention('first'));
  await waitFor(() => expect(watched.arrivals).toHaveLength(1));

  await watched.poll();
  await watched.rendered();
  await watched.poll(mention('second'));

  await waitFor(() => expect(watched.arrivals).toHaveLength(2));
  await brainReadsSettle();
  expect(
    watched.arrivals.map((arrived) => arrived.entries.map((entry) => entry.subject.id)),
  ).toEqual([[threadIdFor('thread-first')], [threadIdFor('thread-second')]]);
});

test('a reply that is edited into a mention arrives once more, as a mention', async () => {
  const watched = await watchWorkspace();
  const edited = {
    id: 'edited',
    ...IN_ROADMAP,
    subject: { kind: 'comment_thread', id: threadIdFor('thread-edited') },
    title: 'Q3 plan',
  } as const;
  const replied = notification(edited);
  await watched.poll(replied);
  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  const mentioned = notification({
    ...edited,
    eventName: 'comment_mention',
    at: Date.parse(replied.updatedAt) + MINUTE,
  });
  watched.notifications.items = [{ ...mentioned, createdAt: replied.createdAt }];

  await watched.poll();

  await waitFor(() => expect(watched.arrivals).toHaveLength(2));
  expect(watched.arrivals.map((arrived) => arrived.entries.map(notificationSummary))).toEqual([
    ['Alex replied in Q3 plan'],
    ['Alex mentioned you in Q3 plan'],
  ]);
});

test('only what is addressed to the person, in the open workspace, arrives', async () => {
  const watched = await watchWorkspace();

  await watched.poll(
    mention('other-workspace', { workspaceId: DOCS.workspaceId, brainId: HANDBOOK.brainId }),
    notification({
      id: 'invited',
      workspaceId: ACME.workspaceId,
      brainId: null,
      eventName: 'invitation_sent',
      subject: { kind: 'invitation', id: 'invitation-1' },
      title: 'kim@example.com',
    }),
    notification({
      id: 'joined',
      workspaceId: ACME.workspaceId,
      brainId: null,
      subject: { kind: 'member', id: 'usr_member000001' },
      title: 'kim@example.com',
    }),
    notification({
      id: 'added-to-workspace',
      workspaceId: ACME.workspaceId,
      brainId: null,
      subject: { kind: 'workspace', id: ACME.workspaceId },
      title: 'Acme',
    }),
    notification({
      id: 'added-to-project',
      workspaceId: ACME.workspaceId,
      subject: { kind: 'brain', id: LAUNCH.brainId },
      title: 'Launch',
    }),
    notification({
      id: 'replied',
      workspaceId: ACME.workspaceId,
      brainId: ROADMAP.brainId,
      eventName: 'comment_reply',
      subject: { kind: 'comment_thread', id: threadIdFor('thread-replied') },
      title: 'Q3 plan',
    }),
  );

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  expect(watched.arrivals[0]?.entries.map(notificationSummary)).toEqual([
    'Alex added you to Launch',
    'Alex replied in Q3 plan',
  ]);
});

test("the ten-minute window is measured on the server's clock, not this browser's", async () => {
  const watched = await watchWorkspace();
  const serverNow = Math.floor((Date.now() + 60 * MINUTE) / 1000) * 1000;
  watched.notifications.serverNow = () => serverNow;

  await watched.poll(
    mention('fresh-here-old-there', { at: Date.now(), title: 'Stale by the server' }),
    mention('just-in-window', { at: serverNow - 9 * MINUTE, title: 'Fresh by the server' }),
    mention('just-out-of-window', { at: serverNow - 11 * MINUTE, title: 'Too old' }),
  );

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  expect(watched.arrivals[0]?.entries.map(notificationSummary)).toEqual([
    'Alex mentioned you in Fresh by the server',
  ]);
});

test('items fold by subject with a mention winning, and replies from several people share one entry', async () => {
  const watched = await watchWorkspace();
  const sharedThread = { kind: 'comment_thread', id: threadIdFor('thread-shared') } as const;
  const busyThread = { kind: 'comment_thread', id: threadIdFor('thread-busy') } as const;

  await watched.poll(
    notification({ id: 'r1', ...IN_ROADMAP, subject: sharedThread }),
    mention('m1', { subject: sharedThread, title: 'Roadmap' }),
    notification({ id: 'r2', ...IN_ROADMAP, subject: sharedThread }),
    notification({ id: 'b1', ...IN_ROADMAP, subject: busyThread }),
    notification({ id: 'b2', ...IN_ROADMAP, subject: busyThread, actor: KIM }),
  );

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  expect(
    watched.arrivals[0]?.entries.map((entry) => ({
      sentence: notificationSummary(entry),
      count: entry.count,
    })),
  ).toEqual([
    { sentence: 'Alex mentioned you in Roadmap', count: 1 },
    { sentence: 'Kim and Alex replied in Roadmap', count: 2 },
  ]);
});

test("the person's own agent replying in the brain they have open does not arrive", async () => {
  const watched = await watchWorkspace({ openBrain: { alias: ROADMAP.alias } });
  const ownAgent = agentCredit({ userId: watched.accountId, name: 'Me' });
  const kimsAgent = agentCredit({ userId: KIM_ID, name: 'Kim' });
  const reply = (id: string, overrides: Overrides) =>
    notification({
      id,
      ...IN_ROADMAP,
      subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
      ...overrides,
    });
  const agentFirst = { kind: 'comment_thread', id: threadIdFor('thread-agent-first') } as const;
  const kimFirst = { kind: 'comment_thread', id: threadIdFor('thread-kim-first') } as const;

  await watched.poll(
    reply('own-agent-open-brain', { actor: ownAgent }),
    reply('own-agent-other-brain', { actor: ownAgent, brainId: LAUNCH.brainId }),
    reply('kims-agent-open-brain', { actor: kimsAgent }),
    reply('own-agent-mention', { actor: ownAgent, eventName: 'comment_mention' }),
    reply('agent-first-agent', { actor: ownAgent, subject: agentFirst }),
    reply('agent-first-kim', { actor: KIM, subject: agentFirst }),
    reply('kim-first-kim', { actor: KIM, subject: kimFirst }),
    reply('kim-first-agent', { actor: ownAgent, subject: kimFirst }),
  );

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  expect(
    watched.arrivals[0]?.entries.map((entry) => ({
      subject: entry.subject.id,
      eventName: entry.eventName,
      actors: entry.actors.map((credit) => [
        credit.actor === null ? 'person' : 'agent',
        credit.createdBy?.userId,
      ]),
    })),
  ).toEqual([
    {
      subject: threadIdFor('thread-own-agent-other-brain'),
      eventName: 'comment_reply',
      actors: [['agent', watched.accountId]],
    },
    {
      subject: threadIdFor('thread-kims-agent-open-brain'),
      eventName: 'comment_reply',
      actors: [['agent', KIM_ID]],
    },
    {
      subject: threadIdFor('thread-own-agent-mention'),
      eventName: 'comment_mention',
      actors: [['agent', watched.accountId]],
    },
    {
      subject: threadIdFor('thread-agent-first'),
      eventName: 'comment_reply',
      actors: [['person', KIM_ID]],
    },
    {
      subject: threadIdFor('thread-kim-first'),
      eventName: 'comment_reply',
      actors: [['person', KIM_ID]],
    },
  ]);
});

test('an arrival holding only the own agent replying in the open brain is not handed on', async () => {
  const watched = await watchWorkspace({ openBrain: { alias: ROADMAP.alias } });
  const ownAgent = agentCredit({ userId: watched.accountId, name: 'Me' });

  await watched.poll(
    notification({
      id: 'own-agent-only',
      ...IN_ROADMAP,
      subject: { kind: 'comment_thread', id: threadIdFor('thread-own') },
      actor: ownAgent,
    }),
  );
  await watched.rendered();
  await brainReadsSettle();
  expect(watched.arrivals).toEqual([]);

  await watched.poll(mention('after'));
  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  await brainReadsSettle();
  expect(
    watched.arrivals.map((arrived) => arrived.entries.map((entry) => entry.subject.id)),
  ).toEqual([[threadIdFor('thread-after')]]);
});

async function showWorkspaceList(watched: Awaited<ReturnType<typeof watchWorkspace>>) {
  const switcher = new QueryObserver(queryClient, watched.queries.workspaces());
  onTestFinished(switcher.subscribe(() => undefined));
  await readShellQuery(watched.queries.workspaces());
}

test('being added to another workspace refreshes the workspace list on the next poll, with nothing toasted here', async () => {
  const watched = await watchWorkspace();
  await showWorkspaceList(watched);
  const listedAliases = () =>
    queryClient.getQueryData(watched.queries.workspaces().queryKey)?.items.map((w) => w.alias);
  expect(listedAliases()).toEqual(['acme', 'docs']);
  const before = watched.settings.requests.filter((r) => r.operation === 'workspaces.list').length;
  watched.settings.workspaces = [
    ...watched.settings.workspaces,
    {
      ...watched.settings.workspaces[1],
      workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0gbex',
      name: 'Globex',
      alias: 'globex',
    },
  ] as typeof watched.settings.workspaces;

  await watched.poll(
    notification({
      id: 'added-to-globex',
      workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0gbex',
      brainId: null,
      subject: { kind: 'workspace', id: 'wsp_01jcx3r7m8e9fq2v5w6yz0gbex' },
      title: 'Globex',
    }),
  );

  await waitFor(() => expect(listedAliases()).toEqual(['acme', 'docs', 'globex']));
  expect(
    watched.settings.requests.filter((r) => r.operation === 'workspaces.list').length,
  ).toBeGreaterThan(before);
  await watched.rendered();
  expect(watched.arrivals).toEqual([]);
});

test('being added to a brain in the open workspace does not reread the workspace list', async () => {
  const watched = await watchWorkspace();
  await showWorkspaceList(watched);
  const listReads = () =>
    watched.settings.requests.filter((r) => r.operation === 'workspaces.list').length;
  const before = listReads();

  await watched.poll(
    notification({
      id: 'added-to-launch',
      workspaceId: ACME.workspaceId,
      subject: { kind: 'brain', id: LAUNCH.brainId },
      title: 'Launch',
    }),
  );

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  await waitFor(() =>
    expect(queryClient.isFetching({ queryKey: watched.queries.workspaces().queryKey })).toBe(0),
  );
  expect(listReads()).toBe(before);
});

test("an arrival marks the bell's reads stale", async () => {
  const watched = await watchWorkspace();
  await readShellQuery(watched.queries.unreadCount(null));

  await watched.poll(mention('stale-badge'));

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  expect(queryClient.getQueryState(watched.queries.unreadCount(null).queryKey)?.isInvalidated).toBe(
    true,
  );
});

async function watchWithLaunchUncached() {
  const watched = await watchWorkspace();
  const launch = watched.settings.brains.get(LAUNCH.brainId);
  watched.settings.brains.delete(LAUNCH.brainId);
  await readShellQuery(watched.queries.brains(ACME.workspaceId));
  if (launch !== undefined) watched.settings.brains.set(LAUNCH.brainId, launch);
  return watched;
}

async function brainReadsSettle() {
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('nothing arrives once the workspace stops being watched while its brains are read', async () => {
  const watched = await watchWithLaunchUncached();
  const held = watched.settings.hold('brains.list');

  await watched.poll(mention('late', { brainId: LAUNCH.brainId, title: 'Launch notes' }));
  await held.reached;
  watched.unmount();
  held.release();

  await brainReadsSettle();
  expect(watched.arrivals).toEqual([]);
});

test('a later read of the feed does not drop an arrival whose brains are still being read', async () => {
  const watched = await watchWithLaunchUncached();
  const held = watched.settings.hold('brains.list');

  await watched.poll(mention('kept', { brainId: LAUNCH.brainId, title: 'Launch notes' }));
  await held.reached;
  await watched.poll();
  await watched.rendered();
  held.release();

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  await brainReadsSettle();
  expect(watched.arrivals).toHaveLength(1);
});

test("a brain missing from the workspace's cached list is read once more before it arrives", async () => {
  const watched = await watchWorkspace();
  const launch = watched.settings.brains.get(LAUNCH.brainId);
  watched.settings.brains.delete(LAUNCH.brainId);
  await readShellQuery(watched.queries.brains(ACME.workspaceId));
  if (launch !== undefined) watched.settings.brains.set(LAUNCH.brainId, launch);

  await watched.poll(mention('in-new-project', { brainId: LAUNCH.brainId, title: 'Launch notes' }));

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  expect(watched.arrivals[0]?.brains?.map((brain) => brain.brainId)).toContain(LAUNCH.brainId);
});

test('a brain still missing after that read arrives without it', async () => {
  const watched = await watchWorkspace();
  watched.settings.brains.delete(LAUNCH.brainId);

  await watched.poll(
    mention('in-hidden-project', { brainId: LAUNCH.brainId, title: 'Launch notes' }),
  );

  await waitFor(() => expect(watched.arrivals).toHaveLength(1));
  const [arrived] = watched.arrivals;
  expect({
    sentences: arrived?.entries.map(notificationSummary),
    launchListed: arrived?.brains?.some((brain) => brain.brainId === LAUNCH.brainId),
    roadmapListed: arrived?.brains?.some((brain) => brain.brainId === ROADMAP.brainId),
  }).toEqual({
    sentences: ['Alex mentioned you in Launch notes'],
    launchListed: false,
    roadmapListed: true,
  });
});

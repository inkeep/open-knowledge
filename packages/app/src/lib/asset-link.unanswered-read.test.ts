import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { onlineManager, type QueryState } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type AssetLinkTarget, memberReadWentUnanswered, readAssetLink } from '@/lib/asset-link';
import { AssetNotReadyError } from '@/lib/asset-read';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { uploadingAssetItem } from '@/test-utils/file-items.test-helper';

type MemberRead = QueryState<unknown, Error>;
type MemberAnswer = (endpoint: LocalEndpointStandIn) => Response | Promise<Response>;

const SERVER = 'https://app.openknowledge.com';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

function cloudRefusal(code: 'NOT_FOUND' | 'FORBIDDEN' | 'SERVICE_UNAVAILABLE'): Response {
  const envelope = publicApiErrorEnvelope(code, 'The Cloud refused the read.');
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
}

function neverAnswered(): Promise<Response> {
  return new Promise<Response>(() => {});
}

function cloudUnreachable(endpoint: LocalEndpointStandIn): Response {
  return endpoint.stateAnswer('cloud_unreachable');
}

function onDesktopAnswering(answers: readonly MemberAnswer[]): {
  readonly target: AssetLinkTarget;
  readonly memberReads: () => number;
} {
  const endpoint = createLocalEndpointStandIn();
  const server = issued(parseCloudServer(SERVER));
  installClients(createDesktopClients({ cloudServer: server, ...endpoint.inputs }));
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: new URL('ok-app://localhost/index.html'),
      okDesktop: { config: { cloudServer: server } },
    }),
  );
  let reads = 0;
  endpoint.answerCloud('brains.assets.lookup', () => {
    const answer = answers[Math.min(reads, answers.length - 1)];
    reads += 1;
    return issued(answer)(endpoint);
  });
  return {
    target: {
      brain: {
        host: 'cloud',
        account: { server, accountId: 'usr_1' },
        workspaceId: 'wsp_9z8y',
        brainId: issued(parseCloudBrainId(crypto.randomUUID())),
      },
      path: 'images/diagram.png',
      listedVersion: '"etag-images/diagram.png"',
    },
    memberReads: () => reads,
  };
}

async function startMemberRead(target: AssetLinkTarget): Promise<() => MemberRead> {
  void readAssetLink(target, false).catch(() => undefined);
  const fetching = () => queryClient.getQueryCache().findAll({ fetchStatus: 'fetching' });
  await vi.waitFor(() => expect(fetching()).toHaveLength(1));
  const query = issued(fetching()[0]);
  return () => query.state;
}

function transportKind(error: Error | null) {
  const failure = classifyPublicApiError(error);
  return failure.source === 'transport' ? failure.kind : null;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  await queryClient.cancelQueries();
  queryClient.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('on Cloud desktop, a member read the Cloud never answers before the request deadline, read again and unanswered again, lets the saved copy stand in', async () => {
  const desktop = onDesktopAnswering([neverAnswered]);
  const read = await startMemberRead(desktop.target);
  await vi.waitFor(() => expect(desktop.memberReads()).toBe(1));

  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(read().fetchFailureCount).toBe(1));
  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(desktop.memberReads()).toBe(2));
  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(read().status).toBe('error'));

  expect(read().fetchStatus).toBe('idle');
  expect(transportKind(read().error)).toBe('timeout');
  expect(memberReadWentUnanswered(read())).toBe(true);
});

test('on Cloud desktop, a member read refused for a lost Cloud connection that goes offline before its one retry lets the saved copy stand in while the retry waits', async () => {
  const desktop = onDesktopAnswering([cloudUnreachable]);
  const read = await startMemberRead(desktop.target);
  await vi.waitFor(() => expect(read().fetchFailureCount).toBe(1));

  onlineManager.setOnline(false);
  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(read().fetchStatus).toBe('paused'));

  expect(desktop.memberReads()).toBe(1);
  expect(read().status).toBe('pending');
  expect(read().data).toBeUndefined();
  expect(transportKind(read().fetchFailureReason)).toBe('network');
  expect(memberReadWentUnanswered(read())).toBe(true);
});

test('on Cloud desktop, a member read refused for a lost Cloud connection on both tries lets the saved copy stand in', async () => {
  const desktop = onDesktopAnswering([cloudUnreachable]);
  const read = await startMemberRead(desktop.target);
  await vi.waitFor(() => expect(read().fetchFailureCount).toBe(1));

  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(read().status).toBe('error'));

  expect(desktop.memberReads()).toBe(2);
  expect(read().fetchStatus).toBe('idle');
  expect(transportKind(read().error)).toBe('network');
  expect(memberReadWentUnanswered(read())).toBe(true);
});

test.for([
  { code: 'NOT_FOUND', status: 404 },
  { code: 'FORBIDDEN', status: 403 },
] as const)(
  'on Cloud desktop, a member read the Cloud refuses with $status does not let the saved copy stand in',
  async ({ code, status }) => {
    const desktop = onDesktopAnswering([() => cloudRefusal(code)]);
    const read = await startMemberRead(desktop.target);
    await vi.waitFor(() => expect(read().status).toBe('error'));

    expect(desktop.memberReads()).toBe(1);
    expect(classifyPublicApiError(read().error).status).toBe(status);
    expect(memberReadWentUnanswered(read())).toBe(false);
  },
);

test.for(['uploading', 'incomplete'] as const)(
  'on Cloud desktop, a member read of an asset the Cloud answers as %s gives no link, names that upload status and is not read again',
  async (status) => {
    const desktop = onDesktopAnswering([
      () => Response.json(uploadingAssetItem('images/diagram.png', status)),
    ]);
    const read = await startMemberRead(desktop.target);
    await vi.waitFor(() => expect(read().status).toBe('error'));

    expect(desktop.memberReads()).toBe(1);
    expect(read().data).toBeUndefined();
    expect(read().error).toBeInstanceOf(AssetNotReadyError);
    expect(read().error).toMatchObject({ status });
    expect(memberReadWentUnanswered(read())).toBe(false);
  },
);

test('on Cloud desktop, a member read the Cloud answers unavailable that goes offline before its retry does not let the saved copy stand in while the retry waits', async () => {
  const desktop = onDesktopAnswering([() => cloudRefusal('SERVICE_UNAVAILABLE')]);
  const read = await startMemberRead(desktop.target);
  await vi.waitFor(() => expect(read().fetchFailureCount).toBe(1));

  onlineManager.setOnline(false);
  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(read().fetchStatus).toBe('paused'));

  expect(desktop.memberReads()).toBe(1);
  expect(classifyPublicApiError(read().fetchFailureReason).status).toBe(503);
  expect(memberReadWentUnanswered(read())).toBe(false);
});

test('on Cloud desktop, a member read cancelled while its retry waits offline does not let the saved copy stand in', async () => {
  const desktop = onDesktopAnswering([cloudUnreachable]);
  const read = await startMemberRead(desktop.target);
  await vi.waitFor(() => expect(read().fetchFailureCount).toBe(1));
  onlineManager.setOnline(false);
  await vi.advanceTimersToNextTimerAsync();
  await vi.waitFor(() => expect(read().fetchStatus).toBe('paused'));

  await queryClient.cancelQueries();
  await vi.waitFor(() => expect(read().fetchStatus).toBe('idle'));

  expect(desktop.memberReads()).toBe(1);
  expect(read().data).toBeUndefined();
  expect(memberReadWentUnanswered(read())).toBe(false);
});

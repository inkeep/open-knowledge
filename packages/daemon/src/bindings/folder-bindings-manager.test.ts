import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUD_FOLDER_ASSET_NOTICE_REASONS,
  type CloudFolderState,
  type CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { menuFolderSync, serveMethodRelay } from '@inkeep/openknowledge-core/server';
import { createContentFilter, folderState } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { DaemonEvent, ImportStamp, UploadNowHandoff } from '../index.ts';
import {
  answerCommand,
  authState,
  bindAndSettle,
  CURRENT_HOST_RELAYS,
  commandsOf,
  drainCheckSent,
  FakeHost,
  type Harness,
  type HostCommand,
  lastCommand,
  makeHarness,
  PRINCIPAL_A,
  requestThroughHost,
  SESSION,
  STAGED_A,
  STAGING_BASE,
  SYNCED_FOLDER,
  settle,
  startedHost,
  URL_A,
  URL_SYNCED,
} from './folder-bindings-harness.test-helper.ts';
import { settleFolderPass } from './folder-settle.ts';
import {
  ACTIVITY_COALESCE_WINDOW_MS,
  type AssetRootKind,
  type CloudCredential,
  CRASH_WINDOW_MS,
  type CustodyState,
  cloudBrainHasDocuments,
  createAssetHandoffQueue,
  createRemoteFolderBindingManager,
  credentialHeaders,
  derivePhase,
  type FolderBindingManagerDeps,
  type FolderHostIncomingMessage,
  type FolderRelayEvent,
  FolderWorkspaceUnavailableError,
  folderNameFromBrain,
  folderPauseForDaemonError,
  importStampMismatch,
  normalizeCommandResult,
  normalizeConflictContent,
  normalizeHistoryRows,
  pathsOverlap,
  resolveCloudFolderBindingTarget,
  type SyncedItem,
  stagingAccountOf,
  stagingRootFor,
} from './index.ts';

const NOTES_ROOT = { kind: 'folder', folder: '/Users/me/Documents/Notes' } as const;

async function forkedHost(h: Harness, index: number): Promise<FakeHost> {
  return await vi.waitFor(() => {
    const forked = h.hosts[index];
    if (forked === undefined) throw new Error(`host ${index} was not forked yet`);
    return forked;
  });
}

function lossNotices(h: Harness): { unseen: boolean }[] {
  return (h.manager.getState(URL_A)?.activity ?? [])
    .filter((row) => row.kind === 'info' && row.reason === 'unsaved-edits-may-be-lost')
    .map((row) => ({ unseen: row.unseen }));
}

class LateExitHost extends FakeHost {
  override kill(): boolean {
    this.killed = true;
    return true;
  }
}

type StuckEvent = Extract<DaemonEvent, { kind: 'doc-stuck' }>;

function stuckEvent(overrides: Partial<StuckEvent> = {}): StuckEvent {
  return {
    kind: 'doc-stuck',
    incidentId: 'i1',
    documentPath: 'a',
    relPath: 'a.md',
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: 'both sides changed',
    attempts: 1,
    since: 500,
    nextRetryAt: null,
    ...overrides,
  };
}

const REQUEST_ID = /^[0-9a-f-]{36}$/;

function probeAgainst(response: () => Response): FolderBindingManagerDeps['hasCloudDocuments'] {
  return (brainUrl, headers) =>
    cloudBrainHasDocuments({ projectUrl: brainUrl, headers, fetch: async () => response() });
}

describe('credentialHeaders', () => {
  test('a session credential becomes a Cookie header', () => {
    expect(credentialHeaders(SESSION)).toEqual({ Cookie: 'ok_session=tok' });
  });

  test('a bearer credential becomes an Authorization header', () => {
    expect(credentialHeaders({ mode: 'bearer', accessToken: 'abc', expiresAt: 0 })).toEqual({
      Authorization: 'Bearer abc',
    });
  });

  test('no credential means no headers', () => {
    expect(credentialHeaders(null)).toBeNull();
  });
});

describe('folderNameFromBrain', () => {
  test('strips separators and leading dots, and never yields an empty name', () => {
    expect(folderNameFromBrain('Team notes')).toBe('Team notes');
    expect(folderNameFromBrain('a/b:c')).toBe('a-b-c');
    expect(folderNameFromBrain('...')).toBe('Project');
    expect(folderNameFromBrain('   ')).toBe('Project');
  });
});

describe('pathsOverlap', () => {
  test('equal, nested and containing paths overlap on this platform', () => {
    const a = join('/root', 'a');
    const ab = join('/root', 'a', 'b');
    expect(pathsOverlap(ab, ab)).toBe(true);
    expect(pathsOverlap(join(ab, 'c'), ab)).toBe(true);
    expect(pathsOverlap(a, ab)).toBe(true);
  });

  test('a sibling whose name merely starts the same does not overlap', () => {
    expect(pathsOverlap(join('/root', 'a', 'b'), join('/root', 'a', 'bc'))).toBe(false);
  });
});

describe('derivePhase', () => {
  const base = {
    lastError: null,
    pauseReason: null,
    hostReady: true,
    scanSettled: true,
    progress: null,
    pending: 0,
    heldPending: 0,
    reachable: true,
    stuck: [],
  } as const;

  test('an error outranks every other signal', () => {
    expect(derivePhase({ ...base, lastError: 'boom', pauseReason: 'auth', pending: 3 }).phase).toBe(
      'error',
    );
  });

  test('a pause outranks progress and pending work', () => {
    expect(
      derivePhase({ ...base, pauseReason: 'locked', pending: 2, progress: { done: 1, total: 4 } }),
    ).toEqual({ phase: 'paused', pauseReason: 'locked' });
  });

  test('a folder making first contact with the cloud is starting until its host has started, and paused with no reason after', () => {
    const firstContact = { ...base, held: true, registering: true, scanSettled: false };
    expect(derivePhase({ ...firstContact, hostReady: false, hostStarting: true })).toEqual({
      phase: 'starting',
      pauseReason: null,
    });
    expect(derivePhase({ ...firstContact, hostReady: true, hostStarting: false })).toEqual({
      phase: 'paused',
      pauseReason: null,
    });
    expect(derivePhase({ ...firstContact, hostReady: false, hostStarting: false })).toEqual({
      phase: 'paused',
      pauseReason: null,
    });
  });

  test('any other hold pauses a folder whose host is still starting', () => {
    expect(
      derivePhase({
        ...base,
        held: true,
        registering: false,
        hostReady: false,
        hostStarting: true,
      }),
    ).toEqual({ phase: 'paused', pauseReason: null });
  });

  test('an error and a named pause outrank first contact on a starting host', () => {
    const firstContact = {
      ...base,
      held: true,
      registering: true,
      hostReady: false,
      hostStarting: true,
    };
    expect(derivePhase({ ...firstContact, lastError: 'boom' }).phase).toBe('error');
    expect(derivePhase({ ...firstContact, pauseReason: 'auth' })).toEqual({
      phase: 'paused',
      pauseReason: 'auth',
    });
  });

  test('a host that has not reported ready is starting', () => {
    expect(derivePhase({ ...base, hostReady: false }).phase).toBe('starting');
  });

  test('a ready host whose first scan has not settled is still starting', () => {
    expect(derivePhase({ ...base, scanSettled: false }).phase).toBe('starting');
  });

  test('an unfinished scan is downloading even before the scan settles', () => {
    expect(
      derivePhase({ ...base, scanSettled: false, progress: { done: 1, total: 4 } }).phase,
    ).toBe('downloading');
  });

  test('an unreachable cloud is offline, ranked under starting and over pending work', () => {
    expect(derivePhase({ ...base, reachable: false, pending: 3 }).phase).toBe('offline');
    expect(derivePhase({ ...base, reachable: false, hostReady: false }).phase).toBe('starting');
  });

  test('uploads still moving outrank a file held for the user, so progress stays visible', () => {
    expect(derivePhase({ ...base, pending: 180, stuck: [{ owner: 'user' }] }).phase).toBe(
      'syncing',
    );
  });

  test('a document that needs the user outranks work it holds itself and an offline cloud', () => {
    expect(
      derivePhase({ ...base, pending: 1, heldPending: 1, stuck: [{ owner: 'user' }] }).phase,
    ).toBe('needs-attention');
    expect(
      derivePhase({ ...base, reachable: false, pending: 3, stuck: [{ owner: 'user' }] }).phase,
    ).toBe('needs-attention');
  });

  test('pending work outranks a document the system is repairing', () => {
    expect(derivePhase({ ...base, pending: 1, stuck: [{ owner: 'system' }] }).phase).toBe(
      'syncing',
    );
  });

  test('a user-owned stuck document is needs-attention; a system-owned one is repairing', () => {
    expect(derivePhase({ ...base, stuck: [{ owner: 'user' }] }).phase).toBe('needs-attention');
    expect(derivePhase({ ...base, stuck: [{ owner: 'system' }] }).phase).toBe('repairing');
    expect(derivePhase({ ...base, stuck: [{ owner: 'system' }, { owner: 'user' }] }).phase).toBe(
      'needs-attention',
    );
  });

  test('an empty stuck set with nothing pending is up to date', () => {
    expect(derivePhase({ ...base }).phase).toBe('up-to-date');
  });

  const recovery = (lifecycle: 'scheduled' | 'running' | 'exhausted' | 'blocked') =>
    ({
      lifecycle,
      stage: 'ordinary',
      stop: lifecycle === 'exhausted' ? 'attempts' : null,
      identityUncertain: lifecycle === 'blocked',
      maxAttempts: 6,
      deadlineAt: 900_000,
    }) as const;

  test('a system file whose automatic recovery stopped needs attention, even offline, while one still retrying is repairing', () => {
    for (const lifecycle of ['exhausted', 'blocked'] as const) {
      const stuck = [{ owner: 'system' as const, recovery: recovery(lifecycle) }];
      expect(derivePhase({ ...base, stuck }).phase).toBe('needs-attention');
      expect(derivePhase({ ...base, reachable: false, stuck }).phase).toBe('needs-attention');
      expect(derivePhase({ ...base, pending: 1, heldPending: 1, stuck }).phase).toBe(
        'needs-attention',
      );
    }
    for (const lifecycle of ['scheduled', 'running'] as const) {
      const stuck = [{ owner: 'system' as const, recovery: recovery(lifecycle) }];
      expect(derivePhase({ ...base, stuck }).phase).toBe('repairing');
    }
  });
});

describe('bind admission', () => {
  test('refuses without a credential and never opens the picker', async () => {
    const promptFolder = vi.fn(async () => '/Users/me/Documents/Notes');
    const h = makeHarness({ promptFolder });
    h.credential.value = null;

    const result = await h.manager.bind(URL_A, 'My Project');

    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(result).not.toHaveProperty('folder');
    expect(promptFolder).not.toHaveBeenCalled();
  });

  test('offers the nearest existing ancestor of ~/OpenKnowledge/<workspace>/<brain>', async () => {
    const promptFolder = vi.fn(async () => null);
    const h = makeHarness({ promptFolder, destination: destinationFixture().deps });

    await h.manager.bind(URL_A, 'Team notes');

    expect(promptFolder).toHaveBeenCalledWith({
      projectUrl: URL_A,
      defaultPath: '/Users/me',
    });
  });

  test('a picked folder whose host cannot start stays linked and is reported as not started under its linked path', async () => {
    const picked = '/Users/me/Documents/Picked';
    const linked = '/private/Users/me/Documents/Picked';
    const h = makeHarness({
      forkHost: unforkable().forkHost,
      realpath: (folder) => (folder === picked ? linked : folder),
    });
    onTestFinished(() => h.manager.stopAll());

    expect(await h.manager.bind(URL_A, 'Notes', picked)).toEqual({
      ok: false,
      reason: 'not-started',
      folder: linked,
      message: 'spawn EAGAIN',
    });
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: linked, principalId: PRINCIPAL_A }]);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'error', startRetry: 'waiting' });
  });

  test('a cancelled picker is a silent refusal', async () => {
    const h = makeHarness({ promptFolder: async () => null });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: false, reason: 'cancelled' });
    expect(h.hosts).toHaveLength(0);
  });

  test.each(['bind', 'change'] as const)(
    '%s reports the picked spelling on a folder refusal',
    async (operation) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'picked-folder-')));
      onTestFinished(() => rmSync(root, { force: true, recursive: true }));
      const chosen = join(root, 'chosen');
      mkdirSync(chosen);
      const picked = `${chosen}/.`;
      const h = makeHarness({
        promptFolder: async () => picked,
        realpath: realpathSync,
        discoverBrainRoot: async () => 'inside-project',
      });
      if (operation === 'change') {
        h.bindings.push({
          projectUrl: URL_A,
          folder: join(root, 'prior-sibling'),
          principalId: PRINCIPAL_A,
        });
      }
      expect(realpathSync(picked)).toBe(chosen);
      const result =
        operation === 'bind'
          ? await h.manager.bind(URL_A, 'Notes', picked)
          : await h.manager.change(URL_A, 'Notes');
      expect(result).toMatchObject({ ok: false, reason: 'inside-project', folder: picked });
    },
  );

  test('a project that has documents is admitted into an empty folder', async () => {
    const h = makeHarness({ hasCloudDocuments: async () => true });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: true });
  });

  const RECONNECT = 'Could not reach this brain. Try again once you are back online.';
  const SIGN_IN = 'Sign in to this brain before keeping a local folder.';
  const REQUEST_ACCESS =
    'This account cannot open this brain. Ask a workspace administrator for access, then try again.';
  const BRAIN_MISSING =
    'This brain could not be found. It may have been deleted, or this account may not have access to it.';
  const UPDATE =
    "OpenKnowledge could not read this brain's documents. Update OpenKnowledge, then try again.";
  const RETRY = 'Could not check whether this brain is empty. Try again in a moment.';

  const refusal = {
    'sign-in': { ok: false, reason: 'unavailable', message: SIGN_IN },
    reconnect: { ok: false, reason: 'error', message: RECONNECT, advice: 'reconnect' },
    'request-access': {
      ok: false,
      reason: 'error',
      message: REQUEST_ACCESS,
      advice: 'request-access',
    },
    'project-missing': {
      ok: false,
      reason: 'error',
      message: BRAIN_MISSING,
      advice: 'project-missing',
    },
    update: { ok: false, reason: 'error', message: UPDATE, advice: 'update' },
    retry: { ok: false, reason: 'error', message: RETRY, advice: 'retry' },
  } as const;

  function apiAnswer(status: number, code: string, message: string, data?: unknown) {
    return () =>
      Response.json(data === undefined ? { code, message } : { code, message, data }, { status });
  }

  function page(status: number, body: string) {
    return () => new Response(body, { status, headers: { 'content-type': 'text/html' } });
  }

  test.each([
    ['the worker refuses the credential', apiAnswer(401, 'UNAUTHORIZED', 'No'), 'sign-in'],
    ['the worker forbids the project', apiAnswer(403, 'FORBIDDEN', 'No'), 'request-access'],
    [
      'the project is missing',
      apiAnswer(404, 'NOT_FOUND', 'Project not found', { resource: 'brain' }),
      'project-missing',
    ],
    [
      'the deployed worker answers a project it does not know',
      apiAnswer(404, 'NOT_FOUND', 'Project not found'),
      'project-missing',
    ],
    [
      'a document is missing',
      apiAnswer(404, 'NOT_FOUND', 'Document not found', { resource: 'document' }),
      'retry',
    ],
    ['the listing route is not served', apiAnswer(404, 'NOT_FOUND', 'Not found'), 'retry'],
    ['the request is refused as invalid', apiAnswer(400, 'BAD_REQUEST', 'Bad'), 'update'],
    ['the body is too large', apiAnswer(413, 'PAYLOAD_TOO_LARGE', 'Big'), 'update'],
    ['the media type is refused', apiAnswer(415, 'UNSUPPORTED_MEDIA_TYPE', 'No'), 'update'],
    ['the request was cancelled', apiAnswer(499, 'CLIENT_CLOSED_REQUEST', 'Gone'), 'retry'],
    ['the worker reports a conflict', apiAnswer(409, 'CONFLICT', 'Busy'), 'retry'],
    ['a precondition failed', apiAnswer(412, 'PRECONDITION_FAILED', 'Stale'), 'retry'],
    ['the worker is rate limited', apiAnswer(429, 'TOO_MANY_REQUESTS', 'Slow'), 'retry'],
    ['the worker fails', apiAnswer(500, 'INTERNAL_SERVER_ERROR', 'Oops'), 'retry'],
    ['the worker is unavailable', apiAnswer(503, 'SERVICE_UNAVAILABLE', 'Down'), 'retry'],
    ['the worker times out', apiAnswer(504, 'GATEWAY_TIMEOUT', 'Slow'), 'retry'],
    ['the worker reports a bad gateway', apiAnswer(502, 'BAD_GATEWAY', 'Down'), 'retry'],
    ['a gateway answers 502 with its own page', page(502, '<html>Bad gateway</html>'), 'retry'],
    ['a gateway answers 503 with its own page', page(503, '<html>Unavailable</html>'), 'retry'],
    ['a gateway answers 504 with its own page', page(504, '<html>Timed out</html>'), 'retry'],
    ['a gateway answers 429 with its own page', page(429, '<html>Slow down</html>'), 'retry'],
    ['a proxy answers 401 with its own page', page(401, '<html>Sign in</html>'), 'retry'],
    ['a server without the listing answers 404', page(404, 'Project not found'), 'retry'],
    ['a captive page answers 200', page(200, '<html>Sign in to Wi-Fi</html>'), 'retry'],
    ['the page is outside the contract', () => Response.json({ items: 'none' }), 'update'],
  ] as const)('when %s, the bind is refused with its own advice', async (_name, answer, advice) => {
    const h = makeHarness({ hasCloudDocuments: probeAgainst(answer) });
    expect(await h.manager.bind(URL_A, 'w')).toEqual({
      ...refusal[advice],
      folder: '/Users/me/Documents/Notes',
    });
    expect(h.bindings).toHaveLength(0);
    expect(h.hosts).toHaveLength(0);
  });

  test('an explicit client version refusal directs an update without binding or retrying', async () => {
    const answer = vi.fn(
      apiAnswer(409, 'CONFLICT', 'Update OpenKnowledge', {
        reason: 'client-outdated',
        minAppVersion: '0.88.0',
        appVersion: '0.87.0',
      }),
    );
    const h = makeHarness({ hasCloudDocuments: probeAgainst(answer) });

    expect(await h.manager.bind(URL_A, 'w')).toEqual({
      ...refusal.update,
      folder: '/Users/me/Documents/Notes',
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    h.networkUp();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(answer).toHaveBeenCalledTimes(1);
    expect(h.bindings).toHaveLength(0);
    expect(h.hosts).toHaveLength(0);
  });

  test.each([
    ['a request that never left', new TypeError('invalid header'), 'retry'],
    [
      'a connection that was refused',
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
      }),
      'reconnect',
    ],
    [
      'a probe deadline',
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      'reconnect',
    ],
    ['a failure the probe does not recognise', new Error('offline'), 'retry'],
  ] as const)('%s refuses the bind with its own advice', async (_name, thrown, advice) => {
    const h = makeHarness({
      hasCloudDocuments: async () => {
        throw thrown;
      },
    });
    expect(await h.manager.bind(URL_A, 'w')).toEqual({
      ...refusal[advice],
      folder: '/Users/me/Documents/Notes',
    });
  });

  test('an outage the worker or a gateway answered gets one advice that never blames the connection', async () => {
    const outages = [
      apiAnswer(502, 'BAD_GATEWAY', 'Down'),
      apiAnswer(503, 'SERVICE_UNAVAILABLE', 'Down'),
      apiAnswer(504, 'GATEWAY_TIMEOUT', 'Slow'),
      page(502, '<html>Bad gateway</html>'),
      page(503, '<html>Unavailable</html>'),
      page(504, '<html>Timed out</html>'),
    ];
    const results = await Promise.all(
      outages.map((answer) =>
        makeHarness({ hasCloudDocuments: probeAgainst(answer) }).manager.bind(URL_A, 'w'),
      ),
    );
    expect(new Set(results.map((result) => JSON.stringify(result))).size).toBe(1);
    expect(results[0]).not.toMatchObject({ advice: 'reconnect' });
  });

  test('the preflight sends a fresh request id and its warning names the same id', async () => {
    const sent: Array<string | null> = [];
    const h = makeHarness({
      hasCloudDocuments: (brainUrl, headers) =>
        cloudBrainHasDocuments({
          projectUrl: brainUrl,
          headers,
          fetch: async (_url, init) => {
            sent.push(new Headers(init.headers).get('x-request-id'));
            return Response.json(
              { code: 'INTERNAL_SERVER_ERROR', message: 'Oops' },
              { status: 500 },
            );
          },
        }),
    });
    await h.manager.bind(URL_A, 'w');
    await h.manager.bind(URL_A, 'w');
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(REQUEST_ID);
    expect(sent[1]).not.toBe(sent[0]);
    expect(h.warnings.map((warning) => warning.context.requestId)).toEqual(sent);
  });

  test('a signed-out bind and a refused credential share one sign-in refusal', async () => {
    const signedOut = makeHarness();
    signedOut.credential.value = null;
    const refused = makeHarness({
      hasCloudDocuments: probeAgainst(apiAnswer(401, 'UNAUTHORIZED', 'No')),
    });
    expect(await signedOut.manager.bind(URL_A, 'w')).toEqual(refusal['sign-in']);
    expect(await refused.manager.bind(URL_A, 'w')).toEqual({
      ...refusal['sign-in'],
      folder: '/Users/me/Documents/Notes',
    });
  });

  test('a failure the probe does not recognise is logged as unclassified with its brain', async () => {
    const h = makeHarness({
      hasCloudDocuments: async () => {
        throw new Error('offline');
      },
    });
    await h.manager.bind(URL_A, 'w');
    expect(h.warnings).toEqual([
      {
        context: {
          projectUrl: URL_A,
          requestId: expect.stringMatching(REQUEST_ID),
          failure: { kind: 'unclassified', code: 'Error' },
        },
        message: 'cloud folder document preflight failed',
      },
    ]);
  });

  test('a project that does not answer in time is logged as a timeout with its brain', async () => {
    const h = makeHarness({
      hasCloudDocuments: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    });
    await h.manager.bind(URL_A, 'w');
    expect(h.warnings).toEqual([
      {
        context: {
          projectUrl: URL_A,
          requestId: expect.stringMatching(REQUEST_ID),
          failure: { kind: 'timeout' },
        },
        message: 'cloud folder document preflight failed',
      },
    ]);
  });

  test('a missing brain is logged with its brain and the resource the worker named', async () => {
    const h = makeHarness({
      hasCloudDocuments: probeAgainst(apiAnswer(404, 'NOT_FOUND', 'Project not found')),
    });
    await h.manager.bind(URL_A, 'w');
    expect(h.warnings).toEqual([
      {
        context: {
          projectUrl: URL_A,
          requestId: expect.stringMatching(REQUEST_ID),
          failure: {
            kind: 'error-response',
            code: 'NOT_FOUND',
            status: null,
            source: 'api',
            answer: 'not-found',
            resource: 'brain',
          },
        },
        message: 'cloud folder document preflight failed',
      },
    ]);
  });

  test('a gateway error page leaves no response headers or body in the warning', async () => {
    const h = makeHarness({
      hasCloudDocuments: probeAgainst(
        () =>
          new Response('<html>Bad gateway</html>', {
            status: 502,
            headers: { 'content-type': 'text/html', 'set-cookie': 'sid=secret' },
          }),
      ),
    });
    expect(await h.manager.bind(URL_A, 'w')).toEqual({
      ...refusal.retry,
      folder: '/Users/me/Documents/Notes',
    });
    expect(h.warnings).toEqual([
      {
        context: {
          projectUrl: URL_A,
          requestId: expect.stringMatching(REQUEST_ID),
          failure: {
            kind: 'error-response',
            code: 'MALFORMED_ORPC_RESPONSE',
            status: 502,
            source: 'gateway',
            answer: 'network',
          },
        },
        message: 'cloud folder document preflight failed',
      },
    ]);
  });

  test('a document list outside the contract asks for an update and is logged with what broke', async () => {
    const h = makeHarness({
      hasCloudDocuments: probeAgainst(() =>
        Response.json({ items: 'none', nextCursor: null, folderRevision: null }),
      ),
    });
    expect(await h.manager.bind(URL_A, 'w')).toEqual({
      ...refusal.update,
      folder: '/Users/me/Documents/Notes',
    });
    expect(h.warnings).toEqual([
      {
        context: {
          projectUrl: URL_A,
          requestId: expect.stringMatching(REQUEST_ID),
          failure: {
            kind: 'unreadable',
            issues: [{ path: 'items', message: expect.stringContaining('expected array') }],
          },
        },
        message: 'cloud folder document preflight failed',
      },
    ]);
  });

  test('a non-empty folder with no custody state is refused for a populated brain', async () => {
    const confirmSeedFolder = vi.fn(async () => true);
    const h = makeHarness({ folderState: () => 'exists-nonempty', confirmSeedFolder });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: false, reason: 'non-empty' });
    expect(confirmSeedFolder).not.toHaveBeenCalled();
  });

  test('a non-empty folder can seed an empty brain after confirmation', async () => {
    const confirmSeedFolder = vi.fn(async () => true);
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
      confirmSeedFolder,
    });

    expect(await h.manager.bind(URL_A, 'My Project')).toMatchObject({ ok: true });
    expect(confirmSeedFolder).toHaveBeenCalledWith({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      projectName: 'My Project',
    });
  });

  test('an existing Open Knowledge brain root can seed an empty cloud brain', async () => {
    const confirmSeedFolder = vi.fn(async () => true);
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
      discoverBrainRoot: async () => 'project-root',
      confirmSeedFolder,
    });

    expect(await h.manager.bind(URL_A, 'My Project')).toMatchObject({ ok: true });
    expect(confirmSeedFolder).toHaveBeenCalledOnce();
  });

  test('declining a populated-folder upload leaves the brain unbound', async () => {
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
      confirmSeedFolder: async () => false,
    });

    const result = await h.manager.bind(URL_A, 'w');
    expect(result).toMatchObject({ ok: false, reason: 'cancelled' });
    expect(result).not.toHaveProperty('folder');
    expect(h.bindings).toHaveLength(0);
    expect(h.hosts).toHaveLength(0);
  });

  test('a non-empty folder this brain already has custody of is a resume', async () => {
    const custodyState = vi.fn(async (): Promise<CustodyState> => 'present');
    const confirmSeedFolder = vi.fn(async () => false);
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      custodyState,
      confirmSeedFolder,
    });

    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: true });
    expect(custodyState).toHaveBeenCalledWith(URL_A, '/Users/me/Documents/Notes');
    expect(confirmSeedFolder).not.toHaveBeenCalled();
    expect(h.hosts).toHaveLength(1);
  });

  test('a folder that does not exist yet is created', async () => {
    const mkdir = vi.fn(() => {});
    const h = makeHarness({
      folderState: () => 'free',
      mkdir,
      custodyState: async () => 'present',
    });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: true });
    expect(mkdir).toHaveBeenCalledWith('/Users/me/Documents/Notes');
  });

  test('a folder inside an OK brain is refused', async () => {
    const confirmSeedFolder = vi.fn(async () => true);
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
      discoverBrainRoot: async () => 'inside-project',
      confirmSeedFolder,
    });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({
      ok: false,
      reason: 'inside-project',
    });
    expect(confirmSeedFolder).not.toHaveBeenCalled();
  });

  test('an unreadable folder is an error', async () => {
    const h = makeHarness({ discoverBrainRoot: async () => 'unreadable' });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: false, reason: 'error' });
  });

  test('a folder overlapping another binding is refused', async () => {
    const h = makeHarness();
    h.bindings.push({
      projectUrl: 'https://other/projects/x',
      folder: '/Users/me/Documents',
      principalId: PRINCIPAL_A,
    });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({
      ok: false,
      reason: 'already-bound',
    });
  });

  test('a bind refused for an overlapping folder leaves no sync state behind', async () => {
    let state: ReturnType<FolderBindingManagerDeps['folderState']> = 'exists-empty';
    const h = makeHarness({ folderState: () => state });
    h.bindings.push({
      projectUrl: 'https://other/projects/x',
      folder: '/Users/me/Documents',
      principalId: PRINCIPAL_A,
    });
    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({
      ok: false,
      reason: 'already-bound',
    });

    h.bindings.splice(0);
    state = 'exists-nonempty';

    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({ ok: false, reason: 'non-empty' });
    expect(h.bindings).toHaveLength(0);
    expect(h.hosts).toHaveLength(0);
  });

  test('two brains binding one folder at once never both keep it', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let derivations = 0;
    const h = makeHarness({
      stateDirFor: async (_brainUrl, folder) => {
        derivations += 1;
        await gate;
        return `/state/${encodeURIComponent(folder)}`;
      },
    });

    const first = h.manager.bind(URL_A, 'a');
    const second = h.manager.bind('https://other/projects/x', 'b');
    await vi.waitFor(() => expect(derivations).toBe(2));
    release();
    const results = await Promise.all([first, second]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(h.bindings).toHaveLength(1);
  });

  test.each<[string, Partial<FolderBindingManagerDeps>]>([
    [
      'cannot be derived',
      {
        stateDirFor: async () => {
          throw new Error('state root unavailable');
        },
      },
    ],
    [
      'cannot be created',
      {
        mkdir: () => {
          throw new Error('state root unavailable');
        },
      },
    ],
  ])(
    'a bind whose sync state directory %s is an error and keeps nothing',
    async (_label, overrides) => {
      const h = makeHarness(overrides);

      expect(await h.manager.bind(URL_A, 'w')).toEqual({
        ok: false,
        reason: 'error',
        message: 'state root unavailable',
        folder: '/Users/me/Documents/Notes',
      });
      expect(h.bindings).toHaveLength(0);
      expect(h.hosts).toHaveLength(0);
    },
  );

  test('a project that already keeps a folder is refused before the picker', async () => {
    const promptFolder = vi.fn(async () => '/Users/me/Documents/Notes');
    const h = makeHarness({ promptFolder });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({
      ok: false,
      reason: 'already-bound',
    });
    expect(promptFolder).not.toHaveBeenCalled();
  });

  test('two binds racing for one brain settle on a single folder', async () => {
    const picks = ['/Users/me/Documents/A', '/Users/me/Documents/B'];
    const promptFolder = vi.fn(async () => picks.shift() ?? null);
    const h = makeHarness({ promptFolder });

    const [first, second] = await Promise.all([
      h.manager.bind(URL_A, 'w'),
      h.manager.bind(URL_A, 'w'),
    ]);

    expect(first).toEqual({ ok: true, folder: '/Users/me/Documents/A' });
    expect(second).toMatchObject({ ok: false, reason: 'already-bound' });
    expect(promptFolder).toHaveBeenCalledTimes(1);
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/A', principalId: PRINCIPAL_A },
    ]);
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0]?.lastInit?.folder).toBe('/Users/me/Documents/A');
  });

  test('a binding that appears while the picker is open is not overwritten', async () => {
    let harness: Harness | null = null;
    const h = makeHarness({
      promptFolder: async () => {
        harness?.bindings.push({
          projectUrl: URL_A,
          folder: '/Users/me/Documents/Elsewhere',
          principalId: PRINCIPAL_A,
        });
        return '/Users/me/Documents/Notes';
      },
    });
    harness = h;

    expect(await h.manager.bind(URL_A, 'w')).toMatchObject({
      ok: false,
      reason: 'already-bound',
    });
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Elsewhere', principalId: PRINCIPAL_A },
    ]);
    expect(h.hosts).toHaveLength(0);
  });

  test('a successful bind persists the realpath and inits the host with it', async () => {
    const h = makeHarness({ realpath: () => '/private/Users/me/Documents/Notes' });
    const result = await h.manager.bind(URL_A, 'w');

    expect(result).toEqual({ ok: true, folder: '/private/Users/me/Documents/Notes' });
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/private/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
    ]);
    expect(h.hosts[0]?.lastInit).toEqual({
      type: 'init',
      folder: '/private/Users/me/Documents/Notes',
      projectDir: '/private/Users/me/Documents/Notes',
      serverUrl: URL_A,
      workspaceId: 'ws-1',
      stateDir: `/state/${encodeURIComponent('/private/Users/me/Documents/Notes')}`,
      mode: 'two-way',
      headers: { Cookie: 'ok_session=tok' },
      principalId: PRINCIPAL_A,
    });
  });
});

describe('resolveCloudFolderBindingTarget', () => {
  test('the target names the realpath folder and derives the state directory from it', async () => {
    const stateDirFor = vi.fn(async (brainUrl: string, folder: string) => `${brainUrl}|${folder}`);
    const target = await resolveCloudFolderBindingTarget(URL_A, '/Users/me/Notes', {
      realpath: () => '/private/Users/me/Notes',
      stateDirFor,
      brainIdFor: () => 'ws-1',
    });
    expect(target).toEqual({
      serverUrl: URL_A,
      workspaceId: 'ws-1',
      folder: '/private/Users/me/Notes',
      stateDir: `${URL_A}|/private/Users/me/Notes`,
    });
    expect(stateDirFor).toHaveBeenCalledWith(URL_A, '/private/Users/me/Notes');
  });
});

describe('importStampMismatch', () => {
  const expected = { attemptId: 'attempt-1', workspaceId: 'ws-1', folder: '/f' };
  const stamp: ImportStamp = {
    version: 1,
    attemptId: 'attempt-1',
    workspaceId: 'ws-1',
    folder: '/f',
    seededAt: '2026-10-01T00:00:00.000Z',
    documents: 3,
    assets: 1,
  };

  test('a stamp for this attempt, brain and folder matches', () => {
    expect(importStampMismatch(stamp, expected)).toBeNull();
  });

  test('each field that differs is named', () => {
    expect(importStampMismatch(null, expected)).toBe('missing');
    expect(importStampMismatch({ ...stamp, attemptId: 'attempt-2' }, expected)).toBe('attempt');
    expect(importStampMismatch({ ...stamp, workspaceId: 'ws-2' }, expected)).toBe('workspace');
    expect(importStampMismatch({ ...stamp, folder: '/g' }, expected)).toBe('folder');
  });
});

describe('prepared bind admission', () => {
  const PREPARED = '/Users/me/Projects/Converted';
  const REAL = '/private/Users/me/Projects/Converted';

  function stampFor(overrides: Partial<ImportStamp> = {}): ImportStamp {
    return {
      version: 1,
      attemptId: 'attempt-1',
      workspaceId: 'ws-1',
      folder: REAL,
      seededAt: '2026-10-01T00:00:00.000Z',
      documents: 2,
      assets: 0,
      ...overrides,
    };
  }

  function preparedHarness(
    stamp: ImportStamp | null,
    overrides: Partial<FolderBindingManagerDeps> = {},
  ) {
    const promptFolder = vi.fn(async () => '/Users/me/Documents/Picked');
    const confirmSeedFolder = vi.fn(async () => true);
    const hasCloudDocuments = vi.fn(async () => true);
    const readImportStamp = vi.fn(async (_stateDir: string) => stamp);
    const h = makeHarness({
      promptFolder,
      confirmSeedFolder,
      hasCloudDocuments,
      readImportStamp,
      folderState: () => 'exists-nonempty',
      discoverBrainRoot: async () => 'project-root',
      realpath: (folder) => (folder === PREPARED ? REAL : folder),
      custodyState: async () => (stamp === null ? 'absent' : 'present'),
      ...overrides,
    });
    return { h, promptFolder, confirmSeedFolder, hasCloudDocuments, readImportStamp };
  }

  test('a folder seeded for this attempt binds without the picker or the upload prompt', async () => {
    const { h, promptFolder, confirmSeedFolder, hasCloudDocuments, readImportStamp } =
      preparedHarness(stampFor());

    const result = await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, {
      attemptId: 'attempt-1',
    });

    expect(result).toEqual({ ok: true, folder: REAL });
    expect(promptFolder).not.toHaveBeenCalled();
    expect(confirmSeedFolder).not.toHaveBeenCalled();
    expect(hasCloudDocuments).not.toHaveBeenCalled();
    const target = await h.manager.bindingTarget(URL_A, PREPARED);
    expect(readImportStamp).toHaveBeenCalledWith(target.stateDir);
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: REAL, principalId: PRINCIPAL_A }]);
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0]?.lastInit).toEqual({
      type: 'init',
      folder: REAL,
      projectDir: REAL,
      serverUrl: URL_A,
      workspaceId: 'ws-1',
      stateDir: target.stateDir,
      mode: 'two-way',
      headers: { Cookie: 'ok_session=tok' },
      principalId: PRINCIPAL_A,
    });
    settle(h.hosts[0] as FakeHost);
    expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
  });

  test('a prepared subfolder retains its brain root in saved binding and host startup', async () => {
    const { h } = preparedHarness(stampFor(), {
      discoverBrainRoot: async () => 'inside-project',
    });
    const options = { attemptId: 'attempt-1', projectDir: '/private/Users/me/Projects' };
    const result = await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, options);
    expect(result).toEqual({ ok: true, folder: REAL });
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: REAL, principalId: PRINCIPAL_A, projectDir: options.projectDir },
    ]);
    expect(h.hosts[0]?.lastInit).toMatchObject({ folder: REAL, projectDir: options.projectDir });
    expect(h.manager.writeRoot(URL_A)).toEqual({
      kind: 'folder',
      folder: REAL,
      projectDir: options.projectDir,
    });
  });

  test.each([
    ['relative-root', 'invalid-root', 'The brain root must be an absolute folder path.'],
    ['/other-project', 'outside-project', 'The synced folder must be inside its brain root.'],
  ])(
    'a prepared policy root %s is refused with safe guidance',
    async (brainDir, policyRootFailure, message) => {
      const { h } = preparedHarness(stampFor());
      const result = await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, {
        attemptId: 'attempt-1',
        projectDir: brainDir,
      });
      expect(result).toEqual({ ok: false, reason: 'error', policyRootFailure, message });
      expect(h.bindings).toEqual([]);
      expect(h.hosts).toHaveLength(0);
    },
  );

  test('a prepared policy refusal survives the JSON method relay', async () => {
    const { h } = preparedHarness(stampFor());
    const serve = serveMethodRelay(h.manager, ['bindPrepared']);
    const remote = createRemoteFolderBindingManager({
      roots: h.deps,
      subscribe: () => () => {},
      request: async (_kind, params) =>
        JSON.parse(
          JSON.stringify(
            await serve(JSON.parse(JSON.stringify(params)), {
              id: 1,
              client: 'app',
              topics: new Set(),
              ask: async () => null,
            }),
          ),
        ),
    });
    onTestFinished(() => remote.dispose());
    const refusal = await remote.bindPrepared(URL_A, 'Converted', PREPARED, {
      attemptId: 'attempt-1',
      projectDir: 'relative-root',
    });
    expect(refusal).toEqual({
      ok: false,
      reason: 'error',
      policyRootFailure: 'invalid-root',
      message: 'The brain root must be an absolute folder path.',
    });
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toHaveLength(0);
  });

  test.each([
    ['no stamp', null, 'missing'],
    ['another attempt', stampFor({ attemptId: 'attempt-0' }), 'attempt'],
    ['another project', stampFor({ workspaceId: 'ws-other' }), 'workspace'],
    ['another folder', stampFor({ folder: '/private/elsewhere' }), 'folder'],
  ] as const)('a folder with %s is refused and left unbound', async (_label, stamp, mismatch) => {
    const { h } = preparedHarness(stamp);

    const result = await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, {
      attemptId: 'attempt-1',
    });

    expect(result).toEqual({
      ok: false,
      reason: 'error',
      message: 'The folder for “Converted” was not prepared for this cloud brain.',
    });
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toHaveLength(0);
    expect(h.warnings).toEqual([
      {
        context: { projectUrl: URL_A, mismatch },
        message: 'cloud folder import stamp does not match',
      },
    ]);
  });

  test('a stamp that cannot be read is refused as missing', async () => {
    const { h } = preparedHarness(null, {
      readImportStamp: async () => {
        throw new Error('EACCES');
      },
    });

    const result = await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, {
      attemptId: 'attempt-1',
    });

    expect(result).toMatchObject({ ok: false, reason: 'error' });
    expect(h.warnings.map((warning) => warning.message)).toEqual([
      'cloud folder import stamp could not be read',
      'cloud folder import stamp does not match',
    ]);
    expect(h.hosts).toHaveLength(0);
  });

  test('without a credential nothing is read or bound', async () => {
    const { h, readImportStamp } = preparedHarness(stampFor());
    h.credential.value = null;

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(readImportStamp).not.toHaveBeenCalled();
    expect(h.bindings).toEqual([]);
  });

  test('a project that already keeps a folder is refused', async () => {
    const { h, readImportStamp } = preparedHarness(stampFor());
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toMatchObject({ ok: false, reason: 'already-bound' });
    expect(readImportStamp).not.toHaveBeenCalled();
  });

  test('a prepared folder overlapping another binding is refused', async () => {
    const { h } = preparedHarness(stampFor());
    h.bindings.push({
      projectUrl: 'https://other/projects/x',
      folder: '/private/Users/me',
      principalId: PRINCIPAL_A,
    });

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toMatchObject({ ok: false, reason: 'already-bound' });
    expect(h.hosts).toHaveLength(0);
  });

  test('a prepared folder inside another Open Knowledge brain is refused', async () => {
    const { h, readImportStamp } = preparedHarness(stampFor(), {
      discoverBrainRoot: async () => 'inside-project',
    });

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toMatchObject({ ok: false, reason: 'inside-project' });
    expect(readImportStamp).not.toHaveBeenCalled();
  });

  test('a prepared folder that is gone is refused instead of being created', async () => {
    const mkdir = vi.fn(() => {});
    const { h } = preparedHarness(stampFor(), { folderState: () => 'free', mkdir });

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toEqual({
      ok: false,
      reason: 'error',
      message: 'The folder for “Converted” is no longer on this computer.',
    });
    expect(mkdir).not.toHaveBeenCalled();
    expect(h.bindings).toEqual([]);
  });

  test('a prepared folder whose host cannot start stays linked and is reported as not started, and the same attempt starts it later', async () => {
    const forks = unforkable();
    const { h } = preparedHarness(stampFor(), { forkHost: forks.forkHost });
    onTestFinished(() => h.manager.stopAll());

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toEqual({ ok: false, reason: 'not-started', folder: REAL, message: 'spawn EAGAIN' });
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: REAL, principalId: PRINCIPAL_A }]);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'error', startRetry: 'waiting' });

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toMatchObject({ ok: false, reason: 'not-started' });

    forks.recover();
    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
    ).toEqual({ ok: true, folder: REAL });
    expect(forks.hosts).toHaveLength(1);
    settle(forks.hosts[0] as FakeHost);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', lastError: null });
  });

  test('a prepared bind repeated while the automatic retry is starting the folder answers success', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const forks = unforkable();
    const { h } = preparedHarness(stampFor(), { forkHost: forks.forkHost });
    onTestFinished(async () => {
      const stopped = h.manager.stopAll();
      for (const host of forks.hosts) host.exit();
      await stopped;
      h.manager.dispose();
    });
    const options = { attemptId: 'attempt-1' };

    expect(await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, options)).toMatchObject({
      ok: false,
      reason: 'not-started',
    });
    forks.recover();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(forks.hosts).toHaveLength(1);
    expect(h.manager.getState(URL_A)).toMatchObject({ lastError: 'spawn EAGAIN' });

    expect(await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, options)).toEqual({
      ok: true,
      folder: REAL,
    });
    expect(forks.hosts).toHaveLength(1);
  });

  test('repeating a prepared bind whose folder already syncs answers success and leaves its host running', async () => {
    const { h } = preparedHarness(stampFor());
    const options = { attemptId: 'attempt-1' };
    await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, options);
    settle(h.hosts[0] as FakeHost);

    expect(await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, options)).toEqual({
      ok: true,
      folder: REAL,
    });
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0]?.received).not.toContainEqual({ type: 'shutdown' });
    expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
  });

  test('a prepared bind from another attempt is refused while the folder keeps its link', async () => {
    const { h } = preparedHarness(stampFor());
    await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' });

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-2' }),
    ).toMatchObject({ ok: false });
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: REAL, principalId: PRINCIPAL_A }]);
    expect(h.hosts).toHaveLength(1);
  });

  test('a prepared bind and a picker bind racing for one brain settle on one folder', async () => {
    const { h } = preparedHarness(stampFor());

    const [prepared, picked] = await Promise.all([
      h.manager.bindPrepared(URL_A, 'Converted', PREPARED, { attemptId: 'attempt-1' }),
      h.manager.bind(URL_A, 'Converted'),
    ]);

    expect(prepared).toEqual({ ok: true, folder: REAL });
    expect(picked).toMatchObject({ ok: false, reason: 'already-bound' });
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: REAL, principalId: PRINCIPAL_A }]);
    expect(h.hosts).toHaveLength(1);
  });
});

describe('state folding', () => {
  test('an unbound brain has no state', () => {
    const h = makeHarness();
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('a host that only reported ready is still starting until the scan settles', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    expect(h.manager.getState(URL_A)?.phase).toBe('starting');

    h.hosts[0]?.send({ type: 'ready' });
    expect(h.manager.getState(URL_A)?.phase).toBe('starting');

    h.hosts[0]?.send({ type: 'event', event: { kind: 'server-index', total: 3 } });
    expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
  });

  test('a completed scan settles readiness on its own', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'ready' });
    h.hosts[0]?.send({ type: 'event', event: { kind: 'scan', done: 4, total: 4 } });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', progress: null });
  });

  test('an unfinished scan reports downloading with progress', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'scan', done: 2, total: 7 } });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'downloading',
      progress: { done: 2, total: 7 },
    });

    host.send({ type: 'event', event: { kind: 'scan', done: 7, total: 7 } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', progress: null });
  });

  test('documents checked before the host is ready report starting with a count', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    host.send({ type: 'event', event: { kind: 'recovering', done: 2, total: 5 } });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'starting',
      progress: { done: 2, total: 5 },
    });

    host.send({ type: 'event', event: { kind: 'recovering', done: 5, total: 5 } });
    settle(host);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', progress: null });
  });

  test('pending is a set of paths, so a repeated push does not double-count', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 1 });

    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });

  test('an upload counts as pending until it settles, and a held upload does not', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'upload-status', relPath: 'clip.png', status: { kind: 'settling' } },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 1 });

    host.send({
      type: 'event',
      event: { kind: 'upload-settled', relPath: 'clip.png', finalPath: 'clip.png' },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });

    host.send({
      type: 'event',
      event: {
        kind: 'upload-status',
        relPath: 'huge.mov',
        status: { kind: 'held', reason: 'too-large' },
      },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });

  test('a rename or delete made while offline counts as pending until the online pass clears it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'reachability', reachable: false, detail: 'fetch failed' },
    });
    host.send({
      type: 'event',
      event: {
        kind: 'upload-status',
        relPath: 'ren2.png',
        status: { kind: 'pending-rename', from: 'ren.png' },
      },
    });
    host.send({
      type: 'event',
      event: { kind: 'upload-status', relPath: 'del.png', status: { kind: 'pending-delete' } },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'offline', pending: 2 });

    host.send({ type: 'event', event: { kind: 'reachability', reachable: true, detail: null } });
    for (const relPath of ['ren2.png', 'del.png']) {
      host.send({
        type: 'event',
        event: { kind: 'upload-status', relPath, status: { kind: 'gone' } },
      });
    }
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });

  test('an offline rename lost to a cloud rename leaves nothing pending once the file takes the cloud name', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'reachability', reachable: false, detail: 'fetch failed' },
    });
    host.send({
      type: 'event',
      event: {
        kind: 'upload-status',
        relPath: 'mine.png',
        status: { kind: 'pending-rename', from: 'before.png' },
      },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'offline', pending: 1 });

    host.send({ type: 'event', event: { kind: 'reachability', reachable: true, detail: null } });
    for (const event of [
      { kind: 'upload-status', relPath: 'mine.png', status: { kind: 'gone' } },
      { kind: 'renamed', from: 'mine.png', to: 'theirs.png', direction: 'remote' },
    ] as const)
      host.send({ type: 'event', event });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });

  test('binding a folder with an over-cap file reads scanning, then syncing with a falling count while the file is held, then needs-attention', async () => {
    const h = makeHarness();
    expect(await h.manager.bind(URL_A, 'My Project')).toMatchObject({ ok: true });
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    const uploads = ['notes/a.txt', 'notes/b.txt', 'notes/c.txt'];
    const phaseNow = () => {
      const state = h.manager.getState(URL_A);
      return { phase: state?.phase, pending: state?.pending, held: state?.stuck.length };
    };

    host.send({ type: 'ready' });
    for (const relPath of uploads) {
      host.send({
        type: 'event',
        event: { kind: 'upload-status', relPath, status: { kind: 'settling' } },
      });
    }
    host.send({
      type: 'event',
      event: {
        kind: 'upload-status',
        relPath: 'over-cap.bin',
        status: { kind: 'held', reason: 'too-large' },
      },
    });
    host.send({
      type: 'event',
      event: stuckEvent({
        incidentId: 'held-1',
        documentPath: 'over-cap.bin',
        relPath: 'over-cap.bin',
        reason: 'too-large',
        shape: null,
        detail: null,
        limitBytes: 20 * 1024 ** 2,
      }),
    });
    const sequence = [phaseNow()];
    host.send({ type: 'event', event: { kind: 'server-index', total: 0 } });
    sequence.push(phaseNow());
    for (const relPath of uploads) {
      host.send({ type: 'event', event: { kind: 'upload-settled', relPath, finalPath: relPath } });
      sequence.push(phaseNow());
    }

    expect(sequence).toEqual([
      { phase: 'starting', pending: 3, held: 1 },
      { phase: 'syncing', pending: 3, held: 1 },
      { phase: 'syncing', pending: 2, held: 1 },
      { phase: 'syncing', pending: 1, held: 1 },
      { phase: 'needs-attention', pending: 0, held: 1 },
    ]);
  });

  test('the last-synced time is set only when nothing is pending, and survives later changes', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const synced = h.manager.getState(URL_A)?.lastSyncedAt;
    expect(synced).toEqual(expect.any(Number));

    h.advance(60_000);
    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    const pushed = h.manager.getState(URL_A);
    expect(pushed).toMatchObject({ phase: 'syncing', lastSyncedAt: synced });
    expect(pushed?.updatedAt).toBeGreaterThan(synced ?? 0);

    h.advance(60_000);
    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });
    const acked = h.manager.getState(URL_A);
    expect(acked?.phase).toBe('up-to-date');
    expect(acked?.lastSyncedAt).toBe(acked?.updatedAt);
    expect(acked?.lastSyncedAt).toBeGreaterThan(pushed?.updatedAt ?? 0);
  });

  test('a folder that never reached up to date has no last-synced time', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'starting', lastSyncedAt: null });
  });

  test('a rename carries the unsent change to the new path instead of dropping it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({
      type: 'event',
      event: { kind: 'renamed', from: 'a.md', to: 'b.md', direction: 'local' },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 1 });

    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'b', relPath: 'b.md' } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });

  test('a rename of a settled path does not invent pending work', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'renamed', from: 'a.md', to: 'b.md', direction: 'remote' },
    });

    expect(h.manager.getState(URL_A)?.pending).toBe(0);
  });

  test('a delete clears the pending entry it retires', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'b', relPath: 'b.md' } });
    host.send({
      type: 'event',
      event: { kind: 'deleted', relPath: 'b.md', direction: 'remote', trashedPath: null },
    });

    expect(h.manager.getState(URL_A)?.pending).toBe(0);
  });

  test('a delete row carries where the trashed copy went, and a local delete carries nothing', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: {
        kind: 'deleted',
        relPath: 'b.md',
        direction: 'remote',
        trashedPath: '/state/trash/2026-09-22T10-00-00-000Z/b.md',
      },
    });
    host.send({
      type: 'event',
      event: { kind: 'deleted', relPath: 'c.md', direction: 'local', trashedPath: null },
    });

    const rows = h.manager.getState(URL_A)?.activity ?? [];
    expect(rows.slice(0, 2)).toMatchObject([
      { kind: 'deleted', path: 'c.md', detail: null, unseen: false },
      {
        kind: 'deleted',
        path: 'b.md',
        detail: '/state/trash/2026-09-22T10-00-00-000Z/b.md',
        unseen: false,
      },
    ]);
  });

  test('a user-owned stuck document becomes a stuck entry and a needs-attention phase', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent() });

    const state = h.manager.getState(URL_A);
    expect(state?.phase).toBe('needs-attention');
    expect(state?.stuck).toEqual([
      {
        incidentId: 'i1',
        documentPath: 'a',
        relPath: 'a.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        detail: 'both sides changed',
        attempts: 1,
        since: 500,
        nextRetryAt: null,
      },
    ]);
  });

  test('a too-large row keeps the limit the folder host sent and a clash keeps the other name, and the menu bar model carries each file with them', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const limitBytes = 5 * 1024 ** 3;

    host.send({
      type: 'event',
      event: stuckEvent({
        incidentId: 'held-1',
        documentPath: 'media/huge',
        relPath: 'media/huge.mov',
        reason: 'too-large',
        shape: null,
        detail: null,
        limitBytes,
      }),
    });
    host.send({
      type: 'event',
      event: stuckEvent({
        incidentId: 'link-1',
        documentPath: 'docs/AGENTS',
        relPath: 'docs/AGENTS.md',
        reason: 'symlink',
        shape: null,
        detail: null,
        since: 600,
      }),
    });
    host.send({
      type: 'event',
      event: stuckEvent({
        incidentId: 'clash-1',
        documentPath: 'photo.png',
        relPath: 'photo.png',
        reason: 'name-clash',
        shape: null,
        detail: null,
        clashesWith: 'Photo.png',
        since: 700,
      }),
    });

    const state = h.manager.getState(URL_A);
    expect(state?.phase).toBe('needs-attention');
    expect(
      state?.stuck.map(({ relPath, reason, limitBytes }) => ({ relPath, reason, limitBytes })),
    ).toEqual([
      { relPath: 'media/huge.mov', reason: 'too-large', limitBytes },
      { relPath: 'docs/AGENTS.md', reason: 'symlink', limitBytes: undefined },
      { relPath: 'photo.png', reason: 'name-clash', limitBytes: undefined },
    ]);
    const tray = state === null || state === undefined ? null : menuFolderSync(state);
    expect(tray?.stuck).toEqual([
      { relPath: 'media/huge.mov', reason: 'too-large', limitBytes },
      { relPath: 'docs/AGENTS.md', reason: 'symlink', limitBytes: null },
      { relPath: 'photo.png', reason: 'name-clash', limitBytes: null, clashesWith: 'Photo.png' },
    ]);
  });

  test('a stuck row carries its reason and detail, and the transition is logged', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent() });

    expect(h.manager.getState(URL_A)?.activity[0]).toMatchObject({
      kind: 'stuck',
      path: 'a.md',
      reason: 'conflict',
      detail: 'both sides changed',
    });
    expect(h.warnings).toContainEqual({
      context: {
        projectUrl: URL_A,
        incidentId: 'i1',
        docName: 'a',
        reason: 'conflict',
        owner: 'user',
        attempts: 1,
      },
      message: 'cloud folder document is stuck',
    });
  });

  test('a damaged cloud copy logs which check failed', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: stuckEvent({ reason: 'cloud-copy-damaged', failedCheck: 'download-not-found' }),
    });

    expect(h.warnings).toContainEqual({
      context: expect.objectContaining({
        reason: 'cloud-copy-damaged',
        failedCheck: 'download-not-found',
      }),
      message: 'cloud folder document is stuck',
    });
  });

  test('a system-owned stuck document is repairing, not needs-attention', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent({ reason: 'internal', owner: 'system' }) });

    expect(h.manager.getState(URL_A)?.phase).toBe('repairing');
  });

  test('a repeat stuck event updates the entry in place and keeps the first-seen time', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: stuckEvent({ owner: 'system', reason: 'internal', since: 500, nextRetryAt: null }),
    });
    h.advance(ACTIVITY_COALESCE_WINDOW_MS + 1);
    host.send({
      type: 'event',
      event: stuckEvent({
        owner: 'system',
        reason: 'internal',
        attempts: 4,
        since: 900,
        nextRetryAt: 4000,
      }),
    });

    const stuck = h.manager.getState(URL_A)?.stuck ?? [];
    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.attempts).toBe(4);
    expect(stuck[0]?.since).toBe(500);
    expect(stuck[0]?.nextRetryAt).toBe(4000);
  });

  test('a fresh incident on the same document starts its own first-seen time', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent({ since: 500 }) });
    host.send({ type: 'event', event: stuckEvent({ incidentId: 'i2', since: 900 }) });

    expect(h.manager.getState(URL_A)?.stuck[0]).toMatchObject({ incidentId: 'i2', since: 900 });
  });

  test('a stuck document keeps the daemon first-seen time across a host restart', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent({ since: 500 }) });
    host.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no host was forked');
    settle(restarted);
    restarted.send({ type: 'event', event: stuckEvent({ since: 500, attempts: 2 }) });

    expect(h.manager.getState(URL_A)?.stuck[0]).toMatchObject({ since: 500, attempts: 2 });
  });

  test('the stuck list is ordered oldest first', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: stuckEvent({ documentPath: 'a', relPath: 'a.md', since: 500 }),
    });
    h.advance(1000);
    host.send({
      type: 'event',
      event: stuckEvent({ incidentId: 'i2', documentPath: 'b', relPath: 'b.md', since: 1500 }),
    });

    expect(h.manager.getState(URL_A)?.stuck.map((doc) => doc.documentPath)).toEqual(['a', 'b']);
  });

  test('an abandoned push clears its pending path so the phase can leave syncing', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: stuckEvent() });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'needs-attention', pending: 1 });
    const rowsBefore = h.manager.getState(URL_A)?.activity.length ?? 0;

    host.send({
      type: 'event',
      event: { kind: 'push-dropped', documentPath: 'a', relPath: 'a.md' },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'needs-attention', pending: 0 });
    expect(h.manager.getState(URL_A)?.activity).toHaveLength(rowsBefore);
  });

  test('an abandoned push for a path with nothing pending changes nothing', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    const rowsBefore = h.manager.getState(URL_A)?.activity.length ?? 0;

    host.send({
      type: 'event',
      event: { kind: 'push-dropped', documentPath: 'b', relPath: 'b.md' },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 1 });
    expect(h.manager.getState(URL_A)?.activity).toHaveLength(rowsBefore);
  });

  test('a relocated incident occupies one current row at the new path', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: stuckEvent() });
    expect(h.manager.getState(URL_A)?.stuck).toMatchObject([
      { incidentId: 'i1', documentPath: 'a', relPath: 'a.md' },
    ]);

    host.send({ type: 'event', event: stuckEvent({ documentPath: 'b', relPath: 'b.md' }) });
    host.send({
      type: 'event',
      event: { kind: 'renamed', from: 'a.md', to: 'b.md', direction: 'local' },
    });

    expect(h.manager.getState(URL_A)?.stuck).toMatchObject([
      { incidentId: 'i1', documentPath: 'b', relPath: 'b.md' },
    ]);
  });

  test('a relocated incident keeps its first-seen time', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: stuckEvent({ since: 500 }) });
    expect(h.manager.getState(URL_A)?.stuck[0]?.since).toBe(500);

    host.send({
      type: 'event',
      event: stuckEvent({ documentPath: 'b', relPath: 'b.md', since: 900 }),
    });
    host.send({
      type: 'event',
      event: { kind: 'renamed', from: 'a.md', to: 'b.md', direction: 'local' },
    });

    expect(
      h.manager.getState(URL_A)?.stuck.find((entry) => entry.documentPath === 'b')?.since,
    ).toBe(500);
  });

  test('resolving a relocated incident clears attention', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: stuckEvent() });
    host.send({ type: 'event', event: stuckEvent({ documentPath: 'b', relPath: 'b.md' }) });
    host.send({
      type: 'event',
      event: { kind: 'renamed', from: 'a.md', to: 'b.md', direction: 'local' },
    });
    expect(h.manager.getState(URL_A)?.phase).toBe('needs-attention');
    expect(h.manager.getState(URL_A)?.stuck).toContainEqual(
      expect.objectContaining({ incidentId: 'i1', documentPath: 'b', relPath: 'b.md' }),
    );

    host.send({
      type: 'event',
      event: {
        kind: 'doc-unstuck',
        incidentId: 'i1',
        documentPath: 'b',
        relPath: 'b.md',
        how: 'resolve',
      },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', stuck: [] });
  });

  test('separate documents without incident IDs keep separate attention rows', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: stuckEvent({ incidentId: '' }) });
    host.send({
      type: 'event',
      event: stuckEvent({ incidentId: '', documentPath: 'b', relPath: 'b.md' }),
    });

    expect(h.manager.getState(URL_A)?.stuck).toMatchObject([
      { incidentId: '', documentPath: 'a', relPath: 'a.md' },
      { incidentId: '', documentPath: 'b', relPath: 'b.md' },
    ]);
  });

  test('an unstuck document leaves the set, leaves an unstuck row and clears the badge', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent() });
    host.send({
      type: 'event',
      event: {
        kind: 'doc-unstuck',
        incidentId: 'i1',
        documentPath: 'a',
        relPath: 'a.md',
        how: 'resolve',
      },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', stuck: [] });
    expect(h.manager.getState(URL_A)?.activity[0]).toMatchObject({
      kind: 'unstuck',
      path: 'a.md',
      reason: 'resolve',
    });
  });

  test('an unstuck for the previous incident leaves a fresh one on the same document alone', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent({ incidentId: 'i1' }) });
    host.send({ type: 'event', event: stuckEvent({ incidentId: 'i2', since: 900 }) });
    host.send({
      type: 'event',
      event: {
        kind: 'doc-unstuck',
        incidentId: 'i1',
        documentPath: 'a',
        relPath: 'a.md',
        how: 'resolve',
      },
    });

    expect(h.manager.getState(URL_A)?.phase).toBe('needs-attention');
    expect(h.manager.getState(URL_A)?.stuck).toHaveLength(1);
    expect(h.manager.getState(URL_A)?.stuck[0]).toMatchObject({ incidentId: 'i2' });

    host.send({
      type: 'event',
      event: {
        kind: 'doc-unstuck',
        incidentId: 'i2',
        documentPath: 'a',
        relPath: 'a.md',
        how: 'resolve',
      },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', stuck: [] });
  });

  test('an unstuck clears an entry a daemon left without an incident id', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: stuckEvent({ incidentId: '' }) });
    host.send({
      type: 'event',
      event: {
        kind: 'doc-unstuck',
        incidentId: 'i9',
        documentPath: 'a',
        relPath: 'a.md',
        how: 'resolve',
      },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', stuck: [] });
  });

  test('reachability flips the phase without adding a row', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const rowsBefore = h.manager.getState(URL_A)?.activity.length ?? 0;

    host.send({ type: 'event', event: { kind: 'reachability', reachable: false, detail: null } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'offline', reachable: false });
    expect(h.manager.getState(URL_A)?.activity).toHaveLength(rowsBefore);

    host.send({ type: 'event', event: { kind: 'reachability', reachable: true, detail: null } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', reachable: true });
    expect(h.manager.getState(URL_A)?.activity).toHaveLength(rowsBefore);
  });

  test('a repair outcome becomes a repaired row carrying the outcome as its reason', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'repair', scope: 'file', documentPath: 'a', outcome: 'downloaded' },
    });

    expect(h.manager.getState(URL_A)?.activity[0]).toMatchObject({
      kind: 'repaired',
      path: 'a',
      reason: 'downloaded',
    });
  });

  test('an auto-resolved notice is an unseen info row, never attention', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: {
        kind: 'notice',
        reason: 'delete-lost-to-edit',
        doc: 'a.md',
        detail: 'changed in the cloud',
      },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', unseen: 1 });
    expect(h.manager.getState(URL_A)?.activity[0]).toMatchObject({
      kind: 'info',
      path: 'a.md',
      reason: 'delete-lost-to-edit',
      detail: 'changed in the cloud',
      unseen: true,
    });
  });

  test('a collision-suffixed notice is also unseen, and other notices are not', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'notice', reason: 'create-collision-suffixed', doc: 'a.md', detail: null },
    });
    h.advance(ACTIVITY_COALESCE_WINDOW_MS + 1);
    host.send({
      type: 'event',
      event: { kind: 'notice', reason: 'suspect-emptying', doc: 'b.md', detail: 'became empty' },
    });

    const rows = h.manager.getState(URL_A)?.activity ?? [];
    expect(rows[0]).toMatchObject({ reason: 'suspect-emptying', unseen: false });
    expect(rows[1]).toMatchObject({ reason: 'create-collision-suffixed', unseen: true });
    expect(h.manager.getState(URL_A)?.unseen).toBe(1);
  });

  test('every asset notice is an info row, unseen only when the user should look', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    for (const reason of CLOUD_FOLDER_ASSET_NOTICE_REASONS) {
      host.send({
        type: 'event',
        event: { kind: 'notice', reason, doc: `${reason}.png`, detail: 'photo.png' },
      });
    }

    const rows = h.manager.getState(URL_A)?.activity ?? [];
    const byReason = Object.fromEntries(
      rows.map((row) => [row.reason, { kind: row.kind, path: row.path, unseen: row.unseen }]),
    );
    expect(byReason).toEqual({
      'asset-kept-both': { kind: 'info', path: 'asset-kept-both.png', unseen: true },
      'asset-rename-lost-to-rename': {
        kind: 'info',
        path: 'asset-rename-lost-to-rename.png',
        unseen: true,
      },
      'asset-delete-lost-to-change': {
        kind: 'info',
        path: 'asset-delete-lost-to-change.png',
        unseen: true,
      },
      'asset-cloud-delete-reversed': {
        kind: 'info',
        path: 'asset-cloud-delete-reversed.png',
        unseen: true,
      },
      'asset-uploads-waiting': { kind: 'info', path: 'asset-uploads-waiting.png', unseen: false },
      'asset-storage-full': { kind: 'info', path: 'asset-storage-full.png', unseen: true },
      'asset-storage-quota-exceeded': {
        kind: 'info',
        path: 'asset-storage-quota-exceeded.png',
        unseen: true,
      },
      'asset-storage-limit-reached': {
        kind: 'info',
        path: 'asset-storage-limit-reached.png',
        unseen: true,
      },
      'asset-uploads-resumed': { kind: 'info', path: 'asset-uploads-resumed.png', unseen: false },
      'asset-rename-target-occupied': {
        kind: 'info',
        path: 'asset-rename-target-occupied.png',
        unseen: true,
      },
      'asset-path-held-by-document': {
        kind: 'info',
        path: 'asset-path-held-by-document.png',
        unseen: true,
      },
      'asset-path-contested': { kind: 'info', path: 'asset-path-contested.png', unseen: true },
      'asset-trashed': { kind: 'info', path: 'asset-trashed.png', unseen: true },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', unseen: 11 });
  });

  test('markSeen zeroes the counter and clears every highlighted row', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'notice', reason: 'delete-lost-to-edit', doc: 'a.md', detail: null },
    });
    h.advance(ACTIVITY_COALESCE_WINDOW_MS + 1);
    host.send({
      type: 'event',
      event: { kind: 'notice', reason: 'create-collision-suffixed', doc: 'b.md', detail: null },
    });
    expect(h.manager.getState(URL_A)?.unseen).toBe(2);

    await h.manager.markSeen(URL_A);

    expect(h.manager.getState(URL_A)?.unseen).toBe(0);
    expect(h.manager.getState(URL_A)?.activity.every((row) => !row.unseen)).toBe(true);
    expect(h.events.at(-1)?.state).toMatchObject({ unseen: 0 });
  });

  test('a per-document daemon error is logged and kept as an error row', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'error', message: 'write failed', documentPath: 'a' },
    });

    expect(h.warnings).toContainEqual({
      context: { projectUrl: URL_A, docName: 'a', message: 'write failed' },
      message: 'cloud folder reported a failure',
    });
    expect(h.manager.getState(URL_A)?.activity[0]).toMatchObject({
      kind: 'error',
      path: 'a',
      detail: 'write failed',
      reason: null,
      unseen: true,
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ unseen: 1 });
  });

  test('a daemon folder-missing error pauses rather than raising attention', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'error', message: 'folder-missing', documentPath: null },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'folder-missing',
      stuck: [],
      unseen: 0,
    });
  });

  describe('a newly linked folder that has not registered with the cloud yet', () => {
    const unregistered = {
      kind: 'access-unavailable' as const,
      since: 1,
      detail: { cause: 'folder-sync-unregistered' },
    };
    const report = (
      generation: number,
      holds: readonly {
        kind:
          | 'access-unavailable'
          | 'branch-mismatch'
          | 'outcome-checking'
          | 'protocol-upgrade-required';
        since: number;
        detail: Record<string, string | number>;
      }[],
    ) => ({
      type: 'event' as const,
      event: {
        kind: 'safety' as const,
        bindingId: 'binding-1',
        phase: holds.length === 0 ? ('ready' as const) : ('paused' as const),
        generation,
        holds,
        rescanRequired: false,
      },
    });

    async function boundHost(h: Harness): Promise<FakeHost> {
      expect(await h.manager.bind(URL_A, 'My Project')).toEqual({
        ok: true,
        folder: '/Users/me/Documents/Notes',
      });
      const host = h.hosts[0];
      if (host === undefined) throw new Error('no host was forked');
      return host;
    }

    const phaseChanges = (h: Harness) =>
      h.events
        .map((event) => event.state?.phase)
        .filter((phase, index, phases) => phase !== phases[index - 1]);

    const update = {
      kind: 'protocol-upgrade-required' as const,
      since: 2,
      detail: { source: 'folder-sync', cause: 'client-outdated' },
    };

    const syncPass = (h: Harness) => h.manager.syncPassState(URL_A);

    const watchSyncPass = (h: Harness) => {
      const seen: { phase: string; holds: readonly unknown[] }[] = [];
      onTestFinished(
        h.manager.onState(() => {
          const state = syncPass(h);
          if (state !== null) seen.push({ phase: state.phase, holds: state.safety?.holds ?? [] });
        }),
      );
      return seen;
    };

    test('a sync pass waits for Cloud to confirm an old update hold even if the host finishes starting first, while the folder state keeps the hold', async () => {
      const h = makeHarness();
      const host = await boundHost(h);
      const held = report(2, [update, unregistered]);

      host.send(held);
      settle(host);
      expect(syncPass(h)?.phase).toBe('starting');
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        safety: { holds: [update, unregistered] },
      });

      host.send({ type: 'event', event: { ...held.event, clientOutdated: true } });
      expect(syncPass(h)).toMatchObject({
        phase: 'paused',
        safety: { holds: [update, unregistered] },
      });
    });

    test('a sync pass keeps a separate pause visible while rechecking the app version', async () => {
      const h = makeHarness();
      const host = await boundHost(h);
      const branch = { kind: 'branch-mismatch' as const, since: 3, detail: { cause: 'head' } };

      host.send(report(3, [update, branch]));
      expect(syncPass(h)).toMatchObject({ phase: 'paused', safety: { holds: [branch] } });
      expect(h.manager.getState(URL_A)?.safety?.holds).toEqual([update, branch]);
    });

    test('a sync pass waits for Cloud to confirm an old update hold while a refused batch registration is still pending', async () => {
      const h = makeHarness();
      const host = await boundHost(h);
      const registering = {
        kind: 'outcome-checking' as const,
        since: 3,
        detail: { cause: 'batch-registration', pending: 0, registrations: 1 },
      };

      host.send(report(3, [update, registering]));
      host.send({ type: 'ready' });
      expect(syncPass(h)).toMatchObject({ phase: 'starting', safety: { holds: [registering] } });
      expect(
        (
          await settleFolderPass(h.manager, URL_A, {
            deadline: Date.now(),
            signal: new AbortController().signal,
          })
        ).outcome,
      ).toEqual({ kind: 'progressing' });
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        safety: { holds: [update, registering] },
      });
    });

    test('a sync pass keeps other causes of the same upgrade hold visible', async () => {
      const h = makeHarness();
      const host = await boundHost(h);
      const other = { since: 3, detail: { source: 'folder-sync', cause: 'other-protocol' } };
      const outdated = { since: update.since, detail: update.detail };
      const combined = { ...update, causes: [outdated, other] };

      host.send(report(3, [combined]));
      expect(syncPass(h)).toMatchObject({
        phase: 'paused',
        safety: { holds: [{ kind: update.kind, ...other, causes: [other] }] },
      });
      expect(h.manager.getState(URL_A)?.safety?.holds).toEqual([combined]);
    });

    test('a sync pass over a held host that never scans stays in progress until the host reports itself unreachable', async () => {
      const h = makeHarness();
      const host = await boundHost(h);

      host.send(report(2, [update, unregistered]));
      host.send({ type: 'ready' });
      expect(syncPass(h)).toMatchObject({ phase: 'starting', safety: { holds: [unregistered] } });
      expect(
        (
          await settleFolderPass(h.manager, URL_A, {
            deadline: Date.now(),
            signal: new AbortController().signal,
          })
        ).outcome,
      ).toEqual({ kind: 'progressing' });

      host.send({ type: 'event', event: { kind: 'reachability', reachable: false, detail: null } });
      expect(syncPass(h)).toMatchObject({ phase: 'offline', safety: { holds: [unregistered] } });
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        safety: { holds: [update, unregistered] },
      });

      host.send({ type: 'event', event: { kind: 'reachability', reachable: true, detail: null } });
      expect(syncPass(h)?.phase).toBe('starting');
    });

    test('a sync pass keeps waiting for Cloud to confirm an old update hold while its host restarts, while folder states keep the hold', async () => {
      const h = makeHarness();
      const seen = watchSyncPass(h);
      const host = await boundHost(h);
      const held = report(2, [update, unregistered]);

      host.send(held);
      settle(host);
      const beforeExit = seen.length;
      host.exit(1);
      await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
      const restarted = h.hosts[1];
      if (restarted === undefined) throw new Error('no host was forked');
      const duringRestart = seen.slice(beforeExit);
      expect(duringRestart).toContainEqual({ phase: 'starting', holds: [unregistered] });
      expect(seen.map(({ phase }) => phase)).not.toContain('paused');
      expect(seen.flatMap(({ holds }) => holds)).not.toContainEqual(update);
      expect(h.events.at(-1)?.state?.safety?.holds).toEqual([update, unregistered]);

      restarted.send({ type: 'event', event: { ...held.event, clientOutdated: true } });
      expect(seen.at(-1)).toEqual({ phase: 'paused', holds: [update, unregistered] });
    });

    test('stays starting, never paused, when the cloud answers before its host has started', async () => {
      const h = makeHarness();
      const host = await boundHost(h);

      host.send(report(2, [unregistered]));
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'starting',
        pauseReason: null,
        safety: { holds: [unregistered] },
      });
      host.send(report(3, []));
      settle(host);

      expect(phaseChanges(h)).toEqual(['starting', 'up-to-date']);
    });

    test('is paused with no reason once its host has started and the cloud still has not answered, until it does', async () => {
      const h = makeHarness();
      const host = await boundHost(h);

      host.send(report(2, [unregistered]));
      host.send({ type: 'ready' });
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        pauseReason: null,
        safety: { holds: [unregistered] },
      });

      host.send(report(3, []));
      expect(h.manager.getState(URL_A)?.phase).toBe('starting');
    });

    test('is paused while its host is still starting when a real hold comes with it', async () => {
      const h = makeHarness();
      const host = await boundHost(h);

      host.send(
        report(2, [unregistered, { kind: 'branch-mismatch', since: 2, detail: { cause: 'head' } }]),
      );

      expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: null });
    });

    test('is paused while its host is still starting when the cloud refused it', async () => {
      const h = makeHarness();
      const host = await boundHost(h);

      host.send(
        report(2, [
          { kind: 'access-unavailable', since: 2, detail: { cause: 'folder-sync-forbidden' } },
        ]),
      );

      expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: null });
    });

    test('is paused while its host is still starting when the refusal shares the hold with the missing registration', async () => {
      const h = makeHarness();
      const host = await boundHost(h);
      const refused = { since: 2, detail: { cause: 'folder-sync-forbidden' } };

      host.send({
        type: 'event',
        event: {
          kind: 'safety',
          bindingId: 'binding-1',
          phase: 'paused',
          generation: 2,
          holds: [
            { ...unregistered, causes: [{ since: 1, detail: unregistered.detail }, refused] },
          ],
          rescanRequired: false,
        },
      });

      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        pauseReason: null,
        safety: { holds: [{ kind: 'access-unavailable', causes: [{}, refused] }] },
      });
    });
  });

  test('a durable root hold the daemon reports stays a pause through resume and a host restart until the daemon reports it cleared', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const held = {
      kind: 'safety' as const,
      bindingId: 'binding-1',
      phase: 'paused' as const,
      generation: 4,
      holds: [{ kind: 'root-missing' as const, since: 1, detail: { cause: 'absent' } }],
      rescanRequired: true,
    };
    host.send({ type: 'event', event: held });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'folder-missing',
    });

    await h.manager.resumeForBrain(URL_A);
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'folder-missing',
    });

    host.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'folder-missing',
    });

    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('the host was not restarted');
    settle(restarted);
    restarted.send({ type: 'event', event: { ...held, phase: 'ready', holds: [], generation: 6 } });
    expect(h.manager.getState(URL_A)?.pauseReason).toBeNull();
    expect(h.manager.getState(URL_A)?.phase).not.toBe('paused');
  });

  test('the resident-limit and disk-full sentinels pause with their own reasons', async () => {
    const capped = makeHarness();
    const cappedHost = await bindAndSettle(capped);
    cappedHost.send({
      type: 'event',
      event: { kind: 'error', message: 'resident-limit', documentPath: null },
    });
    expect(capped.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'cap',
    });

    const full = makeHarness();
    const fullHost = await bindAndSettle(full);
    fullHost.send({
      type: 'event',
      event: { kind: 'error', message: 'disk-full', documentPath: null },
    });
    expect(full.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'disk-full',
    });
  });

  test('any other daemon error is an error row and does not change the phase', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'error', message: 'write failed', documentPath: 'a' },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', stuck: [] });
  });

  test('activity is newest-first, capped at 50, with stable unique ids', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    for (let i = 0; i < 60; i += 1) {
      host.send({
        type: 'event',
        event: { kind: 'materialized', documentPath: `d${i}`, relPath: `d${i}.md`, initial: true },
      });
    }

    const activity = h.manager.getState(URL_A)?.activity ?? [];
    expect(activity).toHaveLength(50);
    expect(activity[0]?.path).toBe('d59.md');
    expect(activity.at(-1)?.path).toBe('d10.md');
    expect(new Set(activity.map((row) => row.id)).size).toBe(50);
  });

  test('a burst of updates to one file collapses into a single row', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    for (let i = 0; i < 11; i += 1) {
      host.send({
        type: 'event',
        event: { kind: 'materialized', documentPath: 'a', relPath: 'a.md', initial: false },
      });
    }

    const activity = h.manager.getState(URL_A)?.activity ?? [];
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ path: 'a.md', kind: 'downloaded' });
  });

  test('a collapsed row keeps its id and moves its timestamp forward', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'materialized', documentPath: 'a', relPath: 'a.md', initial: false },
    });
    const first = h.manager.getState(URL_A)?.activity[0];
    h.advance(1000);
    host.send({
      type: 'event',
      event: { kind: 'materialized', documentPath: 'a', relPath: 'a.md', initial: false },
    });
    const second = h.manager.getState(URL_A)?.activity[0];

    expect(second?.id).toBe(first?.id);
    expect(second?.at).toBeGreaterThan(first?.at ?? 0);
  });

  test('an update past the collapse window starts a new row', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: { kind: 'materialized', documentPath: 'a', relPath: 'a.md', initial: false },
    });
    h.advance(ACTIVITY_COALESCE_WINDOW_MS + 1);
    host.send({
      type: 'event',
      event: { kind: 'materialized', documentPath: 'a', relPath: 'a.md', initial: false },
    });

    expect(h.manager.getState(URL_A)?.activity).toHaveLength(2);
  });

  test('collapsing only looks at the newest row, so an interleaved file breaks the run', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    for (const relPath of ['a.md', 'b.md', 'a.md']) {
      host.send({
        type: 'event',
        event: { kind: 'materialized', documentPath: relPath, relPath, initial: false },
      });
    }

    expect(h.manager.getState(URL_A)?.activity.map((row) => row.path)).toEqual([
      'a.md',
      'b.md',
      'a.md',
    ]);
  });

  test('collapsing applies to every kind, not just downloads', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });

    const activity = h.manager.getState(URL_A)?.activity ?? [];
    expect(activity).toHaveLength(1);
    expect(activity[0]?.kind).toBe('syncing');
  });

  test('a row for the same path but a different kind is never collapsed into it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });

    expect(h.manager.getState(URL_A)?.activity).toHaveLength(2);
  });

  test('the initial download lists each file as it arrives alongside progress', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host');
    host.send({ type: 'ready' });
    host.send({ type: 'event', event: { kind: 'scan', done: 0, total: 3 } });

    for (const relPath of ['a.md', 'b.md', 'c.md']) {
      host.send({
        type: 'event',
        event: { kind: 'materialized', documentPath: relPath, relPath, initial: true },
      });
    }

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'downloading',
      progress: { done: 0, total: 3 },
    });
    expect(h.manager.getState(URL_A)?.activity.map((row) => row.path)).toEqual([
      'c.md',
      'b.md',
      'a.md',
    ]);

    host.send({ type: 'event', event: { kind: 'scan', done: 3, total: 3 } });
    host.send({
      type: 'event',
      event: { kind: 'materialized', documentPath: 'd', relPath: 'd.md', initial: false },
    });

    expect(h.manager.getState(URL_A)?.activity.map((row) => row.path)).toEqual([
      'd.md',
      'c.md',
      'b.md',
      'a.md',
    ]);
  });

  test('a syncing row and its reached-cloud row both survive as separate rows', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });

    const activity = h.manager.getState(URL_A)?.activity ?? [];
    expect(activity.map((row) => row.kind)).toEqual(['reached-cloud', 'syncing']);
  });

  test('every fold emits a state event to subscribers', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const before = h.events.length;

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });

    expect(h.events.length).toBe(before + 1);
    expect(h.events.at(-1)?.state).toMatchObject({ pending: 1 });
  });
});

describe('pause and failure folding', () => {
  test('an auth-error event pauses on auth', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'auth-error', message: 'token rejected' } });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'auth' });
  });

  test('a rejected credential stops the host, pauses on auth and asks for the credential to be checked once', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });
    host.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });

    await vi.waitFor(() => expect(h.rejectedCredentials).toEqual([URL_A]));
    expect(host.received).toContainEqual({ type: 'shutdown' });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'auth' });
    expect(h.hosts).toHaveLength(1);
  });

  test('a renewed credential restarts a folder stopped for a rejected credential', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });
    await vi.waitFor(() => expect(h.rejectedCredentials).toHaveLength(1));

    h.authListeners[0]?.(authState('authenticated'));

    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    expect(h.manager.getState(URL_A)).toMatchObject({ pauseReason: null });
  });

  describe('restarting after rejected credentials', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function rejectLatest(h: Harness): Promise<void> {
      const host = h.hosts.at(-1);
      if (host === undefined) throw new Error('no host');
      const before = h.rejectedCredentials.length;
      host.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });
      await vi.waitFor(() => expect(h.rejectedCredentials).toHaveLength(before + 1));
      await vi.waitFor(() => expect(host.killed).toBe(true));
      h.authListeners[0]?.(authState('authenticated'));
    }

    async function elapse(h: Harness, ms: number): Promise<void> {
      h.advance(ms);
      await vi.advanceTimersByTimeAsync(ms);
    }

    async function expectRestartAfter(h: Harness, waitMs: number): Promise<void> {
      const hosts = h.hosts.length;
      if (waitMs > 0) {
        await elapse(h, waitMs - 1_000);
        expect(h.hosts).toHaveLength(hosts);
        expect(h.manager.getState(URL_A)).toMatchObject({ pauseReason: 'auth' });
        await elapse(h, 2_000);
      }
      await vi.waitFor(() => expect(h.hosts).toHaveLength(hosts + 1));
      const restarted = h.hosts.at(-1);
      if (restarted === undefined) throw new Error('no restarted host');
      settle(restarted);
    }

    test('each repeated rejection doubles the wait before the next restart, up to ten minutes', async () => {
      const h = makeHarness();
      await bindAndSettle(h);
      for (const waitMs of [0, 30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
        await rejectLatest(h);
        await expectRestartAfter(h, waitMs);
      }
    });

    test('a rejection thirty minutes after the last one restarts without waiting', async () => {
      const h = makeHarness();
      await bindAndSettle(h);
      await rejectLatest(h);
      await expectRestartAfter(h, 0);
      await rejectLatest(h);
      await expectRestartAfter(h, 30_000);
      await elapse(h, 30 * 60_000);
      await rejectLatest(h);
      await expectRestartAfter(h, 0);
    });

    test('signing in again after the credential was wiped restarts without waiting', async () => {
      const h = makeHarness();
      await bindAndSettle(h);
      await rejectLatest(h);
      await expectRestartAfter(h, 0);
      await rejectLatest(h);
      h.credential.value = null;
      h.authListeners[0]?.(authState('idle'));
      await vi.waitFor(() => expect(h.manager.getState(URL_A)?.pauseReason).toBe('signed-out'));

      h.credential.value = SESSION;
      h.authListeners[0]?.(authState('authenticated'));
      await expectRestartAfter(h, 0);
    });

    test('stopping a folder cancels a restart still waiting out its backoff', async () => {
      const h = makeHarness();
      await bindAndSettle(h);
      await rejectLatest(h);
      await expectRestartAfter(h, 0);
      await rejectLatest(h);
      const hosts = h.hosts.length;

      await h.manager.stopAll();
      await elapse(h, 60_000);

      expect(h.hosts).toHaveLength(hosts);
    });
  });

  test('a locked folder pauses on locked and the following exit is not a crash', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    const host = h.hosts[0];
    host?.send({ type: 'error', message: 'already bound', kind: 'locked' });
    host?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'locked' });
    expect(h.hosts).toHaveLength(1);
  });

  test('a retry that arrives after a locked report but before that host exits starts one new host as it exits, without waiting out a backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    await vi.advanceTimersByTimeAsync(0);
    h.hosts[0]?.send({ type: 'error', message: 'already bound', kind: 'locked' });
    const retrying = h.manager.retryFolder(URL_A);
    await vi.advanceTimersByTimeAsync(0);
    h.hosts[0]?.exit(1);
    await retrying;
    await vi.advanceTimersByTimeAsync(0);

    expect(h.hosts).toHaveLength(2);
    settle(h.hosts[1] as FakeHost);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
    const stopped = h.manager.stopAll();
    for (const owned of h.hosts) owned.exit();
    await stopped;
    h.manager.dispose();
  });

  test('a credential renewed after a rejected-credential startup report but before that host exits starts one new host once it exits', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'credential refused', kind: 'auth' });
    h.authListeners[0]?.(authState('authenticated'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.hosts[0]?.exit(1);

    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.hosts).toHaveLength(2);
  });

  test('a locked folder gets one new host when the user retries it, and pauses again if it is still locked', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'already bound', kind: 'locked' });
    h.hosts[0]?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    await h.manager.retryFolder(URL_A);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    h.hosts[1]?.send({ type: 'error', message: 'already bound', kind: 'locked' });
    h.hosts[1]?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.hosts).toHaveLength(2);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'locked' });
  });

  describe('a folder another OpenKnowledge process holds', () => {
    async function heldElsewhere(h: Harness, index: number): Promise<void> {
      const host = h.hosts[index];
      if (host === undefined) throw new Error(`host ${index} was never started`);
      host.send({ type: 'error', message: 'already bound', kind: 'locked' });
      host.exit(1);
      await vi.advanceTimersByTimeAsync(0);
    }

    async function shutDownAll(h: Harness): Promise<void> {
      const stopped = h.manager.stopAll();
      for (const owned of h.hosts) owned.exit();
      await stopped;
      h.manager.dispose();
    }

    test('is started again after 1, 2, 4 seconds and so on up to a minute, never sooner, and stays paused on locked meanwhile', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        const waits = [
          1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000, 60_000,
          60_000,
        ];
        for (const [index, wait] of waits.entries()) {
          await heldElsewhere(h, index);
          expect(h.manager.getState(URL_A)).toMatchObject({
            phase: 'paused',
            pauseReason: 'locked',
          });
          await vi.advanceTimersByTimeAsync(wait - 1);
          expect(h.hosts).toHaveLength(index + 1);
          await vi.advanceTimersByTimeAsync(1);
          expect(h.hosts).toHaveLength(index + 2);
          expect(h.manager.getState(URL_A)).toMatchObject({
            phase: 'paused',
            pauseReason: 'locked',
          });
        }
      } finally {
        await shutDownAll(h);
      }
    });

    test('syncs on its own once the other process lets go, and is not started again after that', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await heldElsewhere(h, 0);
        await vi.advanceTimersByTimeAsync(1_000);
        const released = h.hosts[1];
        if (released === undefined) throw new Error('the folder was never started again');
        settle(released);
        await vi.advanceTimersByTimeAsync(0);

        expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pauseReason: null });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(h.hosts).toHaveLength(2);
      } finally {
        await shutDownAll(h);
      }
    });

    test('Restart folder sync starts it at once, and the retry it replaced never fires early', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await heldElsewhere(h, 0);
        await vi.advanceTimersByTimeAsync(500);
        await h.manager.retryFolder(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(2);

        await heldElsewhere(h, 1);
        await vi.advanceTimersByTimeAsync(999);
        expect(h.hosts).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.hosts).toHaveLength(3);
        settle(h.hosts[2] as FakeHost);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(h.hosts).toHaveLength(3);
        expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
      } finally {
        await shutDownAll(h);
      }
    });

    test.for(['after that host exited', 'before that host exited'] as const)(
      'Restart folder sync %s starts the backoff over, so a folder still held is tried again after 1 s',
      async (when) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => vi.useRealTimers());
        const h = makeHarness();
        await h.manager.bind(URL_A, 'w');
        await vi.advanceTimersByTimeAsync(0);
        try {
          await heldElsewhere(h, 0);
          await vi.advanceTimersByTimeAsync(1_000);
          await heldElsewhere(h, 1);
          await vi.advanceTimersByTimeAsync(2_000);
          const third = h.hosts[2];
          if (third === undefined) throw new Error('the backoff never started a third host');
          third.send({ type: 'error', message: 'already bound', kind: 'locked' });
          if (when === 'after that host exited') {
            third.exit(1);
            await vi.advanceTimersByTimeAsync(0);
            await h.manager.retryFolder(URL_A);
          } else {
            const retrying = h.manager.retryFolder(URL_A);
            await vi.advanceTimersByTimeAsync(0);
            third.exit(1);
            await retrying;
          }
          await vi.advanceTimersByTimeAsync(0);
          expect(h.hosts).toHaveLength(4);

          await heldElsewhere(h, 3);
          await vi.advanceTimersByTimeAsync(999);
          expect(h.hosts).toHaveLength(4);
          await vi.advanceTimersByTimeAsync(1);
          expect(h.hosts).toHaveLength(5);
        } finally {
          await shutDownAll(h);
        }
      },
    );

    test('is not started again once folder sync stops while it waits', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      await heldElsewhere(h, 0);
      await h.manager.stopAll();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(h.hosts).toHaveLength(1);
      h.manager.dispose();
    });
  });

  describe('a start failure that can clear on its own', () => {
    async function failsToStart(
      h: Harness,
      index: number,
      kind: 'locked' | 'cap' | 'startup' | 'auth' | 'folder-missing' | 'host-too-old',
    ): Promise<void> {
      const host = h.hosts[index];
      if (host === undefined) throw new Error(`host ${index} was never started`);
      host.send({ type: 'error', message: `could not start: ${kind}`, kind });
      host.exit(1);
      await vi.advanceTimersByTimeAsync(0);
    }

    async function shutDown(h: Harness): Promise<void> {
      const stopped = h.manager.stopAll();
      for (const owned of h.hosts) owned.exit();
      await stopped;
      h.manager.dispose();
    }

    test.for(['cap', 'startup'] as const)(
      'a start that fails with %s is tried again after 1 s, then 2 s, never sooner, says it is retrying, and recovers',
      async (kind) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => vi.useRealTimers());
        const h = makeHarness();
        await h.manager.bind(URL_A, 'w');
        await vi.advanceTimersByTimeAsync(0);
        try {
          await failsToStart(h, 0, kind);
          expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
          await vi.advanceTimersByTimeAsync(999);
          expect(h.hosts).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(h.hosts).toHaveLength(2);
          await failsToStart(h, 1, kind);
          await vi.advanceTimersByTimeAsync(1_999);
          expect(h.hosts).toHaveLength(2);
          await vi.advanceTimersByTimeAsync(1);
          expect(h.hosts).toHaveLength(3);

          settle(h.hosts[2] as FakeHost);
          await vi.advanceTimersByTimeAsync(0);
          expect(h.manager.getState(URL_A)).toMatchObject({
            phase: 'up-to-date',
            pauseReason: null,
            lastError: null,
            restartable: false,
          });
        } finally {
          await shutDown(h);
        }
      },
    );

    test.for(['auth', 'folder-missing', 'host-too-old'] as const)(
      'a start that fails with %s needs the person and is not tried again on its own',
      async (kind) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => vi.useRealTimers());
        const h = makeHarness();
        await h.manager.bind(URL_A, 'w');
        await vi.advanceTimersByTimeAsync(0);
        try {
          await failsToStart(h, 0, kind);
          await vi.advanceTimersByTimeAsync(10 * 60_000);
          expect(h.hosts).toHaveLength(1);
          expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: kind });
        } finally {
          await shutDown(h);
        }
      },
    );

    test('an unclassified failure is tried again ten times, then stops with its error and offers Restart folder sync', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000];
        for (const [index, wait] of waits.entries()) {
          await failsToStart(h, index, 'startup');
          await vi.advanceTimersByTimeAsync(wait);
          expect(h.hosts).toHaveLength(index + 2);
        }
        await failsToStart(h, waits.length, 'startup');
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(h.hosts).toHaveLength(waits.length + 1);
        expect(h.manager.getState(URL_A)).toMatchObject({
          phase: 'error',
          lastError: 'could not start: startup',
          startRetry: 'stopped',
          restartable: true,
        });
      } finally {
        await shutDown(h);
      }
    });

    test('after the ten tries give up, Restart folder sync gives the next unexpected error ten tries again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 10; index += 1) {
          await failsToStart(h, index, 'startup');
          await vi.advanceTimersByTimeAsync(60_000);
        }
        await failsToStart(h, 10, 'startup');
        expect(h.manager.getState(URL_A)?.restartable).toBe(true);

        await h.manager.retryFolder(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(12);
        expect(h.manager.getState(URL_A)?.startRetry).toBeNull();
        await failsToStart(h, 11, 'startup');

        expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.hosts).toHaveLength(13);
      } finally {
        await shutDown(h);
      }
    });

    test('a resume that arrives after the tenth failure but before that host exits does not keep saying retries stopped', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 10; index += 1) {
          await failsToStart(h, index, 'startup');
          await vi.advanceTimersByTimeAsync(60_000);
        }
        const last = h.hosts[10] as FakeHost;
        last.send({ type: 'error', message: 'could not start: startup', kind: 'startup' });
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.getState(URL_A)?.startRetry).toBe('stopped');

        const resuming = h.manager.resumeForBrain(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(11);
        last.exit(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(12);
        settle(h.hosts[11] as FakeHost);
        await resuming;

        expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', startRetry: null });
      } finally {
        await shutDown(h);
      }
    });

    test('a Restart after the ten tries ran out does not keep saying retries stopped when the next start fails for another reason', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      let custody: CustodyState = 'present';
      const h = makeHarness({ custodyState: async () => custody });
      h.bindings.push({
        projectUrl: URL_A,
        folder: '/Users/me/Documents/Notes',
        principalId: PRINCIPAL_A,
      });
      await h.manager.resumeForBrain(URL_A);
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 10; index += 1) {
          await failsToStart(h, index, 'startup');
          await vi.advanceTimersByTimeAsync(60_000);
        }
        await failsToStart(h, 10, 'startup');
        expect(h.manager.getState(URL_A)?.startRetry).toBe('stopped');

        custody = 'absent';
        await h.manager.retryFolder(URL_A);
        await vi.advanceTimersByTimeAsync(0);

        expect(h.manager.getState(URL_A)).toMatchObject({ startRetry: null, restartable: false });
      } finally {
        await shutDown(h);
      }
    });

    test('a long lock wait does not use up the ten tries an unexpected start error gets', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 12; index += 1) {
          await failsToStart(h, index, 'locked');
          await vi.advanceTimersByTimeAsync(60_000);
        }
        expect(h.hosts).toHaveLength(13);
        await failsToStart(h, 12, 'startup');
        expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(h.hosts).toHaveLength(14);
      } finally {
        await shutDown(h);
      }
    });

    test('a retry that fails because the person must act shows that cause, not the earlier error', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await failsToStart(h, 0, 'startup');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.manager.getState(URL_A)).toMatchObject({
          phase: 'error',
          startRetry: 'starting',
        });
        await failsToStart(h, 1, 'auth');

        expect(h.manager.getState(URL_A)).toMatchObject({
          phase: 'paused',
          pauseReason: 'auth',
          lastError: null,
          restartable: false,
        });
      } finally {
        await shutDown(h);
      }
    });

    test('a full open-documents allowance keeps being tried well past ten retries', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 12; index += 1) {
          await failsToStart(h, index, 'cap');
          await vi.advanceTimersByTimeAsync(60_000);
          expect(h.hosts).toHaveLength(index + 2);
        }
        expect(h.manager.getState(URL_A)?.startRetry).toBe('starting');
      } finally {
        await shutDown(h);
      }
    });

    test.for(['fork', 'sync state check'] as const)(
      'a %s that keeps failing before the host starts is tried ten times, then stops with Restart folder sync',
      async (step) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => vi.useRealTimers());
        let attempts = 0;
        const h = makeHarness(
          step === 'fork'
            ? {
                custodyState: async () => 'present',
                forkHost: () => {
                  attempts += 1;
                  throw new Error('spawn EAGAIN');
                },
              }
            : {
                custodyState: async () => {
                  attempts += 1;
                  throw new Error('custody.db is locked');
                },
              },
        );
        h.bindings.push({
          projectUrl: URL_A,
          folder: '/Users/me/Documents/Notes',
          principalId: PRINCIPAL_A,
        });
        try {
          await h.manager.resumeForBrain(URL_A);
          await vi.advanceTimersByTimeAsync(0);
          for (let retry = 0; retry < 10; retry += 1) await vi.advanceTimersByTimeAsync(60_000);
          expect(attempts).toBe(11);
          await vi.advanceTimersByTimeAsync(10 * 60_000);

          expect(attempts).toBe(11);
          expect(h.hosts).toHaveLength(0);
          expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'error', restartable: true });
        } finally {
          h.manager.dispose();
        }
      },
    );

    test('each wait is spread around its step, so a first retry can come after 0.8 s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness({ random: () => 0 });
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await failsToStart(h, 0, 'locked');
        await vi.advanceTimersByTimeAsync(799);
        expect(h.hosts).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.hosts).toHaveLength(2);
      } finally {
        await shutDown(h);
      }
    });

    test('a state directory that cannot be derived is tried again after 1 s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      let calls = 0;
      const h = makeHarness({
        custodyState: async () => 'present',
        stateDirFor: async (_brainUrl, folder) => {
          calls += 1;
          if (calls === 1) throw new Error('EACCES: permission denied');
          return `/state/${encodeURIComponent(folder)}`;
        },
      });
      h.bindings.push({
        projectUrl: URL_A,
        folder: '/Users/me/Documents/Notes',
        principalId: PRINCIPAL_A,
      });
      try {
        await h.manager.resumeForBrain(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'error', startRetry: 'waiting' });
        expect(h.hosts).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.hosts).toHaveLength(1);
      } finally {
        await shutDown(h);
      }
    });

    test('a recovered start gives a later unexpected error its full ten tries', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 10; index += 1) {
          await failsToStart(h, index, 'startup');
          await vi.advanceTimersByTimeAsync(60_000);
        }
        settle(h.hosts[10] as FakeHost);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
        h.hosts[10]?.exit(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(12);

        await failsToStart(h, 11, 'startup');
        expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
      } finally {
        await shutDown(h);
      }
    });

    function startRetrySequence(events: readonly CloudFolderStateEvent[]): unknown[] {
      return events
        .map((event) => event.state?.startRetry)
        .filter((value, index, all) => index === 0 || value !== all[index - 1]);
    }

    test('Retry now on a waiting folder reports the attempt as starting until the host answers, then no retry', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await failsToStart(h, 0, 'locked');
        expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
        const from = h.events.length;

        await h.manager.retryFolder(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(2);
        expect(h.manager.getState(URL_A)).toMatchObject({
          phase: 'starting',
          startRetry: 'starting',
          restartable: false,
        });
        settle(h.hosts[1] as FakeHost);
        await vi.advanceTimersByTimeAsync(0);

        expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', startRetry: null });
        expect(startRetrySequence(h.events.slice(from))).toEqual(['starting', null]);
      } finally {
        await shutDown(h);
      }
    });

    test('Retry now pressed before the failed host exits reports the attempt as starting until the next host answers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        const failed = h.hosts[0] as FakeHost;
        failed.send({ type: 'error', message: 'could not start: locked', kind: 'locked' });
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
        const from = h.events.length;

        const retrying = h.manager.retryFolder(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.getState(URL_A)?.startRetry).toBe('starting');
        failed.exit(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(2);
        expect(h.manager.getState(URL_A)?.startRetry).toBe('starting');
        settle(h.hosts[1] as FakeHost);
        await retrying;

        expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', startRetry: null });
        expect(startRetrySequence(h.events.slice(from))).toEqual(['starting', null]);
      } finally {
        await shutDown(h);
      }
    });

    test('Retry now on a waiting folder that is still held reports waiting again and tries after 1 s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await failsToStart(h, 0, 'locked');
        await vi.advanceTimersByTimeAsync(500);
        const from = h.events.length;

        await h.manager.retryFolder(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        await failsToStart(h, 1, 'locked');

        expect(startRetrySequence(h.events.slice(from))).toEqual(['starting', 'waiting']);
        await vi.advanceTimersByTimeAsync(999);
        expect(h.hosts).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.hosts).toHaveLength(3);
      } finally {
        await shutDown(h);
      }
    });

    test.for(['missing sync state', 'lost credential'] as const)(
      'Retry now that is refused for a %s before a host is forked reports no retry in progress',
      async (cause) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => vi.useRealTimers());
        let custody: CustodyState = 'present';
        const h = makeHarness({ custodyState: async () => custody });
        h.bindings.push({
          projectUrl: URL_A,
          folder: '/Users/me/Documents/Notes',
          principalId: PRINCIPAL_A,
        });
        await h.manager.resumeForBrain(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        try {
          await failsToStart(h, 0, 'locked');
          const from = h.events.length;
          if (cause === 'missing sync state') custody = 'absent';
          else h.credential.value = null;

          await h.manager.retryFolder(URL_A);
          await vi.advanceTimersByTimeAsync(0);

          expect(h.hosts).toHaveLength(1);
          expect(h.manager.getState(URL_A)?.startRetry).toBeNull();
          const emitted = h.events.slice(from).map((event) => event.state?.startRetry);
          expect(emitted.length).toBeGreaterThan(0);
          expect(emitted.every((value) => value === null)).toBe(true);
        } finally {
          await shutDown(h);
        }
      },
    );

    test.for(['missing sync state', 'lost credential at start', 'sign-out'] as const)(
      'a retry wait that ends on a %s emits no snapshot that still offers a restart or a retry',
      async (cause) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => vi.useRealTimers());
        let custody: CustodyState = 'present';
        const h = makeHarness({ custodyState: async () => custody });
        h.bindings.push({
          projectUrl: URL_A,
          folder: '/Users/me/Documents/Notes',
          principalId: PRINCIPAL_A,
        });
        await h.manager.resumeForBrain(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        try {
          await failsToStart(h, 0, 'locked');
          expect(h.manager.getState(URL_A)?.startRetry).toBe('waiting');
          const from = h.events.length;

          if (cause === 'missing sync state') custody = 'absent';
          else h.credential.value = null;
          if (cause === 'sign-out') h.authListeners[0]?.(authState('idle'));
          await vi.advanceTimersByTimeAsync(1_000);

          const emitted = h.events.slice(from).map((event) => event.state);
          expect(emitted.length).toBeGreaterThan(0);
          for (const state of emitted)
            expect(state).toMatchObject({ startRetry: null, restartable: false });
        } finally {
          await shutDown(h);
        }
      },
    );

    test('running out of the ten tries logs one give-up record with the brain, the failure and the tries', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const errors: { context: Record<string, unknown>; message: string }[] = [];
      const h = makeHarness({
        logger: {
          info: () => {},
          warn: () => {},
          error: (context, message) => errors.push({ context, message }),
        },
      });
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        for (let index = 0; index < 10; index += 1) {
          await failsToStart(h, index, 'startup');
          await vi.advanceTimersByTimeAsync(60_000);
        }
        expect(errors).toEqual([]);
        await failsToStart(h, 10, 'startup');

        expect(errors).toEqual([
          {
            context: {
              brainId: '11111111-1111-4111-8111-111111111111',
              failure: 'startup',
              pauseReason: null,
              tries: 10,
            },
            message:
              'cloud folder could not start after its limited retries; giving up until a restart',
          },
        ]);
      } finally {
        await shutDown(h);
      }
    });

    test('a folder that stops wanting a host while its retry waits reports no retry, whether stopped or signed out', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      for (const stop of ['stop', 'sign-out'] as const) {
        const h = makeHarness();
        await h.manager.bind(URL_A, 'w');
        await vi.advanceTimersByTimeAsync(0);
        await failsToStart(h, 0, 'locked');
        expect(h.events.at(-1)?.state?.startRetry).toBe('waiting');
        if (stop === 'stop') await h.manager.stopAll();
        else await h.manager.pauseForSignOut(URL_A);
        await vi.advanceTimersByTimeAsync(0);

        expect(h.events.at(-1)?.state?.startRetry).toBeNull();
        expect(h.manager.getState(URL_A)?.startRetry).toBeNull();
        h.manager.dispose();
      }
    });

    test('a retryable report whose host exits after the folder was signed out reports no retry', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        h.hosts[0]?.send({ type: 'error', message: 'already bound', kind: 'locked' });
        const parking = h.manager.pauseForSignOut(URL_A);
        await vi.advanceTimersByTimeAsync(0);
        h.hosts[0]?.exit(1);
        await parking;
        await vi.advanceTimersByTimeAsync(0);

        expect(h.events.at(-1)?.state?.startRetry).toBeNull();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(h.hosts).toHaveLength(1);
      } finally {
        await shutDown(h);
      }
    });

    test('a host that cannot be forked is forked again after 1 s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const started: FakeHost[] = [];
      let forks = 0;
      const h = makeHarness({
        forkHost: () => {
          forks += 1;
          if (forks === 1) throw new Error('spawn EAGAIN');
          const host = new FakeHost();
          started.push(host);
          return host;
        },
      });
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        expect(forks).toBe(1);
        expect(h.manager.getState(URL_A)).toMatchObject({
          phase: 'error',
          lastError: 'spawn EAGAIN',
          startRetry: 'waiting',
        });
        await vi.advanceTimersByTimeAsync(999);
        expect(started).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(started).toHaveLength(1);
      } finally {
        const stopped = h.manager.stopAll();
        for (const owned of started) owned.exit();
        await stopped;
        h.manager.dispose();
      }
    });

    test('a failed host that exits after Retry now while a turn-off unwants the folder leaves no retry in progress', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      let blockRetire = false;
      const { promise: retireGate, reject: failRetire } = Promise.withResolvers<never>();
      const h = makeHarness({
        stateDirFor: async (_brainUrl, folder) => {
          if (blockRetire) return await retireGate;
          return `/state/${encodeURIComponent(folder)}`;
        },
      });
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        const failed = h.hosts[0] as FakeHost;
        failed.send({ type: 'error', message: 'could not start: locked', kind: 'locked' });
        await vi.advanceTimersByTimeAsync(0);
        const retrying = h.manager.retryFolder(URL_A).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.getState(URL_A)?.startRetry).toBe('starting');
        blockRetire = true;
        const unbinding = h.manager.unbind(URL_A).then(
          () => null,
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(0);

        failed.exit(1);
        await vi.advanceTimersByTimeAsync(0);

        expect(h.manager.getState(URL_A)?.startRetry).toBeNull();
        blockRetire = false;
        failRetire(new Error('the state directory is gone'));
        await unbinding;
        await retrying;
      } finally {
        await shutDown(h);
      }
    });

    test('a retry whose timer fires while a failed turn-off briefly unwants the folder is armed again once the folder is wanted again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      let blockRetire = false;
      const { promise: retireGate, reject: failRetire } = Promise.withResolvers<never>();
      const h = makeHarness({
        stateDirFor: async (_brainUrl, folder) => {
          if (blockRetire) return await retireGate;
          return `/state/${encodeURIComponent(folder)}`;
        },
      });
      await h.manager.bind(URL_A, 'w');
      await vi.advanceTimersByTimeAsync(0);
      try {
        await failsToStart(h, 0, 'locked');
        blockRetire = true;
        const unbinding = h.manager.unbind(URL_A).then(
          () => null,
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.hosts).toHaveLength(1);
        expect(h.manager.getState(URL_A)?.startRetry).toBeNull();
        expect(h.events.at(-1)?.state?.startRetry).toBeNull();
        blockRetire = false;
        failRetire(new Error('the state directory is gone'));
        expect(await unbinding).toMatchObject({ message: 'the state directory is gone' });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.hosts).toHaveLength(2);
      } finally {
        await shutDown(h);
      }
    });
  });

  describe('when Restart folder sync is offered', () => {
    test('a running host that reports a missing folder or too many documents offers no restart', async () => {
      for (const message of ['folder-missing', 'resident-limit']) {
        const h = makeHarness();
        const host = await bindAndSettle(h);
        host.send({ type: 'event', event: { kind: 'error', message, documentPath: null } });
        expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', restartable: false });
      }
    });

    test('a missing folder held by the safety gate offers no restart', async () => {
      const h = makeHarness();
      const host = await bindAndSettle(h);
      host.send({
        type: 'event',
        event: {
          kind: 'safety',
          bindingId: 'binding-1',
          phase: 'paused',
          generation: 4,
          holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
          rescanRequired: true,
        },
      });
      expect(h.manager.getState(URL_A)).toMatchObject({
        pauseReason: 'folder-missing',
        restartable: false,
      });
    });

    test('a folder that was missing at start or crashed twice offers a restart; a sign-in or update pause does not', async () => {
      const missing = makeHarness();
      await missing.manager.bind(URL_A, 'w');
      missing.hosts[0]?.send({ type: 'error', message: 'gone', kind: 'folder-missing' });
      missing.hosts[0]?.exit(1);
      await vi.waitFor(() => expect(missing.manager.getState(URL_A)?.restartable).toBe(true));

      const crashed = makeHarness();
      await bindAndSettle(crashed);
      crashed.hosts[0]?.exit(1);
      const second = await startedHost(crashed, 1);
      second.exit(1);
      await vi.waitFor(() =>
        expect(crashed.manager.getState(URL_A)).toMatchObject({
          pauseReason: 'crashed',
          restartable: true,
        }),
      );

      for (const kind of ['auth', 'host-too-old'] as const) {
        const h = makeHarness();
        await h.manager.bind(URL_A, 'w');
        h.hosts[0]?.send({ type: 'error', message: kind, kind });
        h.hosts[0]?.exit(1);
        await vi.waitFor(() =>
          expect(h.manager.getState(URL_A)).toMatchObject({
            pauseReason: kind,
            restartable: false,
          }),
        );
      }
    });
  });

  test('a missing folder pauses on folder-missing', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'gone', kind: 'folder-missing' });

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'folder-missing',
    });
  });

  test('a sync database from a newer build pauses on host-too-old', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'custody too new', kind: 'host-too-old' });

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'host-too-old',
    });
  });

  test.each([
    ['state-outdated', 'sync-state-outdated'],
    ['state-damaged', 'sync-state-damaged'],
  ] as const)(
    'sync records refused as %s pause the folder with the backup, until sync starts',
    async (kind, pauseReason) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness();
      await h.manager.bind(URL_A, 'w');
      const syncStateBackup = '/home/me/.openknowledge/backups/ws-1/1';
      h.hosts[0]?.send({ type: 'error', message: 'refused', kind, syncStateBackup });
      h.hosts[0]?.exit(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(h.hosts).toHaveLength(1);
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        pauseReason,
        syncStateBackup,
        lastError: null,
        restartable: false,
      });

      await h.manager.resumeForBrain(URL_A);
      expect(h.hosts).toHaveLength(2);
      expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'starting', pauseReason: null });
      expect(h.manager.getState(URL_A)).not.toHaveProperty('syncStateBackup');
    },
  );

  test('an unclassified startup failure is an error with the message kept', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'sqlite would not open', kind: 'startup' });

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'error',
      lastError: 'sqlite would not open',
    });
  });

  test('a first unexpected exit restarts the host once', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    h.hosts[0]?.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    expect(h.manager.getState(URL_A)?.phase).toBe('starting');
  });

  test('a second crash inside the window pauses as crashed rather than restarting', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    h.hosts[0]?.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no restarted host');
    settle(restarted);
    restarted.exit(1);
    await Promise.resolve();

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'crashed',
      lastError: null,
    });
    expect(h.hosts).toHaveLength(2);
  });

  test('a crashed folder keeps the automatic recovery its host announced, so it never looks like an outdated host', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    h.hosts[0]?.send({
      type: 'event',
      event: { kind: 'recovery-capability', capability: 'supported' },
    });

    h.hosts[0]?.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no restarted host');
    settle(restarted);
    restarted.exit(1);
    await Promise.resolve();

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'crashed',
      automaticRecovery: 'supported',
    });
  });

  test('a host that fails before announcing automatic recovery reports it as unknown rather than absent', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'sqlite would not open', kind: 'startup' });
    h.hosts[0]?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'error',
      automaticRecovery: 'unknown',
    });
  });

  test('the error phase stays reserved for a startup failure, and the failed host is not started again at once', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'sqlite would not open', kind: 'startup' });
    h.hosts[0]?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'error',
      lastError: 'sqlite would not open',
    });
    expect(h.hosts).toHaveLength(1);
  });

  test('pending, stuck, unseen and reachability do not survive a host restart', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: { kind: 'incoming', remaining: 2 } });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 3 });
    host.send({ type: 'event', event: stuckEvent({ documentPath: 'b', relPath: 'b.md' }) });
    host.send({ type: 'event', event: { kind: 'reachability', reachable: false, detail: null } });
    host.send({
      type: 'event',
      event: { kind: 'notice', reason: 'delete-lost-to-edit', doc: 'c.md', detail: null },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ pending: 1, unseen: 1, reachable: false });
    expect(h.manager.getState(URL_A)?.stuck).toHaveLength(1);

    host.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));

    expect(h.manager.getState(URL_A)).toMatchObject({
      pending: 0,
      stuck: [],
      unseen: 0,
      reachable: true,
    });
    expect(h.manager.getState(URL_A)?.activity.length).toBeGreaterThan(0);
    expect(h.manager.getState(URL_A)?.activity.every((row) => !row.unseen)).toBe(true);
  });

  test('pending and stuck do not survive a resume', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });
    host.send({ type: 'event', event: stuckEvent({ documentPath: 'b', relPath: 'b.md' }) });

    await h.manager.unbind(URL_A);
    await h.manager.bind(URL_A, 'w');

    expect(h.manager.getState(URL_A)).toMatchObject({ pending: 0, stuck: [] });
  });

  test('crashes spaced past the restart window are each treated as the first', async () => {
    let clock = 0;
    const h = makeHarness({
      now: () => {
        clock += 1;
        return clock;
      },
    });
    await bindAndSettle(h);

    h.hosts[0]?.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    clock += CRASH_WINDOW_MS * 2;
    h.hosts[1]?.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(3));

    expect(h.manager.getState(URL_A)?.phase).toBe('starting');
  });

  test('a message from a replaced host is ignored', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    const original = h.hosts[0];
    if (original === undefined) throw new Error('no host');

    original.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    original.send({ type: 'error', message: 'late news', kind: 'startup' });
    original.exit(1);
    await Promise.resolve();

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'starting', lastError: null });
    expect(h.hosts).toHaveLength(2);
  });
});

describe('credential lifecycle', () => {
  test('a new credential is pushed to a live host', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    h.credential.value = { mode: 'bearer', accessToken: 'fresh', expiresAt: 0 };

    h.authListeners[0]?.(authState('authenticated'));
    await Promise.resolve();

    expect(host.received).toContainEqual({
      type: 'credential',
      headers: { Authorization: 'Bearer fresh' },
      principalId: PRINCIPAL_A,
    });
  });

  test('signing out stops the host, keeps the binding, and pauses on signed-out', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    h.credential.value = null;

    h.authListeners[0]?.(authState('idle'));
    await vi.waitFor(() =>
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        pauseReason: 'signed-out',
      }),
    );

    await vi.waitFor(() =>
      expect(host.received).toContainEqual({ type: 'shutdown', oweEnds: true }),
    );
    expect(h.bindings).toHaveLength(1);
  });

  test('pauseForSignOut parks the binding before any revocation runs', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    await h.manager.pauseForSignOut(URL_A);

    expect(host.received).toContainEqual({ type: 'shutdown', oweEnds: true });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'signed-out',
    });
    expect(h.bindings).toHaveLength(1);
  });

  test('pauseForSignOut on an unbound brain is a no-op', async () => {
    const h = makeHarness();
    await expect(h.manager.pauseForSignOut(URL_A)).resolves.toBeUndefined();
  });

  test('signing back in after a sign-out restarts the host', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    h.credential.value = null;
    h.authListeners[0]?.(authState('idle'));
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.pauseReason).toBe('signed-out'));

    h.credential.value = SESSION;
    h.authListeners[0]?.(authState('authenticated'));
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'starting', pauseReason: null });
  });

  test('re-authenticating after an auth pause resumes the live host without a refork', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: { kind: 'auth-error', message: 'expired' } });

    h.authListeners[0]?.(authState('authenticated'));
    await vi.waitFor(() =>
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'up-to-date',
        pauseReason: null,
      }),
    );

    expect(h.hosts).toHaveLength(1);
    expect(host.received).toContainEqual({
      type: 'credential',
      headers: { Cookie: 'ok_session=tok' },
      principalId: PRINCIPAL_A,
    });
  });

  test('a credential renewed while the host is being prepared is the one that ships', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let derivations = 0;
    const h = makeHarness({
      stateDirFor: async (_brainUrl, folder) => {
        derivations += 1;
        if (derivations > 1) await gate;
        return `/state/${encodeURIComponent(folder)}`;
      },
    });

    const binding = h.manager.bind(URL_A, 'w');
    await vi.waitFor(() => expect(h.bindings).toHaveLength(1));
    h.credential.value = { mode: 'bearer', accessToken: 'renewed', expiresAt: 0 };
    release();
    await binding;

    expect(h.hosts[0]?.lastInit?.headers).toEqual({ Authorization: 'Bearer renewed' });
  });

  test('a credential lost while the host is being prepared pauses on auth without forking', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let derivations = 0;
    const h = makeHarness({
      stateDirFor: async (_brainUrl, folder) => {
        derivations += 1;
        if (derivations > 1) await gate;
        return `/state/${encodeURIComponent(folder)}`;
      },
    });

    const binding = h.manager.bind(URL_A, 'w');
    await vi.waitFor(() => expect(h.bindings).toHaveLength(1));
    h.credential.value = null;
    release();
    await binding;

    expect(h.hosts).toHaveLength(0);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'auth' });
  });

  test('a locked folder stays paused through a credential renewal', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'already bound', kind: 'locked' });
    h.hosts[0]?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    h.authListeners[0]?.(authState('authenticated'));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'locked',
    });
    expect(h.hosts).toHaveLength(1);
  });

  test('a startup failure is not cleared by a credential renewal', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'sqlite would not open', kind: 'startup' });
    h.hosts[0]?.exit(1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    h.authListeners[0]?.(authState('authenticated'));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'error',
      lastError: 'sqlite would not open',
    });
    expect(h.hosts).toHaveLength(1);
  });

  test('auth changes for another brain are ignored', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    h.authListeners[0]?.({ ...authState('idle'), projectUrl: 'https://other/projects/z' });
    await Promise.resolve();

    expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
  });
});

describe('folders belong to the account that bound them', () => {
  const SWITCH_HANDOFF: UploadNowHandoff = {
    relPath: 'shot.png',
    sha256: 'a'.repeat(64),
    size: 1,
    mtimeMs: 1,
    inode: '1',
    pagePath: null,
  };
  const BOB_CREDENTIAL: CloudCredential = { mode: 'bearer', accessToken: 'bob', expiresAt: 0 };
  const BOB_HEADERS = { Authorization: 'Bearer bob' };

  function signOut(h: Harness): void {
    h.credential.value = null;
    h.authListeners[0]?.(authState('idle'));
  }

  function signInAs(h: Harness, principalId: string, credential: CloudCredential): void {
    h.principal.value = principalId;
    h.credential.value = credential;
    h.authListeners[0]?.({
      ...authState('authenticated'),
      collaboration: { revision: 2, principalId, availability: 'available' },
    });
  }

  function pushedHeaders(hosts: readonly FakeHost[]): unknown[] {
    return hosts.flatMap((host) =>
      host.received.flatMap((message) =>
        message.type === 'credential'
          ? [message.headers]
          : message.type === 'init'
            ? [message.headers]
            : [],
      ),
    );
  }

  test.for(['before-pending', 'after-refusal'] as const)(
    'same-account authentication survives a held sign-out, renewed %s',
    async (renewed) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness({ shutdownTimeoutMs: 100 });
      const host = await bindAndSettle(h);
      try {
        signOut(h);
        await vi.advanceTimersByTimeAsync(0);
        if (renewed === 'before-pending') signInAs(h, PRINCIPAL_A, SESSION);
        host.send({ type: 'shutdown-pending' });
        await vi.advanceTimersByTimeAsync(101);
        expect(host.killed).toBe(false);
        if (renewed === 'after-refusal') signInAs(h, PRINCIPAL_A, SESSION);
        await vi.advanceTimersByTimeAsync(0);
        host.send({ type: 'shutdown-settled' });
        host.exit();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(2);
        expect(h.hosts[1]?.lastInit).toMatchObject({ principalId: PRINCIPAL_A });
        expect(h.bindings).toHaveLength(1);
      } finally {
        const stopped = h.manager.stopAll();
        for (const owned of h.hosts) owned.exit();
        await stopped;
        h.manager.dispose();
      }
    },
  );

  test.for(['principal-b', PRINCIPAL_A])(
    'account switching after a held stop selects the latest account, %s',
    async (latest) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness({ shutdownTimeoutMs: 100, custodyState: async () => 'present' });
      const host = await bindAndSettle(h);
      h.bindings.push({
        projectUrl: URL_A,
        folder: '/Users/bob/Notes',
        principalId: 'principal-b',
      });
      try {
        signInAs(h, 'principal-b', BOB_CREDENTIAL);
        await vi.advanceTimersByTimeAsync(0);
        host.send({ type: 'shutdown-pending' });
        await vi.advanceTimersByTimeAsync(101);
        if (latest === PRINCIPAL_A) signInAs(h, PRINCIPAL_A, SESSION);
        await vi.advanceTimersByTimeAsync(0);
        host.send({ type: 'shutdown-settled' });
        host.exit();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(2);
        expect(h.hosts[1]?.lastInit).toMatchObject({
          principalId: latest,
          folder: latest === PRINCIPAL_A ? NOTES_ROOT.folder : '/Users/bob/Notes',
        });
        expect(pushedHeaders([host])).not.toContainEqual(BOB_HEADERS);
        expect(h.bindings).toHaveLength(2);
      } finally {
        const stopped = h.manager.stopAll();
        for (const owned of h.hosts) owned.exit();
        await stopped;
        h.manager.dispose();
      }
    },
  );

  test.for(['running', 'stopped', 'newer-stop', 'stop-between-unbinds'] as const)(
    'refused duplicate unbind preserves the prior intent, %s',
    async (intent) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness({ shutdownTimeoutMs: 100 });
      const host = await bindAndSettle(h);
      const outcome = (promise: Promise<void>) =>
        promise.then(
          () => null,
          (error: unknown) => error,
        );
      try {
        if (intent === 'stopped') {
          const stopping = outcome(h.manager.stopAll());
          await vi.advanceTimersByTimeAsync(0);
          host.send({ type: 'shutdown-pending' });
          await vi.advanceTimersByTimeAsync(101);
          expect(await stopping).toMatchObject({ name: 'FolderShutdownHeldError' });
        }
        const first = outcome(h.manager.unbind(URL_A));
        let newer = intent === 'stop-between-unbinds' ? outcome(h.manager.stopAll()) : null;
        const second = outcome(h.manager.unbind(URL_A));
        await vi.advanceTimersByTimeAsync(0);
        host.send({ type: 'shutdown-pending' });
        if (intent === 'newer-stop') newer = outcome(h.manager.stopAll());
        await vi.advanceTimersByTimeAsync(500);
        expect(await first).toMatchObject({ name: 'FolderShutdownHeldError' });
        expect(await second).toMatchObject({ name: 'FolderShutdownHeldError' });
        if (newer !== null) expect(await newer).toMatchObject({ name: 'FolderShutdownHeldError' });
        expect(h.bindings).toHaveLength(1);
        host.send({ type: 'shutdown-settled' });
        host.exit();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.hosts).toHaveLength(intent === 'running' ? 2 : 1);
      } finally {
        const stopped = h.manager.stopAll();
        for (const owned of h.hosts) owned.exit();
        await stopped;
        h.manager.dispose();
      }
    },
  );

  test('a held rejected-credential stop still requests renewal and resumes after recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100 });
    const host = await bindAndSettle(h);
    try {
      host.send({ type: 'credential-rejected', message: 'Synthetic expired credential' });
      await vi.advanceTimersByTimeAsync(0);
      host.send({ type: 'shutdown-pending' });
      await vi.advanceTimersByTimeAsync(101);
      expect(h.rejectedCredentials).toEqual([URL_A]);
      signInAs(h, PRINCIPAL_A, SESSION);
      await vi.advanceTimersByTimeAsync(0);
      host.send({ type: 'shutdown-settled' });
      host.exit();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.hosts).toHaveLength(2);
    } finally {
      const stopped = h.manager.stopAll();
      for (const owned of h.hosts) owned.exit();
      await stopped;
      h.manager.dispose();
    }
  });

  test('a newer Stop cancels an account switch waiting for recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100, custodyState: async () => 'present' });
    const host = await bindAndSettle(h);
    h.bindings.push({ projectUrl: URL_A, folder: '/Users/bob/Notes', principalId: 'principal-b' });
    try {
      signInAs(h, 'principal-b', BOB_CREDENTIAL);
      await vi.advanceTimersByTimeAsync(0);
      host.send({ type: 'shutdown-pending' });
      await vi.advanceTimersByTimeAsync(101);
      const stopping = h.manager.stopAll().then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(101);
      expect(await stopping).toMatchObject({ name: 'FolderShutdownHeldError' });
      host.send({ type: 'shutdown-settled' });
      host.exit();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.hosts).toHaveLength(1);
      expect(h.bindings).toHaveLength(2);
      expect(pushedHeaders([host])).not.toContainEqual(BOB_HEADERS);
    } finally {
      const stopped = h.manager.stopAll();
      for (const owned of h.hosts) owned.exit();
      await stopped;
      h.manager.dispose();
    }
  });

  test('unbind during an account switch still stops the previous account host before forgetting a binding', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100, custodyState: async () => 'present' });
    const host = await bindAndSettle(h);
    h.bindings.push({ projectUrl: URL_A, folder: '/Users/bob/Notes', principalId: 'principal-b' });
    try {
      signInAs(h, 'principal-b', BOB_CREDENTIAL);
      const unbinding = h.manager.unbind(URL_A).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(host.received).toContainEqual({ type: 'shutdown' });
      host.send({ type: 'shutdown-pending' });
      await vi.advanceTimersByTimeAsync(101);
      expect(await unbinding).toMatchObject({ name: 'FolderShutdownHeldError' });
      expect(h.bindings).toHaveLength(2);
      expect(host.killed).toBe(false);
      expect(pushedHeaders([host])).not.toContainEqual(BOB_HEADERS);
    } finally {
      const stopped = h.manager.stopAll();
      for (const owned of h.hosts) owned.exit();
      await stopped;
      h.manager.dispose();
    }
  });

  test('another account signing in leaves the folder of the first account stopped and shows the brain as not synced', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    signOut(h);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.pauseReason).toBe('signed-out'));

    signInAs(h, 'principal-b', BOB_CREDENTIAL);
    await vi.waitFor(() => expect(h.events.at(-1)).toEqual({ projectUrl: URL_A, state: null }));
    await h.manager.resumeForBrain(URL_A);

    expect(h.manager.getState(URL_A)).toBeNull();
    expect(h.hosts).toHaveLength(1);
    expect(pushedHeaders(h.hosts)).not.toContainEqual(BOB_HEADERS);
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
    ]);
  });

  test("setting aside the folder of the first account reports the second account's folder in its place without reporting the brain unbound", async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    await bindAndSettle(h);
    h.bindings.push({ projectUrl: URL_A, folder: '/Users/bob/Notes', principalId: 'principal-b' });
    signOut(h);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.pauseReason).toBe('signed-out'));
    const from = h.events.length;

    signInAs(h, 'principal-b', BOB_CREDENTIAL);
    await h.manager.resumeForBrain(URL_A);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.folder).toBe('/Users/bob/Notes'));

    const emitted = h.events.slice(from).map((event) => event.state?.folder ?? null);
    expect(emitted).toContain('/Users/bob/Notes');
    expect(emitted).not.toContain(null);
  });

  test('a running folder never receives the credential of another account', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    signInAs(h, 'principal-b', BOB_CREDENTIAL);
    await vi.waitFor(() =>
      expect(host.received).toContainEqual({ type: 'shutdown', oweEnds: true }),
    );

    expect(pushedHeaders(h.hosts)).not.toContainEqual(BOB_HEADERS);
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('a silent refresh to another account parks the running daemon, and neither the credential nor the principal of that account ever reaches it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    signInAs(h, 'principal-b', BOB_CREDENTIAL);
    await vi.waitFor(() =>
      expect(host.received).toContainEqual({ type: 'shutdown', oweEnds: true }),
    );

    const named = host.received.flatMap((message) =>
      message.type === 'init' || message.type === 'credential' ? [message.principalId] : [],
    );
    expect(named).toEqual([PRINCIPAL_A]);
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('opening the brain as another account starts nothing in the folder of the first account', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    h.principal.value = 'principal-b';
    h.credential.value = BOB_CREDENTIAL;

    await h.manager.resumeForBrain(URL_A);

    expect(h.hosts).toHaveLength(0);
    expect(h.manager.getState(URL_A)).toBeNull();
    expect(await h.manager.openFolder(URL_A)).toMatchObject({ ok: false });
  });

  test('the second account binds its own folder and the first account keeps its record', async () => {
    const h = makeHarness({ promptFolder: async () => '/Users/bob/Notes' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    h.principal.value = 'principal-b';
    h.credential.value = BOB_CREDENTIAL;

    expect(await h.manager.bind(URL_A, 'My Project')).toEqual({
      ok: true,
      folder: '/Users/bob/Notes',
    });

    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
      { projectUrl: URL_A, folder: '/Users/bob/Notes', principalId: 'principal-b' },
    ]);
    expect(h.hosts[0]?.lastInit).toMatchObject({
      folder: '/Users/bob/Notes',
      headers: BOB_HEADERS,
    });
    expect(h.manager.getState(URL_A)?.folder).toBe('/Users/bob/Notes');
  });

  test('binding a folder another account already keeps is refused', async () => {
    const h = makeHarness();
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    h.principal.value = 'principal-b';
    h.credential.value = BOB_CREDENTIAL;

    expect(await h.manager.bind(URL_A, 'My Project')).toEqual({
      ok: false,
      reason: 'already-bound',
      folder: NOTES_ROOT.folder,
      message: 'Another account on this computer already keeps a local folder there.',
    });
    expect(h.hosts).toHaveLength(0);
    expect(h.bindings).toHaveLength(1);
  });

  test('the first account signing back in picks up its own folder again', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({ projectUrl: URL_A, folder: '/Users/bob/Notes', principalId: 'principal-b' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    h.principal.value = 'principal-b';
    h.credential.value = BOB_CREDENTIAL;
    await h.manager.resumeForBrain(URL_A);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(1));
    expect(h.hosts[0]?.lastInit?.folder).toBe('/Users/bob/Notes');

    signOut(h);
    await vi.waitFor(() =>
      expect(h.hosts[0]?.received).toContainEqual({ type: 'shutdown', oweEnds: true }),
    );
    signInAs(h, PRINCIPAL_A, SESSION);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));

    expect(h.hosts[1]?.lastInit).toMatchObject({
      folder: '/Users/me/Documents/Notes',
      headers: { Cookie: 'ok_session=tok' },
    });
    expect(h.manager.getState(URL_A)?.folder).toBe('/Users/me/Documents/Notes');
    expect(pushedHeaders(h.hosts.slice(1))).not.toContainEqual(BOB_HEADERS);
  });

  test('an upload hand-off during an account switch reaches only the folder of the signed-in account', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({ projectUrl: URL_A, folder: '/Users/bob/Notes', principalId: 'principal-b' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    await h.manager.resumeForBrain(URL_A);
    const aliceHost = h.hosts[0];
    if (aliceHost === undefined) throw new Error('no host was forked');
    settle(aliceHost);
    h.principal.value = 'principal-b';
    h.credential.value = BOB_CREDENTIAL;

    expect(
      await h.manager.uploadNow(URL_A, SWITCH_HANDOFF, {
        kind: 'folder',
        folder: '/Users/bob/Notes',
      }),
    ).toBe('queued');

    expect(aliceHost.received.filter((m) => m.type === 'command')).toEqual([]);
    expect(aliceHost.received).toContainEqual({ type: 'shutdown', oweEnds: true });
    expect(h.hosts[1]).toBeUndefined();
    expect(h.manager.getState(URL_A)?.folder).toBe('/Users/bob/Notes');
  });

  test('an account switch while the folder picker is open saves no folder', async () => {
    let harness: Harness | null = null;
    const h = makeHarness({
      promptFolder: async () => {
        if (harness !== null) {
          harness.principal.value = 'principal-b';
          harness.credential.value = BOB_CREDENTIAL;
        }
        return '/Users/me/Documents/Notes';
      },
    });
    harness = h;

    expect(await h.manager.bind(URL_A, 'My Project')).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toHaveLength(0);
  });

  test('a folder bound before accounts were recorded belongs to the first account that resumes it', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({ projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: null });

    await h.manager.resumeForBrain(URL_A);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(1));
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
    ]);

    signOut(h);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.pauseReason).toBe('signed-out'));
    signInAs(h, 'principal-b', BOB_CREDENTIAL);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)).toBeNull());
    expect(h.hosts).toHaveLength(1);
  });
});

describe('lifecycle serialization', () => {
  test('an unbind that lands mid-start never leaves a stray host behind', async () => {
    const { promise: gate, resolve: releaseStateDir } = Promise.withResolvers<void>();
    let derivations = 0;
    const h = makeHarness({
      stateDirFor: async (_brainUrl, folder) => {
        derivations += 1;
        if (derivations > 1) await gate;
        return `/state/${encodeURIComponent(folder)}`;
      },
    });

    const binding = h.manager.bind(URL_A, 'w');
    await vi.waitFor(() => expect(h.bindings).toHaveLength(1));
    const unbinding = h.manager.unbind(URL_A);
    releaseStateDir();
    await binding;
    await unbinding;

    expect(h.hosts).toHaveLength(0);
    expect(h.bindings).toHaveLength(0);
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('two resumes in flight fork exactly one host', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    await Promise.all([h.manager.resumeForBrain(URL_A), h.manager.resumeForBrain(URL_A)]);

    expect(h.hosts).toHaveLength(1);
  });
});

describe('resume, unbind, open and quit', () => {
  test('an older subfolder binding resolves and saves the marked parent policy root', async () => {
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-binding-policy-')));
    onTestFinished(() => rmSync(brainDir, { recursive: true, force: true }));
    const folder = join(brainDir, 'docs');
    mkdirSync(folder);
    mkdirSync(join(brainDir, '.openknowledge'));
    writeFileSync(join(brainDir, '.openknowledge', 'config.yml'), 'version: 1\n');
    writeFileSync(join(brainDir, '.gitignore'), '/docs/private.md\n');
    const h = makeHarness({
      custodyState: async () => 'present',
    });
    onTestFinished(() => h.manager.dispose());
    h.bindings.push({ projectUrl: URL_A, folder, principalId: PRINCIPAL_A });

    await h.manager.resumeForBrain(URL_A);

    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder, projectDir: brainDir, principalId: PRINCIPAL_A },
    ]);
    expect(h.hosts[0]?.lastInit).toMatchObject({ folder, projectDir: brainDir });
    const filter = createContentFilter({
      projectDir: brainDir,
      contentDir: folder,
      includeGitExcludes: false,
    });
    expect(filter.isExcluded('control.md')).toBe(false);
    expect(filter.isExcluded('private.md')).toBe(true);
  });

  test('a failed root migration save refuses startup with bounded storage guidance', async () => {
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-binding-save-')));
    onTestFinished(() => rmSync(brainDir, { recursive: true, force: true }));
    const folder = join(brainDir, 'docs');
    mkdirSync(folder);
    mkdirSync(join(brainDir, '.openknowledge'));
    writeFileSync(join(brainDir, '.openknowledge', 'config.yml'), 'version: 1\n');
    const stateFile = join(brainDir, 'SYNTHETIC_PRIVATE_BINDING_STATE');
    symlinkSync('SYNTHETIC_PRIVATE_BINDING_STATE', stateFile);
    const errors: unknown[] = [];
    const h = makeHarness({
      custodyState: async () => 'present',
      persistBinding: (binding) => writeFileSync(stateFile, JSON.stringify(binding)),
      logger: {
        info: () => {},
        warn: () => {},
        error: (context, message) => errors.push({ context, message }),
      },
    });
    onTestFinished(() => h.manager.dispose());
    const binding = { projectUrl: URL_A, folder, principalId: PRINCIPAL_A };
    h.bindings.push(binding);

    await h.manager.resumeForBrain(URL_A);

    expect(h.hosts).toHaveLength(0);
    expect(h.bindings).toEqual([binding]);
    expect(h.manager.getState(URL_A)?.lastError).toBe(
      'The folder sync settings could not be saved. Check available storage and permissions, then try again.',
    );
    expect(h.manager.getState(URL_A)).toMatchObject({ startRetry: 'waiting', restartable: false });
    expect(errors).toEqual([
      {
        context: {
          event: 'folder.binding-save-failed',
          brainId: '11111111-1111-4111-8111-111111111111',
          cause: 'ELOOP',
        },
        message: 'cloud folder settings could not be saved',
      },
    ]);
    expect(JSON.stringify(errors)).not.toContain(brainDir);
    expect(JSON.stringify(errors)).not.toContain(URL_A);
    expect(JSON.stringify(errors)).not.toContain('SYNTHETIC_PRIVATE_BINDING_STATE');
  });

  test('an unreadable parent marker refuses an older binding without logging its path', async () => {
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-binding-refusal-')));
    onTestFinished(() => rmSync(brainDir, { recursive: true, force: true }));
    const folder = join(brainDir, 'docs');
    mkdirSync(folder);
    mkdirSync(join(brainDir, '.openknowledge'));
    symlinkSync('config.yml', join(brainDir, '.openknowledge', 'config.yml'));
    const errors: unknown[] = [];
    const h = makeHarness({
      custodyState: async () => 'present',
      logger: {
        info: () => {},
        warn: () => {},
        error: (context, message) => errors.push({ context, message }),
      },
    });
    onTestFinished(() => h.manager.dispose());
    h.bindings.push({ projectUrl: URL_A, folder, principalId: PRINCIPAL_A });

    await h.manager.resumeForBrain(URL_A);

    expect(h.hosts).toHaveLength(0);
    expect(h.manager.getState(URL_A)?.lastError).toBe(
      'The brain root could not be checked. Restore access to the brain folder and try again.',
    );
    expect(h.manager.getState(URL_A)).toMatchObject({ startRetry: null, restartable: true });
    expect(errors).toEqual([
      {
        context: {
          event: 'folder.policy-root-unavailable',
          brainId: '11111111-1111-4111-8111-111111111111',
          reason: 'unreadable',
          cause: 'ELOOP',
        },
        message: 'cloud folder project policy root could not be resolved',
      },
    ]);
    expect(JSON.stringify(errors)).not.toContain(brainDir);
  });

  test('resume starts a host for a persisted binding', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    await h.manager.resumeForBrain(URL_A);

    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0]?.lastInit?.folder).toBe('/Users/me/Documents/Notes');
    expect(h.hosts[0]?.lastInit?.projectDir).toBe('/Users/me/Documents/Notes');
  });

  test('a binding whose sync state is gone never gets a host, through resume, retry or signing in again', async () => {
    const lost =
      'This folder has no saved sync state. In folder settings, choose Stop syncing, then Choose folder and pick an empty folder.';
    const custodyState = vi.fn(async (): Promise<CustodyState> => 'absent');
    const h = makeHarness({ custodyState });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    await h.manager.resumeForBrain(URL_A);
    expect(h.events.at(-1)).toMatchObject({
      projectUrl: URL_A,
      state: { phase: 'error', lastError: lost },
    });
    await h.manager.retryFolder(URL_A);
    await h.manager.pauseForSignOut(URL_A);
    h.authListeners[0]?.(authState('authenticated'));
    await vi.waitFor(() => expect(custodyState).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(h.events.at(-1)?.state).toMatchObject({ phase: 'error', lastError: lost }),
    );

    expect(custodyState).toHaveBeenCalledWith(URL_A, '/Users/me/Documents/Notes');
    expect(h.hosts).toHaveLength(0);
    expect(h.manager.getState(URL_A)).toMatchObject({ startRetry: null, restartable: false });
    expect(h.warnings).toContainEqual({
      context: { projectUrl: URL_A, custody: 'absent' },
      message: 'cloud folder sync state is missing',
    });
  });

  test('a sync state check that fails ends in the error phase with the failure logged, never a host', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const errors: { context: Record<string, unknown>; message: string }[] = [];
    const h = makeHarness({
      custodyState: async () => {
        throw new Error('Cannot find module @inkeep/openknowledge-daemon');
      },
      logger: {
        info: () => {},
        warn: () => {},
        error: (context, message) => errors.push({ context, message }),
      },
    });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    await h.manager.resumeForBrain(URL_A);

    expect(h.events.at(-1)).toMatchObject({
      projectUrl: URL_A,
      state: {
        phase: 'error',
        lastError: 'Cannot find module @inkeep/openknowledge-daemon',
      },
    });
    expect(errors).toEqual([
      {
        context: expect.objectContaining({ projectUrl: URL_A }),
        message: 'cloud folder sync state could not be checked',
      },
    ]);
    expect(h.hosts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.hosts).toHaveLength(0);
    h.manager.dispose();
  });

  test('resume on a brain with no binding does nothing', async () => {
    const h = makeHarness();
    await h.manager.resumeForBrain(URL_A);
    expect(h.hosts).toHaveLength(0);
  });

  test('resume with a live host re-pushes the credential instead of reforking', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    await h.manager.resumeForBrain(URL_A);

    expect(h.hosts).toHaveLength(1);
    expect(host.received.filter((m) => m.type === 'credential')).toHaveLength(1);
  });

  test('resume without a credential parks the binding as signed-out', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    h.credential.value = null;

    await h.manager.resumeForBrain(URL_A);

    expect(h.hosts).toHaveLength(0);
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'signed-out',
    });
  });

  test('unbind stops the host, forgets the binding and announces a null state', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    await h.manager.unbind(URL_A);

    expect(host.received).toContainEqual({ type: 'shutdown' });
    expect(h.bindings).toHaveLength(0);
    expect(h.manager.getState(URL_A)).toBeNull();
    expect(h.events.at(-1)).toEqual({ projectUrl: URL_A, state: null });
  });

  test('a host that exits only after an overdue unbind announced null leaves the brain unbound', async () => {
    const hosts: LateExitHost[] = [];
    const h = makeHarness({
      forkHost: () => {
        const host = new LateExitHost();
        hosts.push(host);
        return host;
      },
    });
    await h.manager.bind(URL_A, 'My Project');
    const host = hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    await h.manager.unbind(URL_A);
    expect(host.killed).toBe(true);
    expect(h.events.at(-1)).toEqual({ projectUrl: URL_A, state: null });

    host.exit(null);

    expect(h.events.at(-1)).toEqual({ projectUrl: URL_A, state: null });
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('openFolder opens the persisted folder and refuses when unbound', async () => {
    const openPath = vi.fn(async () => '');
    const h = makeHarness({ openPath });

    expect(await h.manager.openFolder(URL_A)).toEqual({ ok: false, reason: 'not-bound' });
    expect(openPath).not.toHaveBeenCalled();

    await bindAndSettle(h);
    expect(await h.manager.openFolder(URL_A)).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith('/Users/me/Documents/Notes');
  });

  test('openFolder refuses a bound path that is now a symlink', async () => {
    const openPath = vi.fn(async () => '');
    const h = makeHarness({ openPath, statKind: () => 'symlink' });
    await bindAndSettle(h);

    expect(await h.manager.openFolder(URL_A)).toEqual({ ok: false, reason: 'error' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('stopAll shuts every host down without forgetting the bindings', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    await h.manager.stopAll();

    expect(host.received).toContainEqual({ type: 'shutdown' });
    expect(h.bindings).toHaveLength(1);
  });

  test('an error the host posts while shutting down does not become a failure', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const parked = h.manager.pauseForSignOut(URL_A);
    host.send({ type: 'error', message: 'stop failed during shutdown-ipc: drain failed' });
    host.send({ type: 'stopped' });
    host.exit(1);
    await parked;

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'signed-out',
      lastError: null,
    });
  });

  test('a host retaining unsaved admission state is not killed by the shutdown timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100 });
    const host = await bindAndSettle(h);
    let completed = false;
    const stopping = h.manager.stopAll().then(
      () => {
        completed = true;
        return null;
      },
      (error: unknown) => {
        completed = true;
        return error;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(host.received).toContainEqual({ type: 'shutdown' });
    host.send({ type: 'shutdown-pending' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.killed).toBe(false);
    expect(completed).toBe(true);
    expect(await stopping).toMatchObject({ name: 'FolderShutdownHeldError' });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'error',
      lastError: expect.stringContaining('unsaved'),
    });
    const unbinding = h.manager.unbind(URL_A).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await unbinding).toMatchObject({ name: 'FolderShutdownHeldError' });
    expect(h.bindings).toHaveLength(1);
    expect(host.killed).toBe(false);
    host.send({ type: 'stopped' });
    host.exit();
    expect(h.bindings).toHaveLength(1);
  });

  test('a turn-off refused by unsaved retention rolls back retirement and can resume the same binding', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100 });
    const host = await bindAndSettle(h);
    const unbinding = h.manager.unbind(URL_A).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(0);
    host.send({ type: 'shutdown-pending' });
    await vi.advanceTimersByTimeAsync(101);
    expect(await unbinding).toMatchObject({ name: 'FolderShutdownHeldError' });
    expect(h.retired).toEqual([]);
    expect(h.bindings).toHaveLength(1);
    expect(h.disabledCustody).toEqual([]);
    expect(host.killed).toBe(false);
    await expect(h.manager.resumeForBrain(URL_A)).rejects.toMatchObject({
      name: 'FolderShutdownHeldError',
    });
    host.send({ type: 'shutdown-settled' });
    await vi.advanceTimersByTimeAsync(101);
    expect(h.hosts).toHaveLength(2);
    expect(h.bindings).toHaveLength(1);
    expect(h.retired).toEqual([]);
    const stopping = h.manager.stopAll();
    await vi.advanceTimersByTimeAsync(101);
    await stopping;
  });

  test('a host held by unsaved retention that then exits says unsaved edits may be lost and is not restarted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100 });
    const host = await bindAndSettle(h);
    const parking = h.manager.pauseForSignOut(URL_A).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(0);
    host.send({ type: 'shutdown-pending' });
    await vi.advanceTimersByTimeAsync(101);
    expect(await parking).toMatchObject({ name: 'FolderShutdownHeldError' });

    host.exit(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(lossNotices(h)).toEqual([{ unseen: true }]);
    expect(h.manager.getState(URL_A)?.unseen).toBe(1);
    expect(h.manager.getState(URL_A)?.lastError).toBeNull();
    expect(h.hosts).toHaveLength(1);
    expect(h.warnings.map((warning) => warning.message)).toContain(
      'cloud folder host exited while unsaved edits were held in memory',
    );
  });

  test('a held host that dies while the folder is still wanted leaves a loss notice that stays unseen through the restart and after the folder is healthy', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'shutdown-pending' });
    await expect(h.manager.retryFolder(URL_A)).rejects.toMatchObject({
      name: 'FolderShutdownHeldError',
    });

    host.exit(1);
    const restarted = await forkedHost(h, 1);
    expect(lossNotices(h)).toEqual([{ unseen: true }]);

    settle(restarted);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date'));
    expect(lossNotices(h)).toEqual([{ unseen: true }]);
    expect(h.manager.getState(URL_A)?.unseen).toBe(1);
  });

  test('a notice with no document right after the restart does not merge into the loss notice', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'shutdown-pending' });
    host.exit(1);
    const restarted = await forkedHost(h, 1);
    settle(restarted);
    restarted.send({
      type: 'event',
      event: { kind: 'notice', reason: 'asset-uploads-resumed', doc: null, detail: null },
    });

    expect(lossNotices(h)).toEqual([{ unseen: true }]);
    expect(
      h.manager
        .getState(URL_A)
        ?.activity.filter((row) => row.kind === 'info')
        .map((row) => row.reason),
    ).toEqual(['asset-uploads-resumed', 'unsaved-edits-may-be-lost']);
  });

  test('a busy restart cannot push an unseen loss notice out of the activity list', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'shutdown-pending' });
    host.exit(1);
    const restarted = await forkedHost(h, 1);
    settle(restarted);
    for (let index = 0; index < 80; index += 1) {
      restarted.send({
        type: 'event',
        event: { kind: 'materialized', documentPath: `doc-${index}`, relPath: `doc-${index}.md` },
      });
    }

    expect(lossNotices(h)).toEqual([{ unseen: true }]);
    expect(h.manager.getState(URL_A)?.activity).toHaveLength(50);
    expect(h.manager.getState(URL_A)?.unseen).toBe(1);
  });

  test('turning folder sync off for the folder takes the loss notice with it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'shutdown-pending' });
    host.exit(1);
    settle(await forkedHost(h, 1));
    expect(lossNotices(h)).toEqual([{ unseen: true }]);

    const unbinding = h.manager.unbind(URL_A);
    for (const owned of h.hosts) owned.exit();
    await unbinding;

    expect(h.manager.getState(URL_A)).toBeNull();
    expect(h.events.at(-1)?.state).toBeNull();
  });

  test('marking the folder seen leaves the loss notice unseen and kept past the activity cap until the person dismisses it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'shutdown-pending' });
    host.exit(1);
    const restarted = await forkedHost(h, 1);
    settle(restarted);

    await h.manager.markSeen(URL_A);
    for (let index = 0; index < 80; index += 1) {
      restarted.send({
        type: 'event',
        event: { kind: 'materialized', documentPath: `doc-${index}`, relPath: `doc-${index}.md` },
      });
    }
    await h.manager.markSeen(URL_A);

    expect(lossNotices(h)).toEqual([{ unseen: true }]);
    expect(h.manager.getState(URL_A)?.unseen).toBe(1);
    const notice = h.manager
      .getState(URL_A)
      ?.activity.find((row) => row.reason === 'unsaved-edits-may-be-lost');
    if (notice === undefined) throw new Error('the loss notice is missing');

    await h.manager.dismissActivity(URL_A, notice.id);

    expect(lossNotices(h)).toEqual([]);
    expect(h.manager.getState(URL_A)?.unseen).toBe(0);
    expect(h.events.at(-1)?.state?.activity.some((row) => row.id === notice.id)).toBe(false);
  });

  test('a storage error while unsaved retention holds a wanted host keeps the retention explanation in front', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'shutdown-pending' });
    host.send({ type: 'error', message: 'recovery storage could not be written' });

    expect(h.manager.getState(URL_A)?.lastError).toMatch(
      /^Cloud sync cannot stop while recovery storage is unavailable\..* recovery storage could not be written$/,
    );
  });

  test('a retirement rollback failure preserves the shutdown retention error and live binding', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100 });
    const host = await bindAndSettle(h);
    h.deps.retiredBindings.forget = () => {
      throw new Error('registry unavailable');
    };
    const unbinding = h.manager.unbind(URL_A).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(0);
    host.send({ type: 'shutdown-pending' });
    await vi.advanceTimersByTimeAsync(101);
    expect(await unbinding).toMatchObject({ name: 'FolderShutdownHeldError' });
    expect(h.bindings).toHaveLength(1);
    expect(h.retired).toHaveLength(1);
    expect(h.disabledCustody).toEqual([]);
    expect(host.killed).toBe(false);
    host.send({ type: 'stopped' });
    host.exit();
  });

  test('durable retention restores the ordinary shutdown deadline before later cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 100 });
    const host = await bindAndSettle(h);
    const stopping = h.manager.stopAll();
    await vi.advanceTimersByTimeAsync(0);
    host.send({ type: 'shutdown-pending' });
    await vi.advanceTimersByTimeAsync(50);
    host.send({ type: 'shutdown-settled' });
    await vi.advanceTimersByTimeAsync(51);
    expect(host.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(host.killed).toBe(true);
    await stopping;
  });

  test.for([false, true])(
    'late durable retention restores bounded shutdown after refusal, resume requested: %s',
    async (requestResume) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      const h = makeHarness({ shutdownTimeoutMs: 100 });
      const host = await bindAndSettle(h);
      const stopping = h.manager.stopAll().then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      host.send({ type: 'shutdown-pending' });
      await vi.advanceTimersByTimeAsync(101);
      expect(await stopping).toMatchObject({ name: 'FolderShutdownHeldError' });
      expect(host.killed).toBe(false);
      if (requestResume)
        await expect(h.manager.resumeForBrain(URL_A)).rejects.toMatchObject({
          name: 'FolderShutdownHeldError',
        });
      host.send({ type: 'shutdown-settled' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.manager.getState(URL_A).lastError).toBeNull();
      await vi.advanceTimersByTimeAsync(99);
      expect(host.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(host.killed).toBe(true);
      expect(h.hosts).toHaveLength(requestResume ? 2 : 1);
      expect(h.bindings).toHaveLength(1);
      const stopped = h.manager.stopAll();
      await vi.advanceTimersByTimeAsync(101);
      await stopped;
    },
  );

  test('shutdown preparation prevents a host fork after an asynchronous state-directory lookup', async () => {
    let mayStart = true;
    const h = makeHarness({ mayStartHost: () => mayStart });
    await bindAndSettle(h);
    await h.manager.stopAll();
    const entered = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<string>();
    onTestFinished(() => lookup.resolve('/state/synthetic'));
    h.deps.stateDirFor = async () => {
      entered.resolve();
      return lookup.promise;
    };
    const resumed = h.manager.resumeForBrain(URL_A);
    await entered.promise;
    mayStart = false;
    lookup.resolve('/state/synthetic');
    await resumed;
    expect(h.hosts).toHaveLength(1);
    mayStart = true;
    await h.manager.resumeForBrain(URL_A);
    expect(h.hosts).toHaveLength(2);
    await h.manager.stopAll();
  });

  test('a host that ignores shutdown is killed rather than blocking quit', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host');
    host.postMessage = () => {};

    await h.manager.stopAll();

    expect(host.killed).toBe(true);
  });
});

describe('changing the folder', () => {
  test('a new folder whose host cannot start is linked and reported as not started, not as folder sync being off', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.stopAll());
    await bindAndSettle(h);
    h.deps.promptFolder = async () => '/Users/me/Documents/Elsewhere';
    h.deps.forkHost = unforkable().forkHost;

    expect(await h.manager.change(URL_A, 'My Project')).toEqual({
      ok: false,
      reason: 'not-started',
      folder: '/Users/me/Documents/Elsewhere',
      message: 'spawn EAGAIN',
    });
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Elsewhere', principalId: PRINCIPAL_A },
    ]);
    expect(h.manager.getState(URL_A)).toMatchObject({
      folder: '/Users/me/Documents/Elsewhere',
      phase: 'error',
      startRetry: 'waiting',
    });
  });

  test('moves syncing to a new empty folder and leaves the old one alone', async () => {
    const h = makeHarness();
    const first = await bindAndSettle(h);
    h.deps.promptFolder = async () => '/Users/me/Documents/Elsewhere';

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toEqual({ ok: true, folder: '/Users/me/Documents/Elsewhere' });
    expect(first.received).toContainEqual({ type: 'shutdown' });
    expect(
      first.received.findIndex((m) => m.type === 'command' && m.command.kind === 'disable-binding'),
    ).toBeLessThan(first.received.findIndex((m) => m.type === 'shutdown'));
    expect(h.retired).toEqual([
      expect.objectContaining({ folder: '/Users/me/Documents/Notes', cause: 'changed-folder' }),
    ]);
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Elsewhere', principalId: PRINCIPAL_A },
    ]);
    expect(h.hosts[1]?.lastInit?.folder).toBe('/Users/me/Documents/Elsewhere');
  });

  test('cancelling the folder picker keeps the current folder syncing', async () => {
    const h = makeHarness();
    const first = await bindAndSettle(h);
    h.deps.promptFolder = async () => null;

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toMatchObject({ ok: false, reason: 'cancelled' });
    expect(first.received).not.toContainEqual({ type: 'shutdown' });
    expect(h.retired).toEqual([]);
    expect(h.disabledCustody).toEqual([]);
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
    ]);
  });

  test('a populated folder this brain never synced with is refused even for an empty cloud brain', async () => {
    const confirmSeedFolder = vi.fn(async () => true);
    const h = makeHarness({ hasCloudDocuments: async () => false, confirmSeedFolder });
    const first = await bindAndSettle(h);
    h.deps.promptFolder = async () => '/Users/me/Documents/Elsewhere';
    h.deps.folderState = (folder) =>
      folder === '/Users/me/Documents/Elsewhere' ? 'exists-nonempty' : 'exists-empty';

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toMatchObject({ ok: false, reason: 'non-empty' });
    expect(confirmSeedFolder).not.toHaveBeenCalled();
    expect(first.received).not.toContainEqual({ type: 'shutdown' });
    expect(h.retired).toEqual([]);
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
    ]);
  });

  test('a populated folder this brain synced with before is resumed', async () => {
    const confirmSeedFolder = vi.fn(async () => true);
    const h = makeHarness({ hasCloudDocuments: async () => false, confirmSeedFolder });
    await bindAndSettle(h);
    h.deps.mkdir(`/state/${encodeURIComponent('/Users/me/Documents/Elsewhere')}`);
    h.deps.promptFolder = async () => '/Users/me/Documents/Elsewhere';
    h.deps.folderState = (folder) =>
      folder === '/Users/me/Documents/Elsewhere' ? 'exists-nonempty' : 'exists-empty';

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toEqual({ ok: true, folder: '/Users/me/Documents/Elsewhere' });
    expect(confirmSeedFolder).not.toHaveBeenCalled();
  });

  test('choosing the folder it already uses is refused', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toMatchObject({ ok: false, reason: 'already-bound' });
    expect(h.bindings).toHaveLength(1);
  });

  test('an account change while the picker is open refuses the change and keeps the current folder syncing', async () => {
    const h = makeHarness();
    const first = await bindAndSettle(h);
    h.deps.promptFolder = async () => {
      h.principal.value = 'principal-b';
      return '/Users/me/Documents/Elsewhere';
    };

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(first.received).not.toContainEqual({ type: 'shutdown' });
    expect(h.bindings).toEqual([
      { projectUrl: URL_A, folder: '/Users/me/Documents/Notes', principalId: PRINCIPAL_A },
    ]);
    expect(h.hosts).toHaveLength(1);
  });

  test('a new folder that cannot be saved after the old one was turned off leaves the old one off rather than syncing it again', async () => {
    const h = makeHarness();
    const first = await bindAndSettle(h);
    h.deps.promptFolder = async () => '/Users/me/Documents/Elsewhere';
    const persist = h.deps.persistBinding;
    h.deps.persistBinding = (binding) => {
      if (binding.folder === '/Users/me/Documents/Elsewhere') throw new Error('disk full');
      persist(binding);
    };

    await expect(h.manager.change(URL_A, 'My Project')).rejects.toThrow(
      'disk full Folder sync is now off; /Users/me/Documents/Notes keeps its files.',
    );

    expect(first.received).toContainEqual({ type: 'shutdown' });
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toHaveLength(1);
    expect(h.retired).toEqual([
      expect.objectContaining({
        projectUrl: URL_A,
        folder: '/Users/me/Documents/Notes',
        cause: 'changed-folder',
      }),
    ]);
    expect(h.disabledCustody).toEqual([
      expect.objectContaining({
        stateDir: `/state/${encodeURIComponent('/Users/me/Documents/Notes')}`,
        cause: 'changed-folder',
      }),
    ]);

    await h.manager.resumeForBrain(URL_A);
    expect(h.hosts).toHaveLength(1);
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('a new folder that is refused after the old one was turned off reports the old one as off and starts nothing', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    h.deps.promptFolder = async () => '/Users/me/Documents/Elsewhere';
    h.deps.currentPrincipal = () => {
      const turnedOff = h.retired.length > 0;
      return turnedOff ? 'principal-b' : PRINCIPAL_A;
    };

    const result = await h.manager.change(URL_A, 'My Project');

    expect(result).toMatchObject({
      ok: false,
      reason: 'unavailable',
      message: expect.stringContaining(
        'Folder sync is now off; /Users/me/Documents/Notes keeps its files.',
      ),
    });
    expect(h.hosts).toHaveLength(1);
    expect(h.bindings).toEqual([]);
    expect(h.retired).toHaveLength(1);
  });
});

describe('folder commands', () => {
  test('a relayed recheck targets one path on the selected brain and returns its outcome', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const remote = createRemoteFolderBindingManager({
      request: requestThroughHost(h, CURRENT_HOST_RELAYS, []),
      roots: h.deps,
      subscribe: () => () => {},
    });
    const relPath = 'notes/Field notes.md';
    await expect(remote.recheckUpload(URL_SYNCED, relPath)).resolves.toMatchObject({
      ok: false,
      reason: 'not-bound',
    });
    const pending = remote.recheckUpload(URL_A, relPath);
    const command = lastCommand(host);
    expect(commandsOf(host, 'recheck-upload')).toEqual([command]);
    expect(command.command).toEqual({ kind: 'recheck-upload', relPath });
    answerCommand(host, command, 'compare');
    await expect(pending).resolves.toEqual({ ok: true, result: 'compare' });
  });

  test('a generic success reply cannot confirm a rechecked upload', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const pending = h.manager.recheckUpload(URL_A, 'notes/Field notes.md');
    answerCommand(host, lastCommand(host), { ok: true });
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'error' });
  });

  test('a recheck the coordinator refuses keeps its reason and message', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const pending = h.manager.recheckUpload(URL_A, 'notes/Field notes.md');
    const refusal = { ok: false, reason: 'too-large', message: 'Too large.', limitBytes: 524288 };
    answerCommand(host, lastCommand(host), refusal);
    await expect(pending).resolves.toEqual(refusal);
  });

  test('retryDoc posts one command and resolves with the coordinator answer', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const pending = h.manager.retryDoc(URL_A, 'a');
    const command = lastCommand(host);
    expect(command.command).toEqual({ kind: 'retry-doc', documentPath: 'a' });
    host.send({ type: 'command-result', id: command.id, ok: true, result: { ok: true } });

    await expect(pending).resolves.toEqual({ ok: true });
  });

  test('repairDoc and resolveDoc carry the document and the chosen resolution', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const repairing = h.manager.repairDoc(URL_A, 'a');
    const repairCommand = lastCommand(host);
    expect(repairCommand.command).toEqual({ kind: 'repair-doc', documentPath: 'a' });
    host.send({ type: 'command-result', id: repairCommand.id, ok: true, result: { ok: true } });
    await expect(repairing).resolves.toEqual({ ok: true });

    const resolving = h.manager.resolveDoc(URL_A, 'plan', { strategy: 'both' });
    const resolveCommand = lastCommand(host);
    expect(resolveCommand.command).toEqual({
      kind: 'resolve-doc',
      documentPath: 'plan',
      resolution: { strategy: 'both' },
    });
    host.send({ type: 'command-result', id: resolveCommand.id, ok: true, result: { ok: true } });
    await expect(resolving).resolves.toEqual({ ok: true });
  });

  test('resolveDoc carries the revision the conflict was read at', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const resolving = h.manager.resolveDoc(URL_A, 'plan', { strategy: 'mine' }, 'r7');
    const command = lastCommand(host);
    expect(command.command).toEqual({
      kind: 'resolve-doc',
      documentPath: 'plan',
      resolution: { strategy: 'mine' },
      revision: 'r7',
    });
    host.send({ type: 'command-result', id: command.id, ok: true, result: { ok: true } });
    await expect(resolving).resolves.toEqual({ ok: true });
  });

  test('a stale refusal keeps its own reason rather than collapsing into error', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const resolving = h.manager.resolveDoc(URL_A, 'plan', { strategy: 'mine' }, 'r7');
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: true,
      result: { ok: false, reason: 'stale', message: 'The document changed. Look again.' },
    });

    await expect(resolving).resolves.toEqual({
      ok: false,
      reason: 'stale',
      message: 'The document changed. Look again.',
    });
  });

  test('a refusal from the daemon is passed through with its reason and message', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const pending = h.manager.repairFolder(URL_A);
    expect(lastCommand(host).command).toEqual({ kind: 'repair-folder' });
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: true,
      result: { ok: false, reason: 'offline', message: 'Reconnect first.' },
    });

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'offline',
      message: 'Reconnect first.',
    });
  });

  test('an unreadable answer becomes a generic error result rather than leaking through', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const pending = h.manager.retryDoc(URL_A, 'a');
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: true, result: 'nope' });

    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'error' });
  });

  test('conflictContent returns the three sides and null when the answer is not a conflict', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const sides = {
      documentPath: 'plan',
      relPath: 'plan.md',
      base: 'b',
      ours: 'o',
      theirs: 't',
      reason: 'conflict',
      shape: 'both-modified',
      revision: 'r7',
    };

    const pending = h.manager.conflictContent(URL_A, 'plan');
    expect(lastCommand(host).command).toEqual({ kind: 'conflict-content', documentPath: 'plan' });
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: true, result: sides });
    await expect(pending).resolves.toEqual(sides);

    const missing = h.manager.conflictContent(URL_A, 'plan');
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: true, result: null });
    await expect(missing).resolves.toBeNull();
  });

  test('history returns the rows it is given and an empty list when the host refuses', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const rows = [{ incidentId: 'i1', documentPath: 'a', relPath: 'a.md' }];

    const pending = h.manager.history(URL_A);
    expect(lastCommand(host).command).toEqual({ kind: 'history' });
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: true, result: rows });
    await expect(pending).resolves.toEqual(rows);

    const refused = h.manager.history(URL_A);
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: false, error: 'boom' });
    await expect(refused).resolves.toEqual([]);
  });

  test('localCopy and localCopies ask the bound folder daemon and keep only well-formed answers', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const digest = 'c'.repeat(64);

    const settled = h.manager.localCopy(URL_A, 'notes/shot.png');
    const askOne = lastCommand(host);
    expect(askOne.command).toEqual({ kind: 'local-copy', relPath: 'notes/shot.png' });
    host.send({
      type: 'command-result',
      id: askOne.id,
      ok: true,
      result: {
        kind: 'copy',
        copy: { relPath: 'notes/shot.png', state: 'settled', sha256: digest },
      },
    });
    await expect(settled).resolves.toEqual({
      relPath: 'notes/shot.png',
      state: 'settled',
      sha256: digest,
    });

    const malformed = h.manager.localCopy(URL_A, 'notes/shot.png');
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: true,
      result: { kind: 'copy', copy: { relPath: 'notes/shot.png', state: 'settled', sha256: 'zz' } },
    });
    await expect(malformed).resolves.toBeNull();

    const listed = h.manager.localCopies(URL_A);
    const askAll = lastCommand(host);
    expect(askAll.command).toEqual({ kind: 'local-copies' });
    host.send({
      type: 'command-result',
      id: askAll.id,
      ok: true,
      result: {
        kind: 'copies',
        copies: [
          { relPath: 'notes/new.png', state: 'pending' },
          { relPath: 'notes/shot.png', state: 'settled', sha256: digest },
          { relPath: '', state: 'pending' },
          { relPath: 'notes/odd.png', state: 'waiting' },
        ],
      },
    });
    await expect(listed).resolves.toEqual([
      { relPath: 'notes/new.png', state: 'pending' },
      { relPath: 'notes/shot.png', state: 'settled', sha256: digest },
    ]);
  });

  test('syncedLocation asks the running binding where an item it synced lives and answers its folder with the path it names', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const ask = (item: SyncedItem) => h.manager.syncedLocation(URL_A, item);
    const answer = (result: unknown) =>
      host.send({ type: 'command-result', id: lastCommand(host).id, ok: true, result });

    const located = ask({ kind: 'document', documentPath: 'notes' });
    expect(lastCommand(host).command).toEqual({
      kind: 'synced-location',
      item: { kind: 'document', documentPath: 'notes' },
    });
    answer({ kind: 'located', relPath: 'Notes.md', entry: 'file' });
    await expect(located).resolves.toEqual({
      kind: 'synced',
      folder: '/Users/me/Documents/Notes',
      relPath: 'Notes.md',
      entry: 'file',
    });

    const rooted = ask({ kind: 'root' });
    answer({ kind: 'located', relPath: '', entry: 'folder' });
    await expect(rooted).resolves.toEqual({
      kind: 'synced',
      folder: '/Users/me/Documents/Notes',
      relPath: '',
      entry: 'folder',
    });

    const answers: readonly [unknown, unknown][] = [
      [{ kind: 'not-in-folder' }, { kind: 'not-in-folder' }],
      [{ kind: 'folder-missing' }, { kind: 'folder-missing' }],
      [{ kind: 'disk-error' }, { kind: 'disk-error' }],
      [{ kind: 'refused', reason: 'invalid-item' }, { kind: 'invalid-item' }],
      [{ kind: 'refused', reason: 'stopping' }, { kind: 'not-bound' }],
      [{ kind: 'located', relPath: '../outside.md', entry: 'file' }, { kind: 'not-in-folder' }],
      [{ kind: 'located', relPath: '/etc/passwd', entry: 'file' }, { kind: 'not-in-folder' }],
      [{ kind: 'located', relPath: '', entry: 'file' }, { kind: 'not-in-folder' }],
      [{ kind: 'located', relPath: 'a.md', entry: 'link' }, { kind: 'not-in-folder' }],
      ['located', { kind: 'not-in-folder' }],
    ];
    for (const [raw, expected] of answers) {
      const asked = ask({ kind: 'asset', relPath: 'shot.png' });
      answer(raw);
      await expect(asked).resolves.toEqual(expected);
    }

    const failed = ask({ kind: 'folder', relPath: 'docs' });
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: false, error: 'boom' });
    await expect(failed).resolves.toEqual({ kind: 'unanswered', reason: 'error' });

    const notReady = ask({ kind: 'folder', relPath: 'docs' });
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: false,
      error: 'not-ready',
    });
    await expect(notReady).resolves.toEqual({ kind: 'unanswered', reason: 'busy' });
  });

  test("syncedLocation answers not bound, not unanswered, when the binding's host exits while it is asked", async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const asked = h.manager.syncedLocation(URL_A, { kind: 'root' });
    expect(lastCommand(host).command).toEqual({ kind: 'synced-location', item: { kind: 'root' } });
    host.exit(1);

    await expect(asked).resolves.toEqual({ kind: 'not-bound' });
  });

  test('syncedLocation answers busy, not "not bound", when the running binding does not answer in time', async () => {
    const h = makeHarness({ commandTimeoutMs: 1 });
    await bindAndSettle(h);

    await expect(h.manager.syncedLocation(URL_A, { kind: 'root' })).resolves.toEqual({
      kind: 'unanswered',
      reason: 'busy',
    });
  });

  test('syncedLocation for a binding whose host is still starting waits for it to answer, then asks it', async () => {
    const h = makeHarness();
    const bound = await h.manager.bind(URL_A, 'My Project');
    expect(bound).toEqual({ ok: true, folder: '/Users/me/Documents/Notes' });
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    const located = h.manager.syncedLocation(URL_A, { kind: 'document', documentPath: 'notes' });
    await Promise.resolve();
    expect(commandsOf(host, 'synced-location')).toEqual([]);
    settle(host);
    await vi.waitFor(() => expect(commandsOf(host, 'synced-location')).toHaveLength(1));
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: true,
      result: { kind: 'located', relPath: 'Notes.md', entry: 'file' },
    });

    await expect(located).resolves.toEqual({
      kind: 'synced',
      folder: '/Users/me/Documents/Notes',
      relPath: 'Notes.md',
      entry: 'file',
    });
  });

  test("syncedLocation answers not bound at once, without waiting or asking, when a binding's live host reported a failed start", async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    host.send({ type: 'error', message: 'credential refused', kind: 'auth' });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const answers: unknown[] = [];
    void h.manager
      .syncedLocation(URL_A, { kind: 'document', documentPath: 'notes' })
      .then((answer) => answers.push(answer));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(answers).toEqual([{ kind: 'not-bound' }]);
    expect(commandsOf(host, 'synced-location')).toEqual([]);
  });

  test("syncedLocation answers not bound, not unanswered, when a starting binding's host exits before it answers", async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    const located = h.manager.syncedLocation(URL_A, { kind: 'document', documentPath: 'notes' });
    await Promise.resolve();
    host.exit(1);

    await expect(located).resolves.toEqual({ kind: 'not-bound' });
    expect(commandsOf(host, 'synced-location')).toEqual([]);
  });

  test('syncedLocation answers not bound and asks nothing when no binding of the signed-in account runs', async () => {
    const h = makeHarness();
    const item: SyncedItem = { kind: 'root' };
    await expect(h.manager.syncedLocation(URL_A, item)).resolves.toEqual({ kind: 'not-bound' });

    const host = await bindAndSettle(h);
    const asked = host.received.length;
    const unknownBrain = h.manager.syncedLocation(
      'https://cloud.example/projects/22222222-2222-4222-8222-222222222222',
      item,
    );
    h.principal.value = 'principal-b';
    const otherAccount = h.manager.syncedLocation(URL_A, item);
    h.principal.value = PRINCIPAL_A;
    expect(host.received).toHaveLength(asked);
    await expect(unknownBrain).resolves.toEqual({ kind: 'not-bound' });
    await expect(otherAccount).resolves.toEqual({ kind: 'not-bound' });

    await h.manager.unbind(URL_A);
    await expect(h.manager.syncedLocation(URL_A, item)).resolves.toEqual({ kind: 'not-bound' });
  });

  test('syncedLocation for a binding paused on a missing folder answers folder missing without asking', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'error', message: 'gone', kind: 'folder-missing' });
    const asked = host.received.length;

    const paused = h.manager.syncedLocation(URL_A, {
      kind: 'document',
      documentPath: 'notes',
    });
    expect(host.received).toHaveLength(asked);
    await expect(paused).resolves.toEqual({ kind: 'folder-missing' });
  });

  test('syncedLocation relayed from the app through the background host reaches the running binding and carries its answer back', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const remote = createRemoteFolderBindingManager({
      request: requestThroughHost(h, CURRENT_HOST_RELAYS, []),
      roots: {
        loadBindings: () => h.bindings,
        currentPrincipal: () => PRINCIPAL_A,
        stagingRoots: h.deps.stagingRoots,
        realpath: (folder) => folder,
        logger: { error: () => {} },
      },
      subscribe: () => () => {},
    });

    const relayed = remote.syncedLocation(URL_A, { kind: 'asset', relPath: 'a.png' });
    await vi.waitFor(() =>
      expect(lastCommand(host).command).toEqual({
        kind: 'synced-location',
        item: { kind: 'asset', relPath: 'a.png' },
      }),
    );
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: true,
      result: { kind: 'located', relPath: 'a.png', entry: 'file' },
    });
    await expect(relayed).resolves.toEqual({
      kind: 'synced',
      folder: '/Users/me/Documents/Notes',
      relPath: 'a.png',
      entry: 'file',
    });
  });

  test('localCopy for a brain with no synced folder names no copy and posts nothing', async () => {
    const h = makeHarness();

    await expect(h.manager.localCopy(URL_A, 'shot.png')).resolves.toBeNull();
    await expect(h.manager.localCopies(URL_A)).resolves.toEqual([]);
    expect(h.hosts).toHaveLength(0);
  });

  test('a command for a brain with no folder is not-bound and posts nothing', async () => {
    const h = makeHarness();

    await expect(h.manager.retryDoc(URL_A, 'a')).resolves.toMatchObject({
      ok: false,
      reason: 'not-bound',
    });
    expect(h.hosts).toHaveLength(0);
  });

  test('a command while the host is down is not-bound', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    await h.manager.pauseForSignOut(URL_A);
    host.received.length = 0;

    await expect(h.manager.repairFolder(URL_A)).resolves.toMatchObject({
      ok: false,
      reason: 'not-bound',
    });
    expect(host.lastCommand).toBeUndefined();
  });

  test('an unanswered command gives up as busy instead of hanging', async () => {
    const h = makeHarness({ commandTimeoutMs: 1 });
    await bindAndSettle(h);

    await expect(h.manager.retryDoc(URL_A, 'a')).resolves.toMatchObject({
      ok: false,
      reason: 'busy',
    });
  });

  test('a host that is not ready yet answers busy', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const pending = h.manager.retryDoc(URL_A, 'a');
    host.send({ type: 'command-result', id: lastCommand(host).id, ok: false, error: 'not-ready' });

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'busy',
      message: 'not-ready',
    });
  });

  test('a host exit fails every command still in flight', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const pending = h.manager.retryDoc(URL_A, 'a');
    host.exit(1);

    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'not-bound' });
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
  });

  test('an answer that arrives after the deadline settles nothing', async () => {
    const h = makeHarness({ commandTimeoutMs: 1 });
    const host = await bindAndSettle(h);

    const pending = h.manager.retryDoc(URL_A, 'a');
    const command = lastCommand(host);
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'busy' });

    host.send({ type: 'command-result', id: command.id, ok: true, result: { ok: true } });
    expect(h.manager.getState(URL_A)?.lastError).toBeNull();
  });
});

const HANDOFF: UploadNowHandoff = {
  relPath: 'notes/photo.jpg',
  sha256: 'ab'.repeat(32),
  size: 1234,
  mtimeMs: 1_759_000_000_000,
  inode: '42',
  pagePath: 'notes/page',
};

function storedHandoff({ pagePath, ...file }: UploadNowHandoff) {
  return { ...file, pageDocName: pagePath };
}

function uploadNowCommands(host: FakeHost): FolderHostIncomingMessage[] {
  return host.received.filter(
    (message) => message.type === 'command' && message.command.kind === 'upload-now',
  );
}

function answer(host: FakeHost, result: unknown): void {
  host.send({ type: 'command-result', id: lastCommand(host).id, ok: true, result });
}

describe('upload hand-offs', () => {
  test('a written file is handed to a ready daemon as an upload-now command', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const delivery = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    expect(lastCommand(host).command).toEqual({ kind: 'upload-now', ...HANDOFF });
    answer(host, { kind: 'accepted' });

    await expect(delivery).resolves.toBe('accepted');
  });

  test('a hand-off while the daemon is starting waits and is posted once it reports ready', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    await expect(h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT)).resolves.toBe('queued');
    expect(uploadNowCommands(host)).toEqual([]);

    host.send({ type: 'ready' });

    expect(lastCommand(host).command).toEqual({ kind: 'upload-now', ...HANDOFF });
  });

  test('a drop while no daemon runs for a bound brain is handed over when the brain window opens', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });

    await expect(h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT)).resolves.toBe('queued');
    expect(h.hosts).toHaveLength(0);

    await h.manager.resumeForBrain(URL_A);
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    expect(uploadNowCommands(host)).toEqual([]);
    host.send({ type: 'ready' });

    expect(lastCommand(host).command).toEqual({ kind: 'upload-now', ...HANDOFF });
  });

  test('a hand-off the daemon could not take yet is posted again when the brain window reopens, and an accepted one is not', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const accepted: UploadNowHandoff = { ...HANDOFF, relPath: 'notes/other.png' };

    const first = h.manager.uploadNow(URL_A, accepted, NOTES_ROOT);
    answer(host, { kind: 'accepted' });
    await expect(first).resolves.toBe('accepted');
    const second = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    answer(host, { kind: 'refused', reason: 'stopping' });
    await expect(second).resolves.toBe('queued');
    host.received.length = 0;

    await h.manager.resumeForBrain(URL_A);

    expect(
      uploadNowCommands(host).map((message) => message.type === 'command' && message.command),
    ).toEqual([{ kind: 'upload-now', ...HANDOFF }]);
  });

  test('a hand-off survives a daemon crash and reaches the restarted daemon', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const delivery = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    host.exit(1);
    await expect(delivery).resolves.toBe('queued');
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no restarted host');
    restarted.send({ type: 'ready' });

    expect(lastCommand(restarted).command).toEqual({ kind: 'upload-now', ...HANDOFF });
  });

  test('a hand-off the daemon refuses for good is dropped, not posted again', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const delivery = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    answer(host, { kind: 'refused', reason: 'outside-asset-lane' });
    await expect(delivery).resolves.toBe('refused');
    host.received.length = 0;
    await h.manager.resumeForBrain(URL_A);

    expect(uploadNowCommands(host)).toEqual([]);
    expect(h.warnings.map((warning) => warning.message)).toContain(
      'cloud folder refused an upload hand-off',
    );
  });

  test('stopping to sync a folder drops the hand-offs still waiting for it', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    await h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);

    await h.manager.unbind(URL_A);
    await h.manager.bind(URL_A, 'My Project');
    const rebound = h.hosts[1];
    if (rebound === undefined) throw new Error('no host after binding again');
    rebound.send({ type: 'ready' });

    expect(uploadNowCommands(rebound)).toEqual([]);
  });

  test('a hand-off for a brain without a local folder posts nothing', async () => {
    const h = makeHarness();

    await expect(h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT)).resolves.toBe('not-bound');
    expect(h.hosts).toHaveLength(0);
    expect(h.handoffStore.value).toEqual({});
  });

  test('a hand-off is stored before the call returns and leaves the store once the daemon acknowledges it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const withPage: UploadNowHandoff = { ...HANDOFF, pageId: 'doc-page' };

    const delivery = h.manager.uploadNow(URL_A, withPage, NOTES_ROOT);

    expect(h.handoffStore.value).toEqual({
      [URL_A]: [
        expect.objectContaining({
          root: 'folder',
          folder: NOTES_ROOT.folder,
          ...storedHandoff(withPage),
        }),
      ],
    });
    expect(lastCommand(host).command).toEqual({ kind: 'upload-now', ...withPage });
    answer(host, { kind: 'accepted' });
    await expect(delivery).resolves.toBe('accepted');
    expect(h.handoffStore.value).toEqual({});
  });

  test('a hand-off still waiting when the app quits reaches the daemon the next launch starts for that folder', async () => {
    const first = makeHarness();
    await first.manager.bind(URL_A, 'My Project');
    await expect(first.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT)).resolves.toBe('queued');
    await first.manager.stopAll();
    first.manager.dispose();

    const next = makeHarness({
      custodyState: async () => 'present',
      handoffs: createAssetHandoffQueue({
        load: () => first.handoffStore.value,
        save: (stored) => {
          first.handoffStore.value = stored;
        },
        logger: { warn: () => {} },
      }),
    });
    next.bindings.push(...first.bindings);
    await next.manager.resumeForBrain(URL_A);
    const host = next.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    host.send({ type: 'ready' });

    expect(
      uploadNowCommands(host).map((message) => message.type === 'command' && message.command),
    ).toEqual([{ kind: 'upload-now', ...HANDOFF }]);
    answer(host, { kind: 'accepted' });
    await vi.waitFor(() => expect(first.handoffStore.value).toEqual({}));
  });
});

function removeLinksCommands(host: FakeHost): unknown[] {
  return host.received.flatMap((message) =>
    message.type === 'command' && message.command.kind === 'remove-links' ? [message.command] : [],
  );
}

describe('link removals for a removed file', () => {
  const REMOVED = { relPath: HANDOFF.relPath, sha256: HANDOFF.sha256 };
  const REMOVAL = { kind: 'remove-links', ...REMOVED };

  test('a removal is handed to a ready daemon as a remove-links command', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const delivery = h.manager.removeLinks(URL_A, REMOVED, 'folder');
    expect(lastCommand(host).command).toEqual(REMOVAL);
    answer(host, { kind: 'accepted', links: 1 });

    await expect(delivery).resolves.toBe('accepted');
  });

  test('a removal while the daemon is starting waits, after the hand-offs still waiting, and is posted once it reports ready', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    const other: UploadNowHandoff = { ...HANDOFF, relPath: 'notes/other.png' };

    await expect(h.manager.uploadNow(URL_A, other, NOTES_ROOT)).resolves.toBe('queued');
    await expect(h.manager.removeLinks(URL_A, REMOVED, 'folder')).resolves.toBe('queued');
    expect(removeLinksCommands(host)).toEqual([]);
    host.send({ type: 'ready' });

    expect(
      host.received.flatMap((message) => (message.type === 'command' ? [message.command] : [])),
    ).toEqual([{ kind: 'upload-now', ...other }, REMOVAL]);
  });

  test('a removal the daemon could not take yet is posted again when the brain window reopens or the network returns', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const answerRemoval = (result: unknown) => {
      const removal = host.received.findLast(
        (message) => message.type === 'command' && message.command.kind === 'remove-links',
      );
      if (removal?.type !== 'command') throw new Error('no remove-links command was posted');
      host.send({ type: 'command-result', id: removal.id, ok: true, result });
    };

    const delivery = h.manager.removeLinks(URL_A, REMOVED, 'folder');
    answerRemoval({ kind: 'refused', reason: 'stopping' });
    await expect(delivery).resolves.toBe('queued');
    await h.manager.resumeForBrain(URL_A);
    expect(removeLinksCommands(host)).toEqual([REMOVAL, REMOVAL]);
    answerRemoval({ kind: 'refused', reason: 'stopping' });

    await vi.waitFor(() => {
      h.networkUp();
      expect(removeLinksCommands(host).length).toBeGreaterThanOrEqual(3);
    });
    answerRemoval({ kind: 'accepted', links: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    host.received.length = 0;
    await h.manager.resumeForBrain(URL_A);
    h.networkUp();

    expect(removeLinksCommands(host)).toEqual([]);
  });

  test('a removal drops a waiting hand-off of the same file, and a new hand-off of that file drops a waiting removal', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    await h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    await h.manager.removeLinks(URL_A, REMOVED, 'folder');
    await h.manager.removeLinks(URL_A, { ...REMOVED, relPath: 'notes/again.png' }, 'folder');
    const redropped: UploadNowHandoff = { ...HANDOFF, relPath: 'notes/again.png' };
    await h.manager.uploadNow(URL_A, redropped, NOTES_ROOT);
    host.send({ type: 'ready' });

    expect(
      host.received.flatMap((message) => (message.type === 'command' ? [message.command] : [])),
    ).toEqual([{ kind: 'upload-now', ...redropped }, REMOVAL]);
  });

  test('a removal the daemon refuses for good is dropped and logged', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    const delivery = h.manager.removeLinks(URL_A, REMOVED, 'folder');
    answer(host, { kind: 'refused', reason: 'invalid-removal' });
    await expect(delivery).resolves.toBe('refused');
    host.received.length = 0;
    await h.manager.resumeForBrain(URL_A);

    expect(removeLinksCommands(host)).toEqual([]);
    expect(h.warnings.map((warning) => warning.message)).toContain(
      'cloud folder refused to remove the links of a removed file',
    );
  });

  test('a removal for a brain without a local folder posts nothing', async () => {
    const h = makeHarness();

    await expect(h.manager.removeLinks(URL_A, REMOVED, 'folder')).resolves.toBe('not-bound');
    expect(h.hosts).toHaveLength(0);
  });
});

function leaseCommands(host: FakeHost): unknown[] {
  return host.received.flatMap((message) =>
    message.type === 'command' &&
    (message.command.kind === 'lease-links' || message.command.kind === 'release-links')
      ? [message.command]
      : [],
  );
}

describe('window leases on a drop page link fix', () => {
  const LEASE = { relPath: HANDOFF.relPath, documentPath: 'notes.md' };

  test('a lease is handed to a ready daemon, and its release follows it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    h.manager.leaseLinks(URL_A, LEASE);
    answer(host, { kind: 'accepted' });
    h.manager.releaseLinks(URL_A, LEASE);
    answer(host, { kind: 'accepted' });

    expect(leaseCommands(host)).toEqual([
      { kind: 'lease-links', ...LEASE },
      { kind: 'release-links', ...LEASE },
    ]);
  });

  test('a lease while the daemon is starting is posted after the waiting hand-offs once it reports ready, and a lease released meanwhile never is', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    const released = { relPath: 'notes/gone.png', documentPath: 'notes.md' };

    await h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    h.manager.leaseLinks(URL_A, LEASE);
    h.manager.leaseLinks(URL_A, released);
    h.manager.releaseLinks(URL_A, released);
    expect(leaseCommands(host)).toEqual([]);
    host.send({ type: 'ready' });

    expect(
      host.received.flatMap((message) => (message.type === 'command' ? [message.command] : [])),
    ).toEqual([
      { kind: 'upload-now', ...HANDOFF },
      { kind: 'lease-links', ...LEASE },
    ]);
  });

  test('a restarted daemon is given the leases windows still hold, and not the ones they let go', async () => {
    const h = makeHarness();
    const first = await bindAndSettle(h);
    const released = { relPath: 'notes/gone.png', documentPath: 'notes.md' };
    h.manager.leaseLinks(URL_A, LEASE);
    answer(first, { kind: 'accepted' });
    h.manager.leaseLinks(URL_A, released);
    answer(first, { kind: 'accepted' });
    h.manager.releaseLinks(URL_A, released);
    answer(first, { kind: 'accepted' });

    first.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no restarted host');
    restarted.send({ type: 'ready' });

    expect(leaseCommands(restarted)).toEqual([{ kind: 'lease-links', ...LEASE }]);
  });

  test('a lease the daemon refuses for good is dropped and logged, and a brain without a local folder posts nothing', async () => {
    const h = makeHarness();
    h.manager.leaseLinks(
      'https://cloud.example/projects/33333333-3333-4333-8333-333333333333',
      LEASE,
    );
    expect(h.hosts).toHaveLength(0);
    const host = await bindAndSettle(h);

    h.manager.leaseLinks(URL_A, LEASE);
    answer(host, { kind: 'refused', reason: 'invalid-lease' });
    await new Promise((resolve) => setImmediate(resolve));
    host.received.length = 0;
    await h.manager.resumeForBrain(URL_A);

    expect(leaseCommands(host)).toEqual([]);
    expect(h.warnings.map((warning) => warning.message)).toContain(
      'cloud folder refused a window lease on a link fix',
    );
  });
});

describe('reconcile on network-up', () => {
  const URL_B = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';

  function reconcileCommands(host: FakeHost): FolderHostIncomingMessage[] {
    return host.received.filter(
      (message) => message.type === 'command' && message.command.kind === 'reconcile',
    );
  }

  test('the network coming back asks every running daemon to reconcile and none that is still starting', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/A',
      principalId: PRINCIPAL_A,
    });
    h.bindings.push({
      projectUrl: URL_B,
      folder: '/Users/me/Documents/B',
      principalId: PRINCIPAL_A,
    });
    await h.manager.resumeForBrain(URL_A);
    await h.manager.resumeForBrain(URL_B);
    const [running, starting] = h.hosts;
    if (running === undefined || starting === undefined) throw new Error('hosts were not forked');
    settle(running);

    h.networkUp();

    expect(reconcileCommands(running)).toHaveLength(1);
    expect(reconcileCommands(starting)).toEqual([]);
  });

  test('the network coming back hands over what is still waiting before the reconcile', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const delivery = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    answer(host, { kind: 'refused', reason: 'stopping' });
    await expect(delivery).resolves.toBe('queued');
    host.received.length = 0;

    h.networkUp();

    expect(
      host.received.map((message) => message.type === 'command' && message.command.kind),
    ).toEqual(['upload-now', 'reconcile']);
  });

  test('the network coming back posts nothing for an unbound brain', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    await h.manager.unbind(URL_A);
    host.received.length = 0;

    h.networkUp();

    expect(host.received).toEqual([]);
    expect(h.hosts).toHaveLength(1);
  });

  test('reconcile on request reaches a running daemon and is skipped while it starts', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'My Project');
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');

    await h.manager.reconcile(URL_A);
    expect(reconcileCommands(host)).toEqual([]);

    settle(host);
    const reconciling = h.manager.reconcile(URL_A);
    answer(host, null);
    await reconciling;
    expect(reconcileCommands(host)).toHaveLength(1);
  });

  test('a disposed manager no longer reacts to the network coming back', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    h.manager.dispose();
    h.networkUp();

    expect(reconcileCommands(host)).toEqual([]);
  });
});

describe('daemon event tap', () => {
  test('every daemon event reaches a tap with the project it came from', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const tapped: [string, DaemonEvent][] = [];
    const stop = h.manager.onDaemonEvent((brainUrl, event) => tapped.push([brainUrl, event]));
    const waiting: DaemonEvent = {
      kind: 'upload-status',
      relPath: 'notes/photo.jpg',
      status: { kind: 'waiting-for-connection' },
    };

    host.send({ type: 'event', event: waiting });
    stop();
    host.send({ type: 'event', event: { kind: 'reachability', reachable: false, detail: null } });

    expect(tapped).toEqual([[URL_A, waiting]]);
  });
});

describe('folder retry and host cap', () => {
  test('retryFolder restarts a host that gave up after two crashes', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    h.hosts[0]?.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no restarted host');
    settle(restarted);
    restarted.exit(1);
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.pauseReason).toBe('crashed'));

    await h.manager.retryFolder(URL_A);

    expect(h.hosts).toHaveLength(3);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'starting', pauseReason: null });
  });

  test('retryFolder clears a startup error and starts again', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    await h.manager.bind(URL_A, 'w');
    h.hosts[0]?.send({ type: 'error', message: 'sqlite would not open', kind: 'startup' });
    h.hosts[0]?.exit(1);
    await Promise.resolve();
    expect(h.manager.getState(URL_A)?.phase).toBe('error');

    await h.manager.retryFolder(URL_A);

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'starting', lastError: null });
  });

  test('retryFolder on a live host does not fork a second one', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    await h.manager.retryFolder(URL_A);

    expect(h.hosts).toHaveLength(1);
  });

  test('a host that hit the resident cap pauses on cap', async () => {
    const h = makeHarness();
    await h.manager.bind(URL_A, 'w');

    h.hosts[0]?.send({ type: 'error', message: 'resident-limit', kind: 'cap' });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'cap' });
  });
});

describe('daemon folder-error sentinels', () => {
  test('the three folder-wide sentinels map to their pause reasons and nothing else does', () => {
    expect(folderPauseForDaemonError('folder-missing')).toBe('folder-missing');
    expect(folderPauseForDaemonError('resident-limit')).toBe('cap');
    expect(folderPauseForDaemonError('disk-full')).toBe('disk-full');
    expect(folderPauseForDaemonError('write failed')).toBeNull();
    expect(folderPauseForDaemonError('')).toBeNull();
  });
});

describe('command answer normalisation', () => {
  test('an ok answer stays ok and a known refusal keeps its reason and message', () => {
    expect(normalizeCommandResult({ ok: true })).toEqual({ ok: true });
    expect(
      normalizeCommandResult({ ok: false, reason: 'not-stuck', message: 'nothing to do' }),
    ).toEqual({ ok: false, reason: 'not-stuck', message: 'nothing to do' });
    expect(normalizeCommandResult({ ok: false, reason: 'stale', message: 'it changed' })).toEqual({
      ok: false,
      reason: 'stale',
      message: 'it changed',
    });
    expect(
      normalizeCommandResult({ ok: false, reason: 'path-refused', message: 'symlink-escape' }),
    ).toEqual({ ok: false, reason: 'path-refused', message: 'symlink-escape' });
  });

  test('a too-large refusal keeps the limit it names, and a malformed limit is dropped', () => {
    expect(
      normalizeCommandResult({
        ok: false,
        reason: 'too-large',
        message: 'over the cap',
        limitBytes: 20_971_520,
      }),
    ).toEqual({ ok: false, reason: 'too-large', message: 'over the cap', limitBytes: 20_971_520 });
    for (const limitBytes of ['20 MiB', -1, 0, 1.5, Number.POSITIVE_INFINITY, null]) {
      expect(
        normalizeCommandResult({ ok: false, reason: 'too-large', message: 'cap', limitBytes }),
      ).toEqual({ ok: false, reason: 'too-large', message: 'cap' });
    }
  });

  test('an unknown reason or a missing message falls back without losing the refusal', () => {
    expect(normalizeCommandResult({ ok: false, reason: 'wat', message: 'boom' })).toEqual({
      ok: false,
      reason: 'error',
      message: 'boom',
    });
    expect(normalizeCommandResult({ ok: false })).toMatchObject({ ok: false, reason: 'error' });
    expect(normalizeCommandResult(undefined)).toMatchObject({ ok: false, reason: 'error' });
    expect(normalizeCommandResult(null)).toMatchObject({ ok: false, reason: 'error' });
  });

  test('conflict content is accepted only when every side is a string', () => {
    const sides = {
      documentPath: 'plan',
      relPath: 'plan.md',
      base: '',
      ours: 'o',
      theirs: 't',
      reason: 'conflict',
      shape: 'both-modified',
    };
    expect(normalizeConflictContent({ ...sides, revision: 'r7' })).toEqual({
      ...sides,
      revision: 'r7',
    });
    expect(normalizeConflictContent({ ...sides, theirs: null })).toBeNull();
    expect(normalizeConflictContent(null)).toBeNull();
  });

  test('conflict content from a daemon that sends no revision reads as an empty one', () => {
    const sides = {
      documentPath: 'plan',
      relPath: 'plan.md',
      base: '',
      ours: 'o',
      theirs: 't',
      reason: 'conflict',
      shape: 'both-modified',
    };
    expect(normalizeConflictContent(sides)).toEqual({ ...sides, revision: '' });
    expect(normalizeConflictContent({ ...sides, revision: 7 })).toEqual({ ...sides, revision: '' });
  });

  test('history keeps only rows carrying an incident id', () => {
    expect(normalizeHistoryRows([{ incidentId: 'i1' }, { documentPath: 'a' }, 7])).toEqual([
      { incidentId: 'i1' },
    ]);
    expect(normalizeHistoryRows('nope')).toEqual([]);
  });
});

describe('pauses a successful write clears', () => {
  async function pausedOn(
    message: 'resident-limit' | 'disk-full',
  ): Promise<{ h: Harness; host: FakeHost }> {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: { kind: 'error', message, documentPath: null } });
    expect(h.manager.getState(URL_A)?.phase).toBe('paused');
    return { h, host };
  }

  test('an acknowledged push clears a cap pause', async () => {
    const { h, host } = await pausedOn('resident-limit');
    expect(h.manager.getState(URL_A)?.pauseReason).toBe('cap');

    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pauseReason: null });
  });

  test('an acknowledged push leaves a disk-full pause in place', async () => {
    const { h, host } = await pausedOn('disk-full');

    host.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'paused', pauseReason: 'disk-full' });
  });

  test('a materialized download clears a disk-full pause', async () => {
    const { h, host } = await pausedOn('disk-full');
    expect(h.manager.getState(URL_A)?.pauseReason).toBe('disk-full');

    host.send({
      type: 'event',
      event: { kind: 'materialized', documentPath: 'a', relPath: 'a.md', initial: false },
    });

    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pauseReason: null });
  });

  test('a created file clears either of the two write pauses', async () => {
    const capped = await pausedOn('resident-limit');
    capped.host.send({
      type: 'event',
      event: { kind: 'created', documentPath: 'a', relPath: 'a.md' },
    });
    expect(capped.h.manager.getState(URL_A)?.pauseReason).toBeNull();

    const full = await pausedOn('disk-full');
    full.host.send({
      type: 'event',
      event: { kind: 'created', documentPath: 'a', relPath: 'a.md' },
    });
    expect(full.h.manager.getState(URL_A)?.pauseReason).toBeNull();
  });

  test('a push that has not reached the cloud yet proves nothing and clears nothing', async () => {
    const { h, host } = await pausedOn('disk-full');

    host.send({ type: 'event', event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' } });

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'disk-full',
      pending: 1,
    });
  });

  test('a successful write leaves every pause the user still has to clear', async () => {
    const missing = makeHarness();
    const missingHost = await bindAndSettle(missing);
    missingHost.send({
      type: 'event',
      event: { kind: 'error', message: 'folder-missing', documentPath: null },
    });
    missingHost.send({
      type: 'event',
      event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' },
    });
    expect(missing.manager.getState(URL_A)?.pauseReason).toBe('folder-missing');

    const auth = makeHarness();
    const authHost = await bindAndSettle(auth);
    authHost.send({ type: 'event', event: { kind: 'auth-error', message: 'expired' } });
    authHost.send({ type: 'event', event: { kind: 'acked', documentPath: 'a', relPath: 'a.md' } });
    expect(auth.manager.getState(URL_A)?.pauseReason).toBe('auth');

    const locked = makeHarness();
    const lockedHost = await bindAndSettle(locked);
    lockedHost.send({ type: 'error', message: 'already bound', kind: 'locked' });
    lockedHost.send({
      type: 'event',
      event: { kind: 'created', documentPath: 'a', relPath: 'a.md' },
    });
    expect(locked.manager.getState(URL_A)?.pauseReason).toBe('locked');
  });
});

describe('the disk-space-available notice', () => {
  const NOTICE = {
    kind: 'notice',
    reason: 'disk-space-available',
    doc: null,
    detail: null,
  } as const;

  test('clears a disk-full pause without leaving a row or an unseen dot behind', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({
      type: 'event',
      event: { kind: 'error', message: 'disk-full', documentPath: null },
    });
    expect(h.manager.getState(URL_A)?.pauseReason).toBe('disk-full');
    const rowsBefore = h.manager.getState(URL_A)?.activity.length ?? 0;
    const eventsBefore = h.events.length;

    host.send({ type: 'event', event: NOTICE });

    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'up-to-date',
      pauseReason: null,
      unseen: 0,
    });
    expect(h.manager.getState(URL_A)?.activity).toHaveLength(rowsBefore);
    expect(h.events.length).toBe(eventsBefore + 1);
  });

  test('leaves every other pause reason alone and still adds no row', async () => {
    const capped = makeHarness();
    const cappedHost = await bindAndSettle(capped);
    cappedHost.send({
      type: 'event',
      event: { kind: 'error', message: 'resident-limit', documentPath: null },
    });
    const cappedRows = capped.manager.getState(URL_A)?.activity.length ?? 0;
    cappedHost.send({ type: 'event', event: NOTICE });
    expect(capped.manager.getState(URL_A)?.pauseReason).toBe('cap');
    expect(capped.manager.getState(URL_A)?.activity).toHaveLength(cappedRows);

    const auth = makeHarness();
    const authHost = await bindAndSettle(auth);
    authHost.send({ type: 'event', event: { kind: 'auth-error', message: 'expired' } });
    authHost.send({ type: 'event', event: NOTICE });
    expect(auth.manager.getState(URL_A)?.pauseReason).toBe('auth');

    const healthy = makeHarness();
    const healthyHost = await bindAndSettle(healthy);
    const healthyRows = healthy.manager.getState(URL_A)?.activity.length ?? 0;
    healthyHost.send({ type: 'event', event: NOTICE });
    expect(healthy.manager.getState(URL_A)).toMatchObject({
      phase: 'up-to-date',
      pauseReason: null,
      unseen: 0,
    });
    expect(healthy.manager.getState(URL_A)?.activity).toHaveLength(healthyRows);
  });
});

function inheritCommands(host: FakeHost): unknown[] {
  return host.received.flatMap((message) =>
    message.type === 'command' && message.command.kind === 'inherit-statuses'
      ? [message.command]
      : [],
  );
}

describe('statuses main still shows when a daemon starts', () => {
  test('a restarted daemon is told every file main still shows a status for, before the hand-offs still waiting', async () => {
    const shown = ['notes/gone.png', 'notes/kept.png'];
    const h = makeHarness({ trackedAssets: () => shown });
    const first = await bindAndSettle(h);
    const delivery = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    first.exit(1);
    await expect(delivery).resolves.toBe('queued');
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('no restarted host');

    restarted.send({ type: 'ready' });

    expect(
      restarted.received.flatMap((message) =>
        message.type === 'command' ? [message.command] : [],
      ),
    ).toEqual([
      { kind: 'inherit-statuses', relPaths: shown },
      { kind: 'upload-now', ...HANDOFF },
    ]);
  });

  test('the statuses are asked for the starting project only, and nothing is posted when main shows none', async () => {
    const asked: string[] = [];
    const h = makeHarness({
      trackedAssets: (brainUrl) => {
        asked.push(brainUrl);
        return [];
      },
    });

    const host = await bindAndSettle(h);

    expect(asked).toEqual([URL_A]);
    expect(inheritCommands(host)).toEqual([]);
  });

  test('a daemon already running is not told again when the brain window reopens or the network returns', async () => {
    const h = makeHarness({ trackedAssets: () => ['notes/kept.png'] });
    const host = await bindAndSettle(h);
    expect(inheritCommands(host)).toHaveLength(1);

    await h.manager.resumeForBrain(URL_A);
    h.networkUp();

    expect(inheritCommands(host)).toHaveLength(1);
  });
});

const STAGED_ROOT = { kind: 'staging', folder: STAGED_A } as const;

const STAGED_HANDOFF: UploadNowHandoff = {
  relPath: 'shot.png',
  sha256: 'b'.repeat(64),
  size: 2048,
  mtimeMs: 1_700_000_000_000,
  inode: '77',
  pagePath: 'notes',
};

function shutDown(host: FakeHost): boolean {
  return host.received.some((message) => message.type === 'shutdown');
}

function signIn(h: Harness, principal: string): void {
  h.principal.value = principal;
  for (const listener of h.authListeners) listener(authState('authenticated'));
}

describe('staged files for a brain with no synced folder', () => {
  test('shutdown joins a retiring staging host after another account selects a new root', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const h = makeHarness({ shutdownTimeoutMs: 1_000 });
    try {
      expect(h.manager.ensureStaging(URL_A).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const first = h.hosts[0];
      if (first === undefined) throw new Error('The first account must own a staging host');
      h.principal.value = 'principal-b';
      expect(h.manager.ensureStaging(URL_A).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const second = h.hosts[1];
      if (second === undefined) throw new Error('The second account must own a staging host');
      let completed = false;
      const stopping = h.manager.stopAll().then(() => {
        completed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      second.exit();
      await vi.advanceTimersByTimeAsync(50);
      expect(completed).toBe(false);
      expect(first.killed).toBe(false);
      first.exit();
      await stopping;
      expect(completed).toBe(true);
      expect(h.recordedRoots).toHaveLength(2);
    } finally {
      const stopped = h.manager.stopAll();
      for (const owned of h.hosts) owned.exit();
      await stopped;
      h.manager.dispose();
    }
  });

  test('a ready staging daemon is asked to start on its staged files at once and is never handed the file statuses of a synced folder', async () => {
    const h = makeHarness({ trackedAssets: () => ['notes/shot.png'] });
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);

    await vi.waitFor(() => expect(commandsOf(host, 'start-now')).toHaveLength(1));
    expect(commandsOf(host, 'inherit-statuses')).toEqual([]);
  });

  test('staging is refused while signed out, with no folder and no daemon', () => {
    const h = makeHarness();
    h.credential.value = null;

    expect(h.manager.ensureStaging(URL_A)).toMatchObject({ ok: false, reason: 'signed-out' });
    expect(h.recordedRoots).toEqual([]);
    expect(h.hosts).toEqual([]);
  });

  test('another account signing in stops the staging daemon without handing it that account credential, stages into its own folder, and the first account signing in again restarts nothing of the second and resumes its own staged folder', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const first = await startedHost(h, 0);

    signIn(h, 'principal-b');
    await vi.waitFor(() => expect(shutDown(first)).toBe(true));
    expect(first.received.filter((message) => message.type === 'credential')).toEqual([]);
    expect(h.hosts).toHaveLength(1);

    const theirs = stagingRootFor(STAGING_BASE, URL_A, 'principal-b').folder;
    expect(theirs).not.toBe(STAGED_A);
    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: theirs });
    const second = await startedHost(h, 1);
    expect(second.lastInit).toMatchObject({ folder: theirs, mode: 'upload-only' });

    signIn(h, PRINCIPAL_A);
    await vi.waitFor(() => expect(shutDown(second)).toBe(true));
    const third = await startedHost(h, 2);
    expect(third.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    expect(h.hosts).toHaveLength(3);
  });

  test('signing out stops the staging daemon, and the same account signing in again starts it on the same folder', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const first = await startedHost(h, 0);

    h.credential.value = null;
    for (const listener of h.authListeners) listener(authState('idle'));
    await vi.waitFor(() => expect(shutDown(first)).toBe(true));

    h.credential.value = SESSION;
    signIn(h, PRINCIPAL_A);
    const second = await startedHost(h, 1);
    expect(second.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
  });

  test('after its credential is wiped, signing in again restarts the staging daemon without waiting out a rejection backoff', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness();
      h.manager.ensureStaging(URL_A);
      const first = await startedHost(h, 0);
      first.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });
      await vi.waitFor(() => expect(h.rejectedCredentials).toHaveLength(1));
      signIn(h, PRINCIPAL_A);
      const second = await startedHost(h, 1);
      second.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });
      await vi.waitFor(() => expect(h.rejectedCredentials).toHaveLength(2));

      h.credential.value = null;
      for (const listener of h.authListeners) listener(authState('access-lost'));
      h.credential.value = SESSION;
      signIn(h, PRINCIPAL_A);

      const third = await startedHost(h, 2);
      expect(third.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    } finally {
      vi.useRealTimers();
    }
  });

  test('once its daemon confirms the staging folder is drained, the staging daemon stops, and the next drop starts it again', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const first = await startedHost(h, 0);

    first.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(first, await drainCheckSent(first, 1), { kind: 'drained' });
    await vi.waitFor(() => expect(first.killed).toBe(true));
    expect(shutDown(first)).toBe(true);
    expect(h.hosts).toHaveLength(1);

    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    const second = await startedHost(h, 1);
    expect(second.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
  });

  test('a staging daemon that could not be started starts at once on the next drop, without waiting out its retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const started: FakeHost[] = [];
    let forks = 0;
    const h = makeHarness({
      forkHost: () => {
        forks += 1;
        if (forks === 1) throw new Error('spawn EAGAIN');
        const host = new FakeHost();
        started.push(host);
        return host;
      },
    });
    onTestFinished(() => h.manager.dispose());
    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    await vi.advanceTimersByTimeAsync(0);
    expect(forks).toBe(1);

    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    await vi.advanceTimersByTimeAsync(0);

    expect(started).toHaveLength(1);
    expect(started[0]?.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
  });

  test('a staging daemon that answers it still has work keeps running', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);

    host.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(host, await drainCheckSent(host, 1), { kind: 'pending' });
    host.send({ type: 'event', event: { kind: 'drained' } });
    await drainCheckSent(host, 2);

    expect(shutDown(host)).toBe(false);
  });

  test('a drained report does not stop the staging daemon while a window holds a lease, and a drop arriving after the check went out keeps it running', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);
    const lease = { relPath: 'shot.png', documentPath: 'notes' };

    h.manager.leaseLinks(URL_A, lease);
    host.send({ type: 'event', event: { kind: 'drained' } });
    h.manager.releaseLinks(URL_A, lease);
    const afterRelease = await drainCheckSent(host, 1);
    expect(commandsOf(host, 'lease-links')).toHaveLength(1);
    expect(commandsOf(host, 'release-links')).toHaveLength(1);

    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    answerCommand(host, afterRelease, { kind: 'drained' });
    host.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(host, await drainCheckSent(host, 2), { kind: 'drained' });

    await vi.waitFor(() => expect(host.killed).toBe(true));
    await h.manager.stopAll();
    expect(commandsOf(host, 'drain-check')).toHaveLength(2);
    expect(h.hosts).toHaveLength(1);
  });

  test('a drained report does not stop the staging daemon while a hand-off still waits for it on disk', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);
    const delivery = h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT);
    const [posted] = commandsOf(host, 'upload-now');
    if (posted === undefined) throw new Error('the hand-off was not posted');
    answerCommand(host, posted, { kind: 'refused', reason: 'stopping' });
    await expect(delivery).resolves.toBe('queued');

    host.send({ type: 'event', event: { kind: 'drained' } });
    await new Promise((resolve) => setImmediate(resolve));

    expect(commandsOf(host, 'drain-check')).toEqual([]);
    expect(shutDown(host)).toBe(false);
  });

  test('a drop that arrives while the drained staging daemon is stopping starts it again and reaches the new daemon', async () => {
    const h = makeHarness({ shutdownTimeoutMs: 60_000 });
    h.manager.ensureStaging(URL_A);
    const first = await startedHost(h, 0);

    first.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(first, await drainCheckSent(first, 1), { kind: 'drained' });
    await vi.waitFor(() => expect(shutDown(first)).toBe(true));
    const delivery = h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT);
    first.exit();

    const second = await startedHost(h, 1);
    expect(second.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    const handed = await vi.waitFor(() => {
      const [command] = commandsOf(second, 'upload-now');
      if (command === undefined) throw new Error('the hand-off has not reached the new daemon');
      return command;
    });
    expect(handed.command).toEqual({ kind: 'upload-now', ...STAGED_HANDOFF });
    answerCommand(second, handed, { kind: 'accepted' });
    await expect(delivery).resolves.toBe('queued');
  });

  test('a hand-off for a staged file after its daemon stopped starts the daemon again and is delivered once it is ready', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const first = await startedHost(h, 0);
    first.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(first, await drainCheckSent(first, 1), { kind: 'drained' });
    await vi.waitFor(() => expect(first.killed).toBe(true));

    const delivery = h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT);
    const second = await startedHost(h, 1);
    const handed = await vi.waitFor(() => {
      const [command] = commandsOf(second, 'upload-now');
      if (command === undefined) throw new Error('the hand-off has not reached the new daemon');
      return command;
    });
    answerCommand(second, handed, { kind: 'accepted' });

    await expect(delivery).resolves.toBe('queued');
    expect(commandsOf(first, 'upload-now')).toEqual([]);
  });

  test('a staged hand-off held while no daemon can take it, as when the credential cannot be refreshed offline, is reported as waiting for the connection', async () => {
    const h = makeHarness();
    h.credential.value = null;
    const tapped: [string, DaemonEvent, AssetRootKind][] = [];
    h.manager.onDaemonEvent((brainUrl, event, root) => tapped.push([brainUrl, event, root]));

    await expect(h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT)).resolves.toBe('queued');

    expect(h.hosts).toEqual([]);
    expect(h.deps.handoffs.pending(URL_A, STAGED_ROOT)).toEqual([STAGED_HANDOFF]);
    expect(tapped).toEqual([
      [
        URL_A,
        {
          kind: 'upload-status',
          relPath: STAGED_HANDOFF.relPath,
          status: { kind: 'waiting-for-connection' },
        },
        'staging',
      ],
    ]);
  });

  test('a held staged file removed while no daemon can take it is neither reported nor delivered once the credential is back, while a file kept beside it is', async () => {
    const h = makeHarness();
    h.deps.stagingRoots.record(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));
    const theirs = stagingRootFor(STAGING_BASE, URL_A, 'principal-b');
    h.deps.stagingRoots.record(theirs);
    const theirRoot = { kind: 'staging', folder: theirs.folder } as const;
    const theirSamePathOtherBytes: UploadNowHandoff = {
      ...STAGED_HANDOFF,
      sha256: 'd'.repeat(64),
    };
    h.deps.handoffs.hold(URL_A, theirRoot, theirSamePathOtherBytes);
    h.credential.value = null;
    const kept: UploadNowHandoff = {
      ...STAGED_HANDOFF,
      relPath: 'kept.png',
      sha256: 'c'.repeat(64),
    };
    await expect(h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT)).resolves.toBe('queued');
    await expect(h.manager.uploadNow(URL_A, kept, STAGED_ROOT)).resolves.toBe('queued');

    await h.manager.removeLinks(
      URL_A,
      { relPath: STAGED_HANDOFF.relPath, sha256: STAGED_HANDOFF.sha256 },
      'staging',
    );
    const tapped: DaemonEvent[] = [];
    h.manager.onDaemonEvent((_brainUrl, event) => tapped.push(event));
    h.credential.value = SESSION;
    signIn(h, PRINCIPAL_A);

    const host = await startedHost(h, 0);
    expect(
      uploadNowCommands(host).map((message) => message.type === 'command' && message.command),
    ).toEqual([{ kind: 'upload-now', ...kept }]);
    expect(tapped).toContainEqual({
      kind: 'upload-status',
      relPath: kept.relPath,
      status: { kind: 'settling' },
    });
    expect(
      tapped.filter((event) => 'relPath' in event && event.relPath === STAGED_HANDOFF.relPath),
    ).toEqual([]);
    expect(h.deps.handoffs.pending(URL_A, STAGED_ROOT)).toEqual([kept]);
    expect(h.deps.handoffs.pending(URL_A, theirRoot)).toEqual([theirSamePathOtherBytes]);
  });

  test('a staged hand-off still waiting when another account signs in never reaches that account daemon, and reaches its own account daemon once that account is back', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const ownHost = await startedHost(h, 0);
    const delivery = h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT);
    const [refused] = commandsOf(ownHost, 'upload-now');
    if (refused === undefined) throw new Error('the hand-off was not posted');
    answerCommand(ownHost, refused, { kind: 'refused', reason: 'stopping' });
    await expect(delivery).resolves.toBe('queued');

    signIn(h, 'principal-b');
    await vi.waitFor(() => expect(shutDown(ownHost)).toBe(true));
    h.manager.ensureStaging(URL_A);
    const otherHost = await startedHost(h, 1);

    expect(otherHost.lastInit?.folder).toBe(
      stagingRootFor(STAGING_BASE, URL_A, 'principal-b').folder,
    );
    const late: UploadNowHandoff = { ...STAGED_HANDOFF, relPath: 'late.png' };
    await expect(h.manager.uploadNow(URL_A, late, STAGED_ROOT)).resolves.toBe('queued');
    expect(commandsOf(otherHost, 'upload-now')).toEqual([]);
    expect(h.handoffStore.value[URL_A]).toEqual([
      expect.objectContaining({
        root: 'staging',
        folder: STAGED_A,
        ...storedHandoff(STAGED_HANDOFF),
      }),
      expect.objectContaining({ root: 'staging', folder: STAGED_A, ...storedHandoff(late) }),
    ]);

    signIn(h, PRINCIPAL_A);
    h.manager.ensureStaging(URL_A);
    const returned = await startedHost(h, 2);
    expect(returned.lastInit?.folder).toBe(STAGED_A);
    expect(commandsOf(returned, 'upload-now').map((command) => command.command)).toEqual([
      { kind: 'upload-now', ...STAGED_HANDOFF },
      { kind: 'upload-now', ...late },
    ]);
  });

  test('binding a project that has staged files starts its synced folder beside the staging daemon, which keeps running, and each takes the drops written to its own root', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const staging = await startedHost(h, 0);

    expect(await h.manager.bind(URL_A, 'My Project')).toEqual({
      ok: true,
      folder: '/Users/me/Documents/Notes',
    });
    const synced = await startedHost(h, 1);

    expect(synced.lastInit).toMatchObject({
      folder: '/Users/me/Documents/Notes',
      mode: 'two-way',
    });
    expect(shutDown(staging)).toBe(false);
    expect(h.manager.getState(URL_A)?.folder).toBe('/Users/me/Documents/Notes');

    void h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT);
    void h.manager.uploadNow(URL_A, { ...STAGED_HANDOFF, relPath: 'later.png' }, NOTES_ROOT);
    await vi.waitFor(() => {
      expect(commandsOf(staging, 'upload-now').map((c) => c.command)).toEqual([
        { kind: 'upload-now', ...STAGED_HANDOFF },
      ]);
      expect(commandsOf(synced, 'upload-now').map((c) => c.command)).toEqual([
        { kind: 'upload-now', ...STAGED_HANDOFF, relPath: 'later.png' },
      ]);
    });
  });

  test('unbinding stops the synced folder daemon, resuming the brain starts nothing for the unbound folder, and the next drop stages instead', async () => {
    const h = makeHarness();
    const synced = await bindAndSettle(h);

    await h.manager.unbind(URL_A);
    await h.manager.resumeForBrain(URL_A);

    expect(shutDown(synced)).toBe(true);
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toHaveLength(1);
    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    const staging = await startedHost(h, 1);
    expect(staging.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
  });

  test('the daemon event tap names the root each event came from', async () => {
    const h = makeHarness();
    const tapped: [string, AssetRootKind][] = [];
    h.manager.onDaemonEvent((_brainUrl, event, root) => {
      if (event.kind === 'upload-status') tapped.push([event.relPath, root]);
    });
    const synced = await bindAndSettle(h);
    h.manager.ensureStaging(URL_A);
    const staging = await startedHost(h, 1);

    synced.send({
      type: 'event',
      event: { kind: 'upload-status', relPath: 'synced.png', status: { kind: 'settling' } },
    });
    staging.send({
      type: 'event',
      event: { kind: 'upload-status', relPath: 'staged.png', status: { kind: 'settling' } },
    });

    expect(tapped).toEqual([
      ['synced.png', 'folder'],
      ['staged.png', 'staging'],
    ]);
  });

  test('retrying a held file asks the daemon holding it, staged or synced, and answers not stuck or not running otherwise', async () => {
    const h = makeHarness();
    const synced = await bindAndSettle(h);
    h.manager.ensureStaging(URL_A);
    const staging = await startedHost(h, 1);
    staging.send({
      type: 'event',
      event: stuckEvent({
        documentPath: 'asset:staged.png',
        relPath: 'staged.png',
        reason: 'lost-access',
        shape: null,
        detail: null,
      }),
    });
    synced.send({
      type: 'event',
      event: stuckEvent({
        documentPath: 'asset:synced.png',
        relPath: 'synced.png',
        reason: 'unsupported-file',
        shape: null,
        detail: null,
      }),
    });

    const stagedRetry = h.manager.retryAsset(URL_A, 'staged.png');
    const [stagedCommand] = commandsOf(staging, 'retry-doc');
    expect(stagedCommand?.command).toEqual({ kind: 'retry-doc', documentPath: 'asset:staged.png' });
    answerCommand(staging, stagedCommand as HostCommand, { ok: true });
    await expect(stagedRetry).resolves.toEqual({ ok: true });
    expect(commandsOf(synced, 'retry-doc')).toEqual([]);

    const syncedRetry = h.manager.retryAsset(URL_A, 'synced.png');
    const [syncedCommand] = commandsOf(synced, 'retry-doc');
    expect(syncedCommand?.command).toEqual({ kind: 'retry-doc', documentPath: 'asset:synced.png' });
    answerCommand(synced, syncedCommand as HostCommand, { ok: true });
    await expect(syncedRetry).resolves.toEqual({ ok: true });

    await expect(h.manager.retryAsset(URL_A, 'calm.png')).resolves.toMatchObject({
      ok: false,
      reason: 'not-stuck',
    });
    expect(commandsOf(staging, 'retry-doc')).toHaveLength(1);
    expect(commandsOf(synced, 'retry-doc')).toHaveLength(1);
    await expect(
      h.manager.retryAsset('https://cloud.example/projects/other', 'staged.png'),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'not-bound',
    });
  });

  test('network-up asks the staging daemon to reconcile, and quitting stops it', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);

    h.networkUp();
    await vi.waitFor(() => expect(commandsOf(host, 'reconcile')).toHaveLength(1));
    await h.manager.stopAll();

    expect(shutDown(host)).toBe(true);
  });
});

describe('resuming a brain starts the staged uploads its account left behind', () => {
  test('resuming a brain whose staging folder of the signed-in account is still recorded starts its upload-only daemon with no drop and no window write', async () => {
    const h = makeHarness();
    h.recordedRoots.push(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));

    await h.manager.resumeForBrain(URL_A);
    const host = await startedHost(h, 0);

    expect(host.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    await vi.waitFor(() => expect(commandsOf(host, 'start-now')).toHaveLength(1));
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('resuming a brain whose only recorded staging folder belongs to another account starts nothing and records no folder for the signed-in account', async () => {
    const h = makeHarness();
    const theirs = stagingRootFor(STAGING_BASE, URL_A, 'principal-b');
    h.recordedRoots.push(theirs);

    await h.manager.resumeForBrain(URL_A);
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.hosts).toEqual([]);
    expect(h.recordedRoots).toEqual([theirs]);
  });

  test('resuming a brain while signed out starts nothing for its recorded staging folder', async () => {
    const h = makeHarness();
    h.recordedRoots.push(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));
    h.credential.value = null;

    await h.manager.resumeForBrain(URL_A);
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.hosts).toEqual([]);
  });

  test('a drained stop forgets the staging folder record, so resuming the brain afterwards starts nothing', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);

    host.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(host, await drainCheckSent(host, 1), { kind: 'drained' });
    await vi.waitFor(() => expect(h.recordedRoots).toEqual([]));
    await h.manager.resumeForBrain(URL_A);
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.hosts).toHaveLength(1);
  });

  test('a staging daemon that answers it still has work keeps its folder recorded', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);

    host.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(host, await drainCheckSent(host, 1), { kind: 'pending' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.recordedRoots.map((root) => root.folder)).toEqual([STAGED_A]);
  });

  test('a brain with a synced folder and a recorded staging folder resumes both, and resuming it again starts no second daemon of either', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Notes',
      principalId: PRINCIPAL_A,
    });
    h.recordedRoots.push(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));

    await h.manager.resumeForBrain(URL_A);
    const first = await startedHost(h, 0);
    const second = await startedHost(h, 1);
    await h.manager.resumeForBrain(URL_A);
    await new Promise((resolve) => setImmediate(resolve));

    expect([first.lastInit?.mode, second.lastInit?.mode].sort()).toEqual([
      'two-way',
      'upload-only',
    ]);
    expect(h.hosts).toHaveLength(2);
    expect(shutDown(first) || shutDown(second)).toBe(false);
  });
});

describe('where a cloud window write lands', () => {
  test('a brain with no synced folder writes into the signed-in account staging folder and starts its upload-only daemon, and another account gets its own folder', async () => {
    const h = makeHarness();

    expect(h.manager.writeRoot(URL_A)).toEqual({
      kind: 'staging',
      folder: STAGED_A,
      projectDir: STAGED_A,
    });
    const first = await startedHost(h, 0);
    expect(first.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    expect(h.recordedRoots.map((root) => root.folder)).toEqual([STAGED_A]);

    signIn(h, 'principal-b');
    await vi.waitFor(() => expect(shutDown(first)).toBe(true));
    const theirs = stagingRootFor(STAGING_BASE, URL_A, 'principal-b').folder;
    expect(theirs).not.toBe(STAGED_A);
    expect(h.manager.writeRoot(URL_A)).toEqual({
      kind: 'staging',
      folder: theirs,
      projectDir: theirs,
    });
    expect(h.manager.getState(URL_A)).toBeNull();
  });

  test('a brain bound to the signed-in account writes into its synced folder and stages nothing', async () => {
    const h = makeHarness();
    await bindAndSettle(h);

    expect(h.manager.writeRoot(URL_A)).toEqual({
      kind: 'folder',
      folder: '/Users/me/Documents/Notes',
      projectDir: '/Users/me/Documents/Notes',
    });
    expect(h.recordedRoots).toEqual([]);
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0]?.lastInit).toMatchObject({ mode: 'two-way' });
  });

  test('a folder bound by another account is not where this account writes: its drop is staged instead', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    h.principal.value = 'principal-b';

    const staged = stagingRootFor(STAGING_BASE, URL_A, 'principal-b').folder;
    expect(h.manager.writeRoot(URL_A)).toEqual({
      kind: 'staging',
      folder: staged,
      projectDir: staged,
    });
  });

  test('the app stages a drop with no synced folder under the account it reads as signed in, holding no credential of its own', () => {
    const h = makeHarness();
    let signedIn: string | null = 'principal-b';
    const app = createRemoteFolderBindingManager({
      roots: {
        loadBindings: () => [],
        currentPrincipal: () => signedIn,
        stagingRoots: h.deps.stagingRoots,
        realpath: (folder) => folder,
        logger: { error: () => {} },
      },
      subscribe: () => () => {},
      request: async () => null,
    });
    onTestFinished(() => app.dispose());

    const staged = stagingRootFor(STAGING_BASE, URL_A, 'principal-b').folder;
    expect(app.writeRoot(URL_A)).toEqual({ kind: 'staging', folder: staged, projectDir: staged });

    signedIn = null;
    expect(app.writeRoot(URL_A)).toEqual({ kind: 'refused', reason: 'staging-unavailable' });
  });

  test('signed out with no synced folder is refused as staging unavailable, and a staging folder that cannot be made is a disk refusal', () => {
    const signedOut = makeHarness();
    signedOut.credential.value = null;
    expect(signedOut.manager.writeRoot(URL_A)).toEqual({
      kind: 'refused',
      reason: 'staging-unavailable',
    });
    expect(signedOut.hosts).toEqual([]);

    const diskFull = makeHarness({
      stagingRoots: {
        locate: (brainUrl, principalId) => stagingRootFor(STAGING_BASE, brainUrl, principalId),
        record: () => {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        },
        recorded: () => false,
        forget: () => {},
        list: () => [],
      },
    });
    expect(diskFull.manager.writeRoot(URL_A)).toEqual({ kind: 'refused', reason: 'disk' });
    expect(diskFull.hosts).toEqual([]);
  });

  test('a synced folder whose brain root cannot be checked refuses the write as a disk refusal without logging its path', () => {
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-write-root-refusal-')));
    onTestFinished(() => rmSync(brainDir, { recursive: true, force: true }));
    const folder = join(brainDir, 'docs');
    mkdirSync(folder);
    mkdirSync(join(brainDir, '.openknowledge'));
    symlinkSync('config.yml', join(brainDir, '.openknowledge', 'config.yml'));
    const errors: unknown[] = [];
    const h = makeHarness({
      logger: {
        info: () => {},
        warn: () => {},
        error: (context, message) => errors.push({ context, message }),
      },
    });
    onTestFinished(() => h.manager.dispose());
    h.bindings.push({ projectUrl: URL_A, folder, principalId: PRINCIPAL_A });

    expect(h.manager.writeRoot(URL_A)).toEqual({ kind: 'refused', reason: 'disk' });
    expect(h.recordedRoots).toEqual([]);
    expect(errors).toEqual([
      {
        context: {
          event: 'folder.policy-root-unavailable',
          brainId: '11111111-1111-4111-8111-111111111111',
          reason: 'unreadable',
          cause: 'ELOOP',
        },
        message:
          'a file for a cloud folder was refused because its project policy root could not be resolved',
      },
    ]);
    expect(JSON.stringify(errors)).not.toContain(brainDir);
  });

  test('Remove and Show in folder look in the synced folder, then in the account staging folder once it exists', async () => {
    const existing = new Set<string>();
    const h = makeHarness({
      realpath: (folder) => {
        if (folder.startsWith(STAGING_BASE) && !existing.has(folder)) {
          throw Object.assign(new Error(`ENOENT: ${folder}`), { code: 'ENOENT' });
        }
        return folder;
      },
    });

    expect(h.manager.assetRoots(URL_A)).toEqual([]);
    existing.add(STAGED_A);
    expect(h.manager.assetRoots(URL_A)).toEqual([{ kind: 'staging', folder: STAGED_A }]);
    expect(h.hosts).toEqual([]);

    await bindAndSettle(h);
    expect(h.manager.assetRoots(URL_A)).toEqual([
      { kind: 'folder', folder: '/Users/me/Documents/Notes' },
      { kind: 'staging', folder: STAGED_A },
    ]);

    h.credential.value = null;
    expect(h.manager.assetRoots(URL_A)).toEqual([
      { kind: 'folder', folder: '/Users/me/Documents/Notes' },
    ]);
  });

  test('a staging folder that cannot be resolved for a reason other than being absent fails the lookup instead of hiding the folder', () => {
    const h = makeHarness({
      realpath: (folder) => {
        if (folder.startsWith(STAGING_BASE)) {
          throw Object.assign(new Error(`EACCES: ${folder}`), { code: 'EACCES' });
        }
        return folder;
      },
    });

    expect(() => h.manager.assetRoots(URL_A)).toThrow('EACCES');
  });
});

describe('pending uploads when the account leaves', () => {
  test.each(['access-lost', 'error'] as const)(
    'a credential lost in the %s phase parks the synced folder, keeps its files and has its daemon owe the open uploads before it stops',
    async (phase) => {
      const h = makeHarness();
      const host = await bindAndSettle(h);
      h.deps.handoffs.hold(URL_A, NOTES_ROOT, { ...STAGED_HANDOFF, relPath: 'kept.png' });
      h.credential.value = null;

      h.authListeners[0]?.(authState(phase));
      await vi.waitFor(() =>
        expect(h.manager.getState(URL_A)).toMatchObject({
          phase: 'paused',
          pauseReason: 'signed-out',
        }),
      );

      await vi.waitFor(() =>
        expect(host.received).toContainEqual({ type: 'shutdown', oweEnds: true }),
      );
      expect(h.bindings).toHaveLength(1);
      expect(h.deps.handoffs.pending(URL_A, NOTES_ROOT).map((kept) => kept.relPath)).toEqual([
        'kept.png',
      ]);
      expect(host.received.filter((message) => message.type === 'credential')).toEqual([]);
    },
  );

  test('a staging daemon whose credential is lost owes its open uploads before it stops', async () => {
    const h = makeHarness();
    h.manager.ensureStaging(URL_A);
    const host = await startedHost(h, 0);

    h.credential.value = null;
    for (const listener of h.authListeners) listener(authState('access-lost'));

    await vi.waitFor(() =>
      expect(host.received).toContainEqual({ type: 'shutdown', oweEnds: true }),
    );
  });

  test('a sign-out ends the uploads of the departing account in its synced folder and staging daemons with the chosen mode, and the park that follows does not owe them again', async () => {
    const h = makeHarness();
    const bound = await bindAndSettle(h);
    h.manager.ensureStaging(URL_A);
    const staged = await startedHost(h, 1);

    const ending = h.manager.endUploadsForSignOut(URL_A, 'discard');
    for (const host of [bound, staged]) {
      const [command] = await vi.waitFor(() => {
        const sent = commandsOf(host, 'end-uploads');
        expect(sent).toHaveLength(1);
        return sent;
      });
      expect(command?.command).toEqual({ kind: 'end-uploads', mode: 'discard' });
      answerCommand(host, command as HostCommand, {
        kind: 'ended',
        ended: 1,
        unreachable: 0,
        refused: 0,
        owed: 0,
      });
    }
    await ending;

    await h.manager.pauseForSignOut(URL_A);
    h.credential.value = null;
    for (const listener of h.authListeners) listener(authState('idle'));
    await vi.waitFor(() => expect(shutDown(staged)).toBe(true));

    for (const host of [bound, staged]) {
      expect(host.received.filter((message) => message.type === 'shutdown')).toEqual([
        { type: 'shutdown' },
      ]);
    }
  });

  test.each([
    ['goes unanswered', undefined],
    ['is refused', 'not-ready'],
  ] as const)(
    'a sign-out whose end command %s still has the daemon owe the open uploads when it stops',
    async (_label, refusal) => {
      const h = makeHarness({ commandTimeoutMs: refusal === undefined ? 1 : 30_000 });
      const host = await bindAndSettle(h);

      const ending = h.manager.endUploadsForSignOut(URL_A, 'discard');
      const command = await vi.waitFor(() => {
        const sent = commandsOf(host, 'end-uploads');
        expect(sent).toHaveLength(1);
        return sent[0] as HostCommand;
      });
      if (refusal !== undefined) {
        host.send({ type: 'command-result', id: command.id, ok: false, error: refusal });
      }
      await ending;

      await h.manager.pauseForSignOut(URL_A);
      h.credential.value = null;
      for (const listener of h.authListeners) listener(authState('idle'));
      await vi.waitFor(() => expect(shutDown(host)).toBe(true));

      expect(host.received.filter((message) => message.type === 'shutdown')).toEqual([
        { type: 'shutdown', oweEnds: true },
      ]);
    },
  );

  test('a park while the daemon is already stopped does not make a later ordinary stop owe ends', async () => {
    const h = makeHarness();
    const first = await bindAndSettle(h);
    h.credential.value = null;
    h.authListeners[0]?.(authState('access-lost'));
    await vi.waitFor(() => expect(shutDown(first)).toBe(true));
    await h.manager.pauseForSignOut(URL_A);

    h.credential.value = SESSION;
    signIn(h, PRINCIPAL_A);
    const second = await startedHost(h, 1);
    await h.manager.unbind(URL_A);

    expect(second.received.filter((message) => message.type === 'shutdown')).toEqual([
      { type: 'shutdown' },
    ]);
  });

  test('sign-out with a synced folder whose daemon is not running still ends or owes its open uploads', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: NOTES_ROOT.folder,
      principalId: PRINCIPAL_A,
      undrained: true,
    });

    const ending = h.manager.endUploadsForSignOut(URL_A, 'abandon');
    const host = await startedHost(h, 0);
    const command = await vi.waitFor(() => {
      const sent = commandsOf(host, 'end-uploads');
      expect(sent).toHaveLength(1);
      return sent[0] as HostCommand;
    });
    answerCommand(host, command, { kind: 'ended', ended: 0, unreachable: 1, refused: 0, owed: 1 });
    await ending;

    expect(host.lastInit).toMatchObject({
      folder: NOTES_ROOT.folder,
      mode: 'two-way',
      principalId: PRINCIPAL_A,
    });
    expect(command.command).toEqual({ kind: 'end-uploads', mode: 'abandon' });
    h.credential.value = null;
    for (const listener of h.authListeners) listener(authState('idle'));
    await vi.waitFor(() => expect(shutDown(host)).toBe(true));
    expect(host.received.filter((message) => message.type === 'shutdown')).toEqual([
      { type: 'shutdown' },
    ]);
  });

  test('a resumed brain whose staged uploads waited for sign-in starts its staging daemon once signed in', async () => {
    const h = makeHarness();
    h.deps.stagingRoots.record(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));
    h.credential.value = null;
    await h.manager.resumeForBrain(URL_A);
    expect(h.hosts).toEqual([]);

    h.credential.value = SESSION;
    for (const listener of h.authListeners) listener(authState('authenticated'));

    const host = await startedHost(h, 0);
    expect(host.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
  });

  test('a hand-off queued while signed out reaches the staging daemon that starts once the account signs in, with no resume of the brain', async () => {
    const h = makeHarness();
    h.deps.stagingRoots.record(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));
    h.principal.value = null;
    h.credential.value = null;
    await expect(h.manager.uploadNow(URL_A, STAGED_HANDOFF, STAGED_ROOT)).resolves.toBe('queued');
    expect(h.hosts).toEqual([]);

    h.credential.value = SESSION;
    signIn(h, PRINCIPAL_A);

    const host = await startedHost(h, 0);
    expect(host.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    expect(
      uploadNowCommands(host).map((message) => message.type === 'command' && message.command),
    ).toEqual([{ kind: 'upload-now', ...STAGED_HANDOFF }]);
  });

  test('a brain not signed in this session is signed in without a window before its stopped staging daemon is started to end its uploads', async () => {
    const signedInWithoutWindow: string[] = [];
    const h = makeHarness({
      signInWithoutWindow: async (brainUrl) => {
        signedInWithoutWindow.push(brainUrl);
        h.credential.value = SESSION;
        return 'signed-in';
      },
    });
    h.deps.stagingRoots.record(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));
    h.credential.value = null;

    const ending = h.manager.endUploadsForSignOut(URL_A, 'discard');
    const host = await startedHost(h, 0);
    const command = await vi.waitFor(() => {
      const sent = commandsOf(host, 'end-uploads');
      expect(sent).toHaveLength(1);
      return sent[0] as HostCommand;
    });
    answerCommand(host, command, { kind: 'ended', ended: 1, unreachable: 0, refused: 0, owed: 0 });
    await ending;

    expect(signedInWithoutWindow).toEqual([URL_A]);
    expect(host.lastInit).toMatchObject({ folder: STAGED_A, mode: 'upload-only' });
    expect(command.command).toEqual({ kind: 'end-uploads', mode: 'discard' });
  });

  test('when the brain cannot be signed in without a window, a stopped daemon is not started and sign-out goes on', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: NOTES_ROOT.folder,
      principalId: PRINCIPAL_A,
      undrained: true,
    });
    h.credential.value = null;

    await h.manager.endUploadsForSignOut(URL_A, 'abandon');

    expect(h.windowlessSignIns).toEqual([URL_A]);
    expect(h.hosts).toEqual([]);
  });

  test('a windowless sign-in that lands on another account starts nothing of either account', async () => {
    const h = makeHarness({
      custodyState: async () => 'present',
      signInWithoutWindow: async () => {
        h.principal.value = 'principal-b';
        h.credential.value = SESSION;
        return 'signed-in';
      },
    });
    h.bindings.push({
      projectUrl: URL_A,
      folder: NOTES_ROOT.folder,
      principalId: PRINCIPAL_A,
      undrained: true,
    });
    h.deps.stagingRoots.record(stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A));
    h.credential.value = null;

    await h.manager.endUploadsForSignOut(URL_A, 'abandon');

    expect(h.hosts).toEqual([]);
    expect(h.recordedRoots.map((root) => root.root)).toEqual([
      stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A).root,
    ]);
  });

  test('a stopped folder with nothing left to upload, or one bound by another account, is not started at sign-out', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({ projectUrl: URL_A, folder: NOTES_ROOT.folder, principalId: PRINCIPAL_A });
    h.credential.value = null;

    await h.manager.endUploadsForSignOut(URL_A, 'abandon');

    expect(h.windowlessSignIns).toEqual([]);

    h.bindings.push({
      projectUrl: URL_A,
      folder: '/Users/me/Documents/Theirs',
      principalId: 'principal-b',
      undrained: true,
    });
    h.deps.stagingRoots.record(stagingRootFor(STAGING_BASE, URL_A, 'principal-b'));
    h.credential.value = SESSION;

    await h.manager.endUploadsForSignOut(URL_A, 'abandon');

    expect(h.hosts).toEqual([]);
    expect(h.windowlessSignIns).toEqual([]);
  });

  test('a hand-off still waiting for a stopped synced folder is reason enough to start it for the end step', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({ projectUrl: URL_A, folder: NOTES_ROOT.folder, principalId: PRINCIPAL_A });
    h.deps.handoffs.hold(URL_A, NOTES_ROOT, { ...STAGED_HANDOFF, relPath: 'waiting.png' });

    const ending = h.manager.endUploadsForSignOut(URL_A, 'abandon');
    const host = await startedHost(h, 0);
    const command = await vi.waitFor(() => {
      const sent = commandsOf(host, 'end-uploads');
      expect(sent).toHaveLength(1);
      return sent[0] as HostCommand;
    });
    answerCommand(host, command, { kind: 'ended', ended: 0, unreachable: 0, refused: 0, owed: 0 });
    await ending;

    const sent = host.received.flatMap((message) =>
      message.type === 'command' ? [message.command.kind] : [],
    );
    expect(sent.indexOf('upload-now')).toBeGreaterThanOrEqual(0);
    expect(sent.indexOf('upload-now')).toBeLessThan(sent.indexOf('end-uploads'));
  });

  test('a daemon started for the end step that exits before it is ready is given up on, and sign-out goes on', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    h.bindings.push({
      projectUrl: URL_A,
      folder: NOTES_ROOT.folder,
      principalId: PRINCIPAL_A,
      undrained: true,
    });

    const ending = h.manager.endUploadsForSignOut(URL_A, 'abandon');
    const host = await vi.waitFor(() => {
      const forked = h.hosts[0];
      if (forked === undefined) throw new Error('host 0 was not forked yet');
      return forked;
    });
    host.exit(1);
    await ending;

    expect(commandsOf(host, 'end-uploads')).toEqual([]);
  });

  test('a sign-out while another account is signed in sends no end command to the still running daemon of the first account', async () => {
    const h = makeHarness({ commandTimeoutMs: 1 });
    const first = await bindAndSettle(h);
    h.principal.value = 'principal-b';

    await h.manager.endUploadsForSignOut(URL_A, 'discard');

    expect(shutDown(first)).toBe(false);
    expect(commandsOf(first, 'end-uploads')).toEqual([]);
  });

  test('the roots of an account are its own synced folder and its staging folder once that exists, never another account’s', async () => {
    const existing = new Set<string>();
    const h = makeHarness({
      realpath: (folder) => {
        if (folder.startsWith(STAGING_BASE) && !existing.has(folder)) {
          throw Object.assign(new Error(`no such folder ${folder}`), { code: 'ENOENT' });
        }
        return folder;
      },
    });
    await bindAndSettle(h);

    expect(h.manager.accountRoots(URL_A, PRINCIPAL_A)).toEqual([NOTES_ROOT]);

    existing.add(STAGED_A);
    expect(h.manager.accountRoots(URL_A, PRINCIPAL_A)).toEqual([NOTES_ROOT, STAGED_ROOT]);
    const otherStaging = stagingRootFor(STAGING_BASE, URL_A, 'principal-b').folder;
    existing.add(otherStaging);
    expect(h.manager.accountRoots(URL_A, 'principal-b')).toEqual([
      { kind: 'staging', folder: otherStaging },
    ]);
  });

  test('the roots this device keeps for a brain are named by the account that owns them, with no account signed in: a synced folder by its binding account, an unclaimed one by none, and each recorded staging folder on disk by its account segment', () => {
    const shared = '/Users/me/Documents/Shared';
    const theirs = stagingRootFor(STAGING_BASE, URL_A, 'principal-b');
    const vanished = stagingRootFor(STAGING_BASE, URL_A, 'principal-c');
    const unrecorded = stagingRootFor(STAGING_BASE, URL_A, 'principal-d');
    const otherBrain = stagingRootFor(STAGING_BASE, URL_SYNCED, PRINCIPAL_A);
    const onDisk = new Set([STAGED_A, theirs.folder, unrecorded.folder, otherBrain.folder]);
    const h = makeHarness({
      currentPrincipal: () => null,
      realpath: (folder) => {
        if (!folder.startsWith(STAGING_BASE)) return folder;
        if (!onDisk.has(folder)) {
          throw Object.assign(new Error(`no such folder ${folder}`), { code: 'ENOENT' });
        }
        return `/private${folder}`;
      },
    });
    h.bindings.push(
      { projectUrl: URL_A, folder: NOTES_ROOT.folder, principalId: PRINCIPAL_A },
      { projectUrl: URL_A, folder: shared, principalId: null },
      { projectUrl: URL_SYNCED, folder: SYNCED_FOLDER, principalId: PRINCIPAL_A },
    );
    h.recordedRoots.push(
      otherBrain,
      stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A),
      theirs,
      vanished,
    );

    expect(h.manager.ownedRoots(URL_A)).toEqual([
      { kind: 'folder', folder: NOTES_ROOT.folder, account: stagingAccountOf(URL_A, PRINCIPAL_A) },
      { kind: 'folder', folder: shared, account: null },
      {
        kind: 'staging',
        folder: `/private${STAGED_A}`,
        account: stagingAccountOf(URL_A, PRINCIPAL_A),
      },
      {
        kind: 'staging',
        folder: `/private${theirs.folder}`,
        account: stagingAccountOf(URL_A, 'principal-b'),
      },
    ]);
  });
});

describe('a synced folder whose daemon has work left', () => {
  const NOTES_BINDING = {
    projectUrl: URL_A,
    folder: '/Users/me/Documents/Notes',
    principalId: PRINCIPAL_A,
  } as const;

  async function resumedHost(h: Harness): Promise<FakeHost> {
    h.bindings.push({ ...NOTES_BINDING });
    await h.manager.resumeForBrain(URL_A);
    const host = h.hosts[0];
    if (host === undefined) throw new Error('no host was forked');
    settle(host);
    return host;
  }

  test('a report of an upload or link record left marks the binding undrained once, a drained report clears it, and neither pushes folder state to windows or asks for a drain check', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    const host = await resumedHost(h);
    const pushed = h.events.length;

    host.send({ type: 'event', event: { kind: 'undrained' } });
    host.send({ type: 'event', event: { kind: 'undrained' } });
    expect(h.bindings).toEqual([{ ...NOTES_BINDING, undrained: true }]);

    host.send({ type: 'event', event: { kind: 'drained' } });
    host.send({ type: 'event', event: { kind: 'drained' } });
    expect(h.bindings).toEqual([NOTES_BINDING]);

    expect(h.undrainedWrites).toEqual([true, false]);
    expect(h.events).toHaveLength(pushed);
    expect(commandsOf(host, 'drain-check')).toEqual([]);
  });

  test('a staging daemon reporting work left marks no synced folder of the same brain', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    await resumedHost(h);
    h.manager.ensureStaging(URL_A);
    const staging = await startedHost(h, 1);

    staging.send({ type: 'event', event: { kind: 'undrained' } });

    expect(staging.lastInit).toMatchObject({ mode: 'upload-only' });
    expect(h.bindings).toEqual([NOTES_BINDING]);
    expect(h.undrainedWrites).toEqual([]);
  });

  test('unbinding a folder marked undrained forgets the mark with the binding, and a later report from its daemon marks nothing', async () => {
    const h = makeHarness({ custodyState: async () => 'present' });
    const host = await resumedHost(h);
    host.send({ type: 'event', event: { kind: 'undrained' } });
    expect(h.bindings).toEqual([{ ...NOTES_BINDING, undrained: true }]);

    await h.manager.unbind(URL_A);
    host.send({ type: 'event', event: { kind: 'undrained' } });

    expect(h.bindings).toEqual([]);
    expect(h.undrainedWrites).toEqual([true]);
  });
});

function unforkable() {
  const hosts: FakeHost[] = [];
  let recovered = false;
  return {
    hosts,
    recover: () => {
      recovered = true;
    },
    forkHost: (): FakeHost => {
      if (!recovered) throw new Error('spawn EAGAIN');
      const host = new FakeHost();
      hosts.push(host);
      return host;
    },
  };
}

function destinationFixture() {
  const locations = new Map<string, string>();
  const earlier = new Map<string, string>();
  const existing = new Set(['/Users/me']);
  const workspace = { origin: 'https://cloud.example', workspaceId: 'workspace-1', name: 'Team' };
  const deps: NonNullable<FolderBindingManagerDeps['destination']> = {
    home: () => '/Users/me',
    workspace: async () => workspace,
    remembered: (ws) => locations.get(ws.workspaceId),
    remember: (ws, parent) => {
      if (parent === undefined) locations.delete(ws.workspaceId);
      else locations.set(ws.workspaceId, parent);
    },
    earlier: (url, principal) => earlier.get(JSON.stringify([url, principal])),
    exists: (folder) => existing.has(folder),
  };
  return { deps, locations, earlier, existing };
}

describe('folder destinations', () => {
  test.each(['local', 'api'] as const)(
    'suggestion diagnostics separate %s errors without raw messages',
    async (kind) => {
      const d = destinationFixture();
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'except-outputs',
        origin: 'https://cloud.example',
        fetch: async () =>
          Response.json(
            {
              code: 'INTERNAL_SERVER_ERROR',
              message: '/private/synthetic/location',
            },
            { status: 500 },
          ),
      });
      const h = makeHarness({
        destination: {
          ...d.deps,
          workspace: async () => {
            if (kind === 'local') throw new TypeError('/private/synthetic/location');
            await api.workspaces.list({});
            throw new Error('Synthetic API failure did not reject');
          },
        },
      });
      expect(await h.manager.suggestFolder(URL_A, 'Notes')).toEqual({
        ok: false,
        reason: 'lookup',
      });
      expect(h.warnings).toContainEqual({
        context: {
          projectUrl: URL_A,
          outcome: 'failure',
          reason: kind === 'local' ? 'unexpected' : 'internal',
        },
        message: 'cloud folder suggestion',
      });
      expect(JSON.stringify(h.warnings)).not.toContain('/private/synthetic/location');
    },
  );

  test.each(['success', 'failure'] as const)(
    'bind diagnostics use fixed outcome and separate reason: %s',
    async (outcome) => {
      const info = vi.fn();
      const h = makeHarness({ logger: { info, warn: () => {}, error: () => {} } });
      try {
        const result = await h.manager.bind(
          URL_A,
          'Notes',
          outcome === 'success' ? '/chosen/Notes' : 'relative',
        );
        expect(result.ok).toBe(outcome === 'success');
        expect(info).toHaveBeenCalledWith(
          {
            projectUrl: URL_A,
            choice: 'suggested',
            outcome,
            ...(outcome === 'failure' ? { reason: 'error' } : {}),
          },
          'cloud folder bind',
        );
      } finally {
        await h.manager.stopAll();
      }
    },
  );

  test('a failed workspace lookup still picks at home and binds without changing location memory', async () => {
    const d = destinationFixture();
    d.locations.set('workspace-1', '/remembered');
    const promptFolder = vi.fn(async () => '/custom/Notes');
    const h = makeHarness({
      destination: {
        ...d.deps,
        workspace: async () => {
          throw new FolderWorkspaceUnavailableError();
        },
      },
      promptFolder,
    });
    try {
      expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: '/custom/Notes' });
      expect(promptFolder).toHaveBeenCalledWith({ projectUrl: URL_A, defaultPath: '/Users/me' });
      expect(d.locations.get('workspace-1')).toBe('/remembered');
      expect(h.warnings).toContainEqual({
        context: { projectUrl: URL_A, reason: 'workspace-unavailable', operation: 'picker-start' },
        message: 'cloud folder destination lookup failed',
      });
    } finally {
      await h.manager.stopAll();
    }
  });

  test.each(['earlier', 'change'] as const)(
    'eligible %s picks overlap workspace memory lookup with document preflight before commit',
    async (kind) => {
      const d = destinationFixture();
      d.earlier.set(JSON.stringify([URL_A, PRINCIPAL_A]), '/old/Notes');
      d.existing.add('/old/Notes');
      const entered = Promise.withResolvers<void>();
      const documents = Promise.withResolvers<boolean>();
      const workspaceResult = Promise.withResolvers<Awaited<ReturnType<typeof d.deps.workspace>>>();
      const workspace = vi.fn(() => workspaceResult.promise);
      let hold = false;
      const h = makeHarness({
        destination: { ...d.deps, workspace },
        promptFolder: async () => {
          expect(workspace).not.toHaveBeenCalled();
          return '/custom/Notes';
        },
        hasCloudDocuments: async () => {
          if (!hold) return true;
          entered.resolve();
          return documents.promise;
        },
      });
      if (kind === 'change') await h.manager.bind(URL_A, 'Notes', '/old/Notes');
      hold = true;
      const binding =
        kind === 'change' ? h.manager.change(URL_A, 'Notes') : h.manager.bind(URL_A, 'Notes');
      try {
        await entered.promise;
        expect(workspace).toHaveBeenCalledTimes(1);
        expect(d.locations.size).toBe(0);
        expect(h.bindings.map((entry) => entry.folder)).toEqual(
          kind === 'change' ? ['/old/Notes'] : [],
        );
        documents.resolve(true);
        workspaceResult.resolve(await d.deps.workspace(URL_A));
        expect(await binding).toEqual({ ok: true, folder: '/custom/Notes' });
        expect(d.locations.get('workspace-1')).toBe('/custom');
      } finally {
        documents.resolve(true);
        workspaceResult.resolve(await d.deps.workspace(URL_A));
        await binding;
        await h.manager.stopAll();
      }
    },
  );

  test('a custom empty folder is remembered when the default workspace parent does not exist', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-destination-')));
    const picked = join(home, 'custom', 'Notes');
    mkdirSync(picked, { recursive: true });
    const d = destinationFixture();
    const h = makeHarness({
      destination: { ...d.deps, home: () => home, exists: existsSync },
      defaultFolderParent: () => join(home, 'Documents'),
      promptFolder: async () => picked,
      realpath: realpathSync,
    });
    try {
      expect(existsSync(join(home, 'OpenKnowledge', 'Team'))).toBe(false);
      expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: picked });
      expect(await h.manager.suggestFolder(URL_A, 'Next')).toEqual({
        ok: true,
        folder: join(home, 'custom', 'Next'),
        source: 'remembered',
      });
    } finally {
      await h.manager.stopAll();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('picker binding resolves workspace once before commit and records no extra suggestion', async () => {
    const d = destinationFixture();
    let h: Harness;
    const workspace = vi.fn(async (brainUrl: string) => {
      expect(h.bindings).toEqual([]);
      return d.deps.workspace(brainUrl);
    });
    const info = vi.fn();
    h = makeHarness({
      destination: { ...d.deps, workspace },
      promptFolder: async () => '/custom/Notes',
      logger: { info, warn: () => {}, error: () => {} },
    });
    expect((await h.manager.bind(URL_A, 'Notes')).ok).toBe(true);
    expect(workspace).toHaveBeenCalledTimes(1);
    expect(d.locations.get('workspace-1')).toBe('/custom');
    expect(info.mock.calls.filter((call) => call[1] === 'cloud folder suggestion')).toEqual([]);
    expect(info.mock.calls.filter((call) => call[1] === 'folder suggestion')).toEqual([]);
    await h.manager.stopAll();
  });

  test('suggests the default without creating folders or opening the picker', async () => {
    const destination = destinationFixture();
    const promptFolder = vi.fn(async () => null);
    const h = makeHarness({ destination: destination.deps, promptFolder });
    expect(await h.manager.suggestFolder(URL_A, 'Notes')).toEqual({
      ok: true,
      folder: '/Users/me/OpenKnowledge/Team/Notes',
      source: 'default',
    });
    expect(h.createdDirs.size).toBe(0);
    expect(promptFolder).not.toHaveBeenCalled();
  });

  test('earlier folder takes precedence and needs no workspace lookup, scoped to account', async () => {
    const d = destinationFixture();
    d.earlier.set(JSON.stringify([URL_A, PRINCIPAL_A]), '/old/Notes');
    d.existing.add('/old/Notes');
    const workspace = vi.fn(async () => {
      throw new Error('offline');
    });
    const h = makeHarness({ destination: { ...d.deps, workspace } });
    expect(await h.manager.suggestFolder(URL_A, 'Notes')).toEqual({
      ok: true,
      folder: '/old/Notes',
      source: 'earlier',
    });
    expect(workspace).not.toHaveBeenCalled();
    h.principal.value = 'other';
    expect(await h.manager.suggestFolder(URL_A, 'Notes')).toEqual({ ok: false, reason: 'lookup' });
  });

  test('deleted earlier folder falls through; missing remembered location is named and kept', async () => {
    const d = destinationFixture();
    d.earlier.set(JSON.stringify([URL_A, PRINCIPAL_A]), '/gone/Notes');
    d.locations.set('workspace-1', '/drive/Team');
    const h = makeHarness({ destination: d.deps });
    expect(await h.manager.suggestFolder(URL_A, 'Notes')).toMatchObject({
      source: 'default',
      unavailableLocation: '/drive/Team',
    });
    expect(d.locations.get('workspace-1')).toBe('/drive/Team');
    d.existing.add('/drive/Team');
    expect(await h.manager.suggestFolder(URL_A, 'Notes')).toEqual({
      ok: true,
      folder: '/drive/Team/Notes',
      source: 'remembered',
    });
  });

  test('legacy Documents folder is offered only with this brain custody', async () => {
    const d = destinationFixture();
    d.existing.add('/Users/me/Documents/Notes');
    const h = makeHarness({ destination: d.deps, custodyState: async () => 'present' });
    expect(await h.manager.suggestFolder(URL_A, 'Notes')).toMatchObject({
      source: 'earlier',
      folder: '/Users/me/Documents/Notes',
    });
    const other = makeHarness({ destination: d.deps });
    expect(await other.manager.suggestFolder(URL_A, 'Notes')).toMatchObject({ source: 'default' });
  });

  test.each(['../relative', 'relative', '/bad\0folder'])(
    'refuses malformed explicit folder %s before picker or admission',
    async (folder) => {
      const promptFolder = vi.fn(async () => null);
      const h = makeHarness({ promptFolder });
      expect(await h.manager.bind(URL_A, 'Notes', folder)).toMatchObject({ ok: false });
      expect(promptFolder).not.toHaveBeenCalled();
      expect(h.createdDirs.size).toBe(0);
    },
  );

  test('explicit absolute folder binds exactly that path without a picker or workspace memory update', async () => {
    const d = destinationFixture();
    const promptFolder = vi.fn(async () => null);
    const h = makeHarness({ destination: d.deps, promptFolder });
    expect(await h.manager.bind(URL_A, 'Notes', '/chosen/Notes')).toEqual({
      ok: true,
      folder: '/chosen/Notes',
    });
    expect(promptFolder).not.toHaveBeenCalled();
    expect(d.locations.size).toBe(0);
    await h.manager.stopAll();
  });

  test.each(['free', 'exists-empty', 'exists-nonempty'] as const)(
    'remembers only new or empty picked folders: %s',
    async (state) => {
      const d = destinationFixture();
      const h = makeHarness({
        destination: d.deps,
        promptFolder: async () => '/custom/Notes',
        folderState: () => state,
        custodyState: async () => 'present',
      });
      expect((await h.manager.bind(URL_A, 'Notes')).ok).toBe(true);
      expect(d.locations.get('workspace-1')).toBe(
        state === 'exists-nonempty' ? undefined : '/custom',
      );
      await h.manager.stopAll();
    },
  );

  test('picking the default workspace folder clears remembered location', async () => {
    const d = destinationFixture();
    d.locations.set('workspace-1', '/custom');
    const h = makeHarness({
      destination: d.deps,
      promptFolder: async () => '/Users/me/OpenKnowledge/Team/Notes',
    });
    await h.manager.bind(URL_A, 'Notes');
    expect(d.locations.size).toBe(0);
    await h.manager.stopAll();
  });

  test('picking the canonical default clears memory when the home traverses a symlink', async () => {
    const d = destinationFixture();
    const defaultParent = '/Users/me/OpenKnowledge/Team';
    const canonicalParent = '/private/Users/me/OpenKnowledge/Team';
    d.existing.add(defaultParent);
    d.locations.set('workspace-1', '/custom');
    const h = makeHarness({
      destination: d.deps,
      promptFolder: async () => `${canonicalParent}/Notes`,
      realpath: (folder) => (folder === defaultParent ? canonicalParent : folder),
    });
    expect((await h.manager.bind(URL_A, 'Notes')).ok).toBe(true);
    expect(d.locations.size).toBe(0);
    await h.manager.stopAll();
  });

  test.each([undefined, '/existing/app/team/project'])(
    'failed bind cleans only its new empty folders, deepest first (explicit=%s)',
    async (explicit) => {
      const removed: string[] = [];
      const h = makeHarness({
        promptFolder: async () => '/existing/app/team/project',
        folderState: () => 'free',
        statKind: (folder) => (folder.startsWith('/existing/') ? 'missing' : 'directory'),
        folderCreation: {
          create: () => true,
          removeEmpty: (folder) => {
            removed.push(folder);
          },
        },
        discoverBrainRoot: async () => 'inside-project',
      });
      expect(await h.manager.bind(URL_A, 'Notes', explicit)).toMatchObject({
        ok: false,
        reason: 'inside-project',
      });
      expect(removed).toEqual([
        '/existing/app/team/project',
        '/existing/app/team',
        '/existing/app',
      ]);
    },
  );

  test('failed bind never removes a pre-existing empty folder', async () => {
    const removed: string[] = [];
    const h = makeHarness({
      folderState: () => 'exists-empty',
      folderCreation: {
        create: () => true,
        removeEmpty: (folder) => {
          removed.push(folder);
        },
      },
      discoverBrainRoot: async () => 'inside-project',
    });
    await h.manager.bind(URL_A, 'Notes', '/existing');
    expect(removed).toEqual([]);
  });

  test.each(['CON', 'con.txt', 'LPT9', 'NUL', 'a/b:c*?"<>|', ' . ', 'x\u0001y', ' .name. '])(
    'sanitizes cross-platform name %s',
    (name) => {
      const safe = folderNameFromBrain(name);
      expect(safe.length).toBeGreaterThan(0);
      expect(safe).not.toMatch(/[/\\:*?"<>]|^[ .]|[ .]$/);
      expect(safe).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i);
    },
  );
});

test('partial folder creation failure cleans already-created ancestors', async () => {
  const removed: string[] = [];
  const h = makeHarness({
    folderState: () => 'free',
    statKind: (folder) => (folder.startsWith('/existing/') ? 'missing' : 'directory'),
    folderCreation: {
      create: (folder) => {
        if (folder.endsWith('/project')) throw new Error('Permission denied');
        return true;
      },
      removeEmpty: (folder) => {
        removed.push(folder);
      },
    },
  });
  expect(await h.manager.bind(URL_A, 'Notes', '/existing/app/team/project')).toMatchObject({
    ok: false,
    reason: 'error',
  });
  expect(removed).toEqual(['/existing/app/team', '/existing/app']);
});

test('cleanup never removes a directory created concurrently by someone else and tolerates new contents', async () => {
  const removed: string[] = [];
  const h = makeHarness({
    folderState: () => 'free',
    statKind: (folder) => (folder.startsWith('/existing/') ? 'missing' : 'directory'),
    folderCreation: {
      create: (folder) => !folder.endsWith('/app'),
      removeEmpty: (folder) => {
        removed.push(folder);
        if (folder.endsWith('/project'))
          throw Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' });
      },
    },
    discoverBrainRoot: async () => 'inside-project',
  });
  await h.manager.bind(URL_A, 'Notes', '/existing/app/team/project');
  expect(removed).toEqual(['/existing/app/team/project', '/existing/app/team']);
});

test.each(['contents-arrived', 'removed-meanwhile'] as const)(
  'cleanup diagnostics classify filesystem changes without logging paths: %s',
  async (change) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-cleanup-')));
    const picked = join(home, 'Notes');
    const h = makeHarness({
      folderState: () => 'free',
      realpath: realpathSync,
      folderCreation: {
        create: (folder) => {
          mkdirSync(folder);
          return true;
        },
        removeEmpty: rmdirSync,
      },
      discoverBrainRoot: async (folder) => {
        expect(folder).toBe(picked);
        expect(existsSync(picked)).toBe(true);
        if (change === 'contents-arrived') writeFileSync(join(picked, 'new-file.md'), 'owned');
        else rmdirSync(picked);
        return 'inside-project';
      },
    });
    try {
      expect(await h.manager.bind(URL_A, 'Notes', picked)).toMatchObject({
        ok: false,
        reason: 'inside-project',
      });
      const cleanupWarnings = h.warnings.filter(
        (entry) => entry.message === 'cloud folder cleanup skipped',
      );
      expect(cleanupWarnings).toEqual(
        change === 'contents-arrived'
          ? []
          : [
              {
                context: { projectUrl: URL_A, reason: 'missing' },
                message: 'cloud folder cleanup skipped',
              },
            ],
      );
      expect(JSON.stringify(h.warnings)).not.toContain(home);
      if (change === 'contents-arrived') expect(existsSync(join(picked, 'new-file.md'))).toBe(true);
    } finally {
      await h.manager.stopAll();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('Change folder keeps the adjacent picker default and remembers a successful new pick', async () => {
  const d = destinationFixture();
  const promptFolder = vi.fn(async () => '/new-parent/Notes');
  const h = makeHarness({ destination: d.deps, promptFolder });
  await h.manager.bind(URL_A, 'Notes', '/current/Notes');
  expect(await h.manager.change(URL_A, 'Notes')).toEqual({ ok: true, folder: '/new-parent/Notes' });
  expect(promptFolder).toHaveBeenCalledWith({ projectUrl: URL_A, defaultPath: '/current/Notes' });
  expect(d.locations.get('workspace-1')).toBe('/new-parent');
  await h.manager.stopAll();
});

test.each(['COM¹', 'LPT².txt', 'CONIN$', 'CONOUT$'])(
  'protects additional Windows device name %s',
  (name) => {
    expect(folderNameFromBrain(name)).toBe(`_${name}`);
  },
);

test.each([undefined, '/home/test/Notes'])(
  'bind destination survives the host JSON relay: %s',
  async (folder) => {
    const h = makeHarness();
    const expectedArgs = folder === undefined ? [URL_A, 'Notes'] : [URL_A, 'Notes', folder];
    const remote = createRemoteFolderBindingManager({
      roots: h.deps,
      subscribe: () => () => {},
      request: async (kind, params) => {
        expect(kind).toBe('folder');
        expect(JSON.parse(JSON.stringify(params))).toEqual({ method: 'bind', args: expectedArgs });
        return { value: { ok: false, reason: 'cancelled', message: 'No folder was chosen.' } };
      },
    });
    await expect(remote.bind(URL_A, 'Notes', folder)).resolves.toMatchObject({
      reason: 'cancelled',
    });
    remote.dispose();
  },
);

test('a state announced while a refresh is in flight outlives that refresh', async () => {
  const h = makeHarness();
  await bindAndSettle(h);
  const earlier = h.manager.getState(URL_A);
  h.hosts[0]?.send({
    type: 'event',
    event: { kind: 'pushed', documentPath: 'a', relPath: 'a.md' },
  });
  const fresh = h.manager.getState(URL_A);
  if (earlier === null || fresh === null) throw new Error('the bound folder has no state');
  expect(fresh).not.toEqual(earlier);
  let deliver: (event: FolderRelayEvent) => void = () => {};
  const listing = Promise.withResolvers<unknown>();
  const remote = createRemoteFolderBindingManager({
    roots: h.deps,
    subscribe: (listener) => {
      deliver = listener;
      return () => {};
    },
    request: () => listing.promise,
  });
  deliver({ kind: 'state', projectUrl: URL_A, state: earlier });

  const refreshed = remote.refresh();
  deliver({ kind: 'state', projectUrl: URL_A, state: fresh });
  listing.resolve([]);
  await refreshed;

  expect(remote.getState(URL_A)).toEqual(fresh);
  remote.dispose();
});

test('a refresh tells listeners about each folder state it adopts, and keeps a listed null silent', async () => {
  const h = makeHarness();
  await bindAndSettle(h);
  const earlier = h.manager.getState(URL_A);
  if (earlier === null) throw new Error('the bound folder has no state');
  const moved: CloudFolderState = { ...earlier, folder: `${earlier.folder}-elsewhere` };
  let deliver: (event: FolderRelayEvent) => void = () => {};
  const remote = createRemoteFolderBindingManager({
    roots: h.deps,
    subscribe: (listener) => {
      deliver = listener;
      return () => {};
    },
    request: async () => [
      { projectUrl: URL_A, state: moved },
      { projectUrl: URL_SYNCED, state: null },
    ],
  });
  deliver({ kind: 'state', projectUrl: URL_A, state: earlier });
  const heard: CloudFolderStateEvent[] = [];
  remote.onState((event) => heard.push(event));

  await remote.refresh();

  expect(remote.getState(URL_A)).toEqual(moved);
  expect(heard).toEqual([{ projectUrl: URL_A, state: moved }]);
  remote.dispose();
});

test.each([
  'during-preflight',
  'during-create',
  'during-discovery',
  'during-memory-lookup',
] as const)(
  'a foreign file arriving %s prevents binding without removing foreign contents',
  async (arrival) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-admission-race-')));
    const picked = join(home, 'Notes');
    const foreign = join(picked, 'foreign.md');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const discovered = Promise.withResolvers<void>();
    const workspaceEntered = Promise.withResolvers<void>();
    const fill = () => {
      mkdirSync(picked, { recursive: true });
      writeFileSync(foreign, 'Foreign content');
    };
    const destination = destinationFixture();
    const workspace =
      Promise.withResolvers<Awaited<ReturnType<typeof destination.deps.workspace>>>();
    const earlier = join(home, 'Earlier');
    if (arrival === 'during-memory-lookup') mkdirSync(earlier);
    const h = makeHarness({
      destination: {
        ...destination.deps,
        home: () => home,
        earlier: (brainUrl, principal) =>
          arrival === 'during-memory-lookup'
            ? earlier
            : destination.deps.earlier(brainUrl, principal),
        exists: existsSync,
        workspace: (brainUrl) => {
          if (arrival !== 'during-memory-lookup') return destination.deps.workspace(brainUrl);
          workspaceEntered.resolve();
          return workspace.promise;
        },
      },
      promptFolder: async () => picked,
      folderState,
      realpath: realpathSync,
      statKind: (folder) =>
        !existsSync(folder) ? 'missing' : statSync(folder).isDirectory() ? 'directory' : 'other',
      custodyState: async () => 'absent',
      hasCloudDocuments: async () => {
        entered.resolve();
        await release.promise;
        return true;
      },
      folderCreation: {
        create: (folder) => {
          if (folder === picked && arrival === 'during-create') {
            fill();
          }
          try {
            mkdirSync(folder);
            return true;
          } catch (error) {
            if (
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'EEXIST'
            )
              return false;
            throw error;
          }
        },
        removeEmpty: rmdirSync,
      },
      discoverBrainRoot: async () => {
        if (arrival === 'during-discovery') fill();
        discovered.resolve();
        return 'outside-project';
      },
    });
    let binding: ReturnType<typeof h.manager.bind> | undefined;
    try {
      expect(existsSync(picked)).toBe(false);
      binding = h.manager.bind(URL_A, 'Notes');
      await entered.promise;
      if (arrival === 'during-preflight') fill();
      release.resolve();
      if (arrival === 'during-memory-lookup') {
        await workspaceEntered.promise;
        await discovered.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(folderState(picked)).toBe('exists-empty');
        fill();
        workspace.resolve(await destination.deps.workspace(URL_A));
      }
      expect(await binding).toMatchObject({ ok: false, reason: 'non-empty' });
      expect(h.bindings).toEqual([]);
      expect(h.hosts).toEqual([]);
      expect(destination.locations.size).toBe(0);
      expect(readFileSync(foreign, 'utf8')).toBe('Foreign content');
    } finally {
      release.resolve();
      workspace.resolve(await destination.deps.workspace(URL_A));
      await binding;
      await h.manager.stopAll();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('an earlier-folder picker handles an eager workspace rejection when document preflight also fails', async () => {
  const d = destinationFixture();
  d.earlier.set(JSON.stringify([URL_A, PRINCIPAL_A]), '/old/Notes');
  d.existing.add('/old/Notes');
  const requested: string[] = [];
  const failingFetch: typeof fetch = async (input) => {
    requested.push(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    return Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'Offline' }, { status: 503 });
  };
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://cloud.example',
    fetch: failingFetch,
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  const h = makeHarness({
    destination: {
      ...d.deps,
      workspace: async () => {
        await api.workspaces.list({});
        return d.deps.workspace(URL_A);
      },
    },
    promptFolder: async () => '/custom/Notes',
    hasCloudDocuments: (brainUrl, headers) =>
      cloudBrainHasDocuments({ projectUrl: brainUrl, headers, fetch: failingFetch }),
  });
  process.on('unhandledRejection', onUnhandled);
  try {
    expect(await h.manager.bind(URL_A, 'Notes')).toMatchObject({
      ok: false,
      reason: 'error',
      advice: 'retry',
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(requested.some((url) => url.includes('/workspaces'))).toBe(true);
    expect(requested.some((url) => url.includes('/files'))).toBe(true);
    expect(unhandled).toEqual([]);
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toEqual([]);
    expect(d.locations.size).toBe(0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await h.manager.stopAll();
  }
});

describe('durable safety holds the daemon reports', () => {
  const SAFETY = {
    kind: 'safety' as const,
    bindingId: 'binding-1',
    phase: 'paused' as const,
    generation: 4,
    rescanRequired: false,
  };
  const ROOT_MISSING = { kind: 'root-missing' as const, since: 1, detail: { cause: 'absent' } };
  const BRANCH = { kind: 'branch-mismatch' as const, since: 2, detail: { repository: '.' } };

  function commandsOf(host: FakeHost, kind: string): HostCommand[] {
    return host.received.filter(
      (message): message is HostCommand =>
        message.type === 'command' && message.command.kind === kind,
    );
  }

  test('every hold is listed beside one legacy pause reason, and the reason follows the most important hold the old surfaces can show', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);

    host.send({ type: 'event', event: { ...SAFETY, holds: [ROOT_MISSING, BRANCH] } });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: 'folder-missing',
      safety: {
        bindingId: 'binding-1',
        generation: 4,
        phase: 'paused',
        holds: [ROOT_MISSING, BRANCH],
      },
    });

    host.send({ type: 'event', event: { ...SAFETY, generation: 5, holds: [BRANCH] } });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: null,
      safety: { generation: 5, holds: [BRANCH] },
    });

    host.send({ type: 'event', event: { ...SAFETY, generation: 6, phase: 'ready', holds: [] } });
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'up-to-date',
      pauseReason: null,
      safety: { holds: [] },
    });
  });

  test('two holds, one cleared, then a host restart: the other still pauses the binding through resume, network-up and the restart', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: { ...SAFETY, holds: [ROOT_MISSING, BRANCH] } });
    host.send({ type: 'event', event: { ...SAFETY, generation: 5, holds: [BRANCH] } });

    await h.manager.resumeForBrain(URL_A);
    h.networkUp();
    expect(commandsOf(host, 'reconcile')).toHaveLength(1);
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      safety: { holds: [BRANCH] },
    });

    host.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
    const restarted = h.hosts[1];
    if (restarted === undefined) throw new Error('the host was not restarted');
    settle(restarted);
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      safety: { holds: [BRANCH] },
    });
    restarted.send({ type: 'event', event: { ...SAFETY, generation: 9, holds: [BRANCH] } });
    await h.manager.retryFolder(URL_A);
    expect(h.manager.getState(URL_A)).toMatchObject({
      phase: 'paused',
      pauseReason: null,
      safety: { generation: 9, holds: [BRANCH] },
    });
  });

  test('durably queued handoffs report pending status before readiness and seed new subscribers without crossing roots or accounts', async () => {
    const h = makeHarness();
    h.deps.handoffs.hold(URL_A, { kind: 'staging', folder: STAGED_A }, STAGED_HANDOFF);
    const events: DaemonEvent[] = [];
    const unsubscribe = h.manager.onDaemonEvent((_brainUrl, event) => events.push(event));
    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    expect(events).toContainEqual({
      kind: 'upload-status',
      relPath: STAGED_HANDOFF.relPath,
      status: { kind: 'settling' },
    });
    unsubscribe();
    const seeded: DaemonEvent[] = [];
    const unseed = h.manager.onDaemonEvent((_brainUrl, event) => seeded.push(event));
    expect(seeded).toEqual([
      { kind: 'upload-status', relPath: STAGED_HANDOFF.relPath, status: { kind: 'settling' } },
    ]);
    unseed();
    h.principal.value = 'another-account';
    const foreign: DaemonEvent[] = [];
    h.manager.onDaemonEvent((_brainUrl, event) => foreign.push(event));
    expect(foreign).toEqual([]);
    expect(
      await h.manager.uploadNow(URL_A, STAGED_HANDOFF, { kind: 'folder', folder: '/wrong-root' }),
    ).toBe('not-bound');
    expect(foreign).toEqual([]);
  });

  test('a hand-off a held daemon refuses stays queued and is delivered once the holds clear', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const pending: DaemonEvent[] = [];
    h.manager.onDaemonEvent((_brainUrl, event) => pending.push(event));
    host.send({ type: 'event', event: { ...SAFETY, holds: [BRANCH] } });

    const delivery = h.manager.uploadNow(URL_A, HANDOFF, NOTES_ROOT);
    answer(host, { kind: 'refused', reason: 'held' });
    await expect(delivery).resolves.toBe('queued');
    expect(pending).toContainEqual({
      kind: 'upload-status',
      relPath: HANDOFF.relPath,
      status: { kind: 'settling' },
    });
    expect(h.deps.handoffs.pending(URL_A, NOTES_ROOT)).toEqual([HANDOFF]);
    host.received.length = 0;

    host.send({ type: 'event', event: { ...SAFETY, generation: 5, phase: 'ready', holds: [] } });
    expect(lastCommand(host).command).toEqual({ kind: 'upload-now', ...HANDOFF });
  });

  test.each([
    ['reconnect-root', 'reconnectRoot'],
    ['confirm-root-replacement', 'confirmRootReplacement'],
  ] as const)(
    'a folder relinked through %s restarts after its next unexpected exit, as one relinked through Locate does',
    async (kind, method) => {
      const h = makeHarness();
      await bindAndSettle(h);
      h.hosts[0]?.exit(1);
      await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
      const restarted = h.hosts[1];
      if (restarted === undefined) throw new Error('the host restarted once');
      settle(restarted);
      restarted.send({ type: 'event', event: { ...SAFETY, holds: [ROOT_MISSING] } });

      const relinked = h.manager[method](URL_A, { bindingId: 'binding-1', generation: 4 });
      expect(lastCommand(restarted).command).toMatchObject({ kind });
      answer(restarted, {
        ok: true,
        status: { ...SAFETY, generation: 5, phase: 'ready', holds: [] },
      });
      await expect(relinked).resolves.toMatchObject({ ok: true });

      restarted.exit(1);
      await vi.waitFor(() => expect(h.hosts).toHaveLength(3));
      expect(h.manager.getState(URL_A)?.pauseReason).not.toBe('crashed');
    },
  );

  test('safety commands carry the binding id and expected generation to the daemon and return its typed answer with the current status', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    host.send({ type: 'event', event: { ...SAFETY, holds: [ROOT_MISSING] } });

    const status = h.manager.safetyStatus(URL_A);
    expect(lastCommand(host).command).toEqual({ kind: 'safety-status' });
    answer(host, { ...SAFETY, kind: undefined, holds: [ROOT_MISSING] });
    await expect(status).resolves.toMatchObject({ ok: true, status: { holds: [ROOT_MISSING] } });

    const reconnect = h.manager.reconnectRoot(URL_A, { bindingId: 'binding-1', generation: 4 });
    expect(lastCommand(host).command).toEqual({
      kind: 'reconnect-root',
      bindingId: 'binding-1',
      expectedGeneration: 4,
    });
    answer(host, {
      ok: false,
      reason: 'stale',
      message: 'the folder sync state changed since it was shown; review it again',
      status: { ...SAFETY, generation: 5, holds: [ROOT_MISSING] },
    });
    await expect(reconnect).resolves.toEqual({
      ok: false,
      reason: 'stale',
      message: 'the folder sync state changed since it was shown; review it again',
      status: {
        bindingId: 'binding-1',
        generation: 5,
        phase: 'paused',
        holds: [ROOT_MISSING],
        rescanRequired: false,
      },
    });
    expect(h.manager.getState(URL_A)?.safety?.generation).toBe(5);

    const replace = h.manager.confirmRootReplacement(URL_A, {
      bindingId: 'binding-1',
      generation: 5,
    });
    expect(lastCommand(host).command).toMatchObject({
      kind: 'confirm-root-replacement',
      expectedGeneration: 5,
    });
    answer(host, { ok: true, status: { ...SAFETY, generation: 6, holds: [] } });
    await expect(replace).resolves.toMatchObject({ ok: true, status: { holds: [] } });

    const reenable = h.manager.reenableFolder(URL_A, { bindingId: 'binding-1', generation: 6 });
    expect(lastCommand(host).command).toEqual({
      kind: 'reenable-binding',
      bindingId: 'binding-1',
      expectedGeneration: 6,
    });
    answer(host, {
      ok: false,
      reason: 'not-held',
      message: 'not off',
      status: { ...SAFETY, holds: [] },
    });
    await expect(reenable).resolves.toMatchObject({ ok: false, reason: 'not-held' });
  });

  test('a safety command with a malformed brain or expectation is refused by the manager and never reaches the daemon', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const before = host.received.length;
    const relay = h.manager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;

    for (const [method, args] of [
      ['safetyStatus', ['']],
      ['safetyStatus', [42]],
      ['reconnectRoot', [URL_A, { bindingId: '', generation: 1 }]],
      ['reconnectRoot', [URL_A, { bindingId: 'binding-1', generation: 1.5 }]],
      ['confirmRootReplacement', [URL_A, null]],
      ['reenableFolder', [URL_A, { bindingId: 'b'.repeat(129), generation: 1 }]],
      ['reenableFolder', [URL_A, { bindingId: 'binding-1', generation: -1 }]],
    ] as const) {
      await expect(relay[method]?.(...args)).resolves.toMatchObject({
        ok: false,
        reason: 'invalid-request',
        status: null,
      });
    }
    expect(host.received.length).toBe(before);
    await expect(h.manager.retiredFolders(42 as unknown as string)).resolves.toEqual([]);
    await expect(
      h.manager.safetyStatus('https://cloud.example/projects/unbound'),
    ).resolves.toMatchObject({ ok: false, reason: 'not-bound' });
  });

  test('turning off with a daemon that never answers still disables it before it stops, records the off switch and starts nothing after a restart', async () => {
    const recovered: string[] = [];
    const h = makeHarness({
      retiredRecovery: {
        recover: async (record) => {
          recovered.push(record.folder);
          return { kind: 'unavailable', reason: 'not-implemented' };
        },
      },
    });
    const host = await bindAndSettle(h);

    await h.manager.unbind(URL_A);

    const disable = host.received.findIndex(
      (m) => m.type === 'command' && m.command.kind === 'disable-binding',
    );
    expect(disable).toBeGreaterThanOrEqual(0);
    expect(host.received.findIndex((m) => m.type === 'shutdown')).toBeGreaterThan(disable);
    expect(host.killed).toBe(true);
    expect(h.bindings).toEqual([]);
    expect(h.retired).toEqual([
      {
        projectUrl: URL_A,
        folder: '/Users/me/Documents/Notes',
        principalId: PRINCIPAL_A,
        stateDir: `/state/${encodeURIComponent('/Users/me/Documents/Notes')}`,
        workspaceId: 'ws-1',
        retiredAt: expect.any(Number),
        cause: 'turned-off',
      },
    ]);
    expect(h.disabledCustody).toEqual([
      {
        stateDir: `/state/${encodeURIComponent('/Users/me/Documents/Notes')}`,
        serverUrl: URL_A,
        workspaceId: 'ws-1',
        principalId: PRINCIPAL_A,
        cause: 'turned-off',
      },
    ]);
    expect(h.manager.getState(URL_A)).toBeNull();

    const restarted = makeHarness({
      loadBindings: () => h.bindings,
      retiredBindings: h.deps.retiredBindings,
      retiredRecovery: h.deps.retiredRecovery,
    });
    await restarted.manager.resumeForBrain(URL_A);
    expect(restarted.hosts).toHaveLength(0);
    expect(recovered).toEqual(['/Users/me/Documents/Notes']);
    await expect(restarted.manager.retiredFolders(URL_A)).resolves.toEqual([
      {
        projectUrl: URL_A,
        folder: '/Users/me/Documents/Notes',
        cause: 'turned-off',
        retiredAt: expect.any(Number),
        sync: 'off',
        recovery: 'not-implemented',
      },
    ]);
  });

  test('a turn-off whose record cannot be written fails visibly and leaves the binding as it was', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    h.deps.retiredBindings.retire = () => {
      throw new Error('disk full');
    };

    await expect(h.manager.unbind(URL_A)).rejects.toThrow('disk full');

    expect(host.received).not.toContainEqual({ type: 'shutdown' });
    expect(h.bindings).toHaveLength(1);
    expect(h.disabledCustody).toEqual([]);
    host.exit(1);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(2));
  });

  test('adding a turned-off folder again turns it back on for this account before the daemon starts', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    await h.manager.unbind(URL_A);
    h.deps.folderState = () => 'exists-nonempty';
    h.deps.custodyState = async () => 'present';
    let forkedAfterReenable = false;
    const fork = h.deps.forkHost;
    h.deps.forkHost = (entry) => {
      forkedAfterReenable = h.reenabledCustody.length === 1;
      return fork(entry);
    };

    expect(await h.manager.bind(URL_A, 'My Project')).toEqual({
      ok: true,
      folder: '/Users/me/Documents/Notes',
    });

    expect(forkedAfterReenable).toBe(true);
    expect(h.reenabledCustody).toEqual([
      {
        stateDir: '/state/%2FUsers%2Fme%2FDocuments%2FNotes',
        workspaceId: 'ws-1',
        principalId: PRINCIPAL_A,
      },
    ]);
    expect(h.disabledCustody).toHaveLength(1);
    expect(h.retired).toEqual([]);
    expect(h.bindings).toHaveLength(1);
  });

  test.each([
    {
      when: 'turning it back on cannot be recorded',
      reenable: async (): Promise<never> => {
        throw new Error('custody is busy');
      },
      reason: 'error',
    },
    {
      when: 'another account owns its sync state',
      reenable: async () => 'not-owned' as const,
      reason: 'already-bound',
    },
  ])('adding a turned-off folder again stays off when $when', async ({ reenable, reason }) => {
    const h = makeHarness();
    await bindAndSettle(h);
    await h.manager.unbind(URL_A);
    h.deps.reenableCustody = reenable;

    expect(await h.manager.bind(URL_A, 'My Project')).toMatchObject({ ok: false, reason });
    expect(h.hosts).toHaveLength(1);
    expect(h.bindings).toEqual([]);
    expect(h.retired).toHaveLength(1);
  });

  test('changing back to a folder that cannot be turned back on keeps the linked folder syncing', async () => {
    const h = makeHarness();
    await bindAndSettle(h);
    h.deps.promptFolder = async () => '/Users/me/Documents/Second';
    expect(await h.manager.change(URL_A, 'My Project')).toMatchObject({ ok: true });
    const second = await startedHost(h, 1);
    h.deps.promptFolder = async () => '/Users/me/Documents/Notes';
    h.deps.reenableCustody = async () => {
      throw new Error('custody is busy');
    };

    expect(await h.manager.change(URL_A, 'My Project')).toMatchObject({
      ok: false,
      reason: 'error',
    });
    expect(h.bindings).toMatchObject([{ folder: '/Users/me/Documents/Second' }]);
    expect(h.manager.getState(URL_A)?.phase).toBe('up-to-date');
    expect(second.received.some((message) => message.type === 'shutdown')).toBe(false);
  });

  test('another account can neither adopt a folder a different account turned off nor check its outcomes', async () => {
    const recovered: string[] = [];
    const h = makeHarness({
      retiredRecovery: {
        recover: async (record) => {
          recovered.push(record.folder);
          return { kind: 'pending' };
        },
      },
    });
    await bindAndSettle(h);
    await h.manager.unbind(URL_A);
    h.principal.value = 'principal-b';
    h.deps.custodyState = async () => 'present';

    expect(await h.manager.bind(URL_A, 'My Project')).toMatchObject({
      ok: false,
      reason: 'already-bound',
    });
    expect(h.hosts).toHaveLength(1);
    expect(h.disabledCustody).toHaveLength(1);
    expect(h.reenabledCustody).toEqual([]);
    expect(h.retired).toHaveLength(1);

    await h.manager.resumeForBrain(URL_A);
    expect(recovered).toEqual([]);
    await expect(h.manager.retiredFolders(URL_A)).resolves.toMatchObject([
      { recovery: 'access-required' },
    ]);

    h.principal.value = PRINCIPAL_A;
    for (const listener of h.authListeners) listener(authState('authenticated'));
    await vi.waitFor(() => expect(recovered).toEqual(['/Users/me/Documents/Notes']));
    await expect(h.manager.retiredFolders(URL_A)).resolves.toMatchObject([{ recovery: 'pending' }]);
  });
});

describe('a folder at a location that is unsafe to sync', () => {
  test.each(['home-directory', 'volume-root'] as const)(
    'is refused by naming the location (%s), and the folders made for the pick are removed',
    async (location) => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-unsafe-location-')));
      onTestFinished(() => rmSync(base, { recursive: true, force: true }));
      const picked = join(base, 'Drive', 'Notes');
      const h = makeHarness({
        promptFolder: async () => picked,
        folderState: (path) => (existsSync(path) ? 'exists-empty' : 'free'),
        statKind: (path) => (existsSync(path) ? 'directory' : 'missing'),
        realpath: realpathSync,
        folderCreation: {
          create: (folder) => {
            mkdirSync(folder);
            return true;
          },
          removeEmpty: rmdirSync,
        },
        discoverBrainRoot: async (folder) => {
          expect(existsSync(folder)).toBe(true);
          return location;
        },
      });

      expect(await h.manager.bind(URL_A, 'Notes')).toEqual({
        ok: false,
        reason: 'unsafe-location',
        unsafeLocation: location,
        message: expect.any(String),
        folder: picked,
      });
      expect(existsSync(join(base, 'Drive'))).toBe(false);
      expect([...h.createdDirs]).toEqual([]);
      expect(h.hosts).toEqual([]);
      expect(h.bindings).toEqual([]);
    },
  );
});

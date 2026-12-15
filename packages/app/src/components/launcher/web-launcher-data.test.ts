import {
  brainCapabilities,
  createPublicApiClient,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { kebabAlias } from '@inkeep/openknowledge-core/public-api-alias';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { resetWatchedCreationsForTests, watchedCreations } from './creation-watch';
import {
  createCloudBrain,
  isUnauthorized,
  stopCreationFollowersForTests,
  unfinishedCreationAlias,
} from './web-launcher-data';

const workspace: CatalogWorkspace = {
  workspaceId: 'o1',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
  canCreateBrains: true,
  atBrainLimit: false,
  canInviteMembers: true,
  canManageMembers: true,
  canManageBilling: true,
  canDelete: true,
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
  lastOpenedAt: null,
};

function api(overrides: Record<string, unknown>): PublicApiClient {
  return overrides as unknown as PublicApiClient;
}

describe('isUnauthorized', () => {
  it('recognizes the public API unauthorized error by code or status', () => {
    expect(isUnauthorized({ code: 'UNAUTHORIZED' })).toBe(true);
    expect(isUnauthorized({ status: 401 })).toBe(true);
    expect(isUnauthorized({ code: 'FORBIDDEN', status: 403 })).toBe(false);
    expect(isUnauthorized(new Error('offline'))).toBe(false);
  });
});

const brainBody = (status: string) => ({
  kind: 'cloud',
  id: 'p',
  workspaceId: 'o1',
  name: 'Brain',
  alias: status === 'failed' ? 'p' : 'brain',
  description: '',
  status,
  createdAt: '2026-11-12T12:00:00.000Z',
  updatedAt: '2026-11-12T12:00:00.000Z',
  ...brainCapabilities({ kind: status === 'failed' ? 'creation_failed' : 'setting_up' }),
});

const brainAnswer = (status: string) => Response.json(brainBody(status));

function routedApi({
  create = [],
  status = [],
  validation = 'except-outputs',
}: {
  create?: (Response | Error)[];
  status?: (Response | Error)[] | (() => Response | Error);
  validation?: 'full' | 'except-outputs';
}) {
  const keys: unknown[] = [];
  const aliases: unknown[] = [];
  const descriptions: unknown[] = [];
  const statusReads: string[] = [];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'POST' && /^\/v1\/workspaces\/[^/]+\/brains$/.test(url.pathname)) {
        const body: { idempotencyKey?: unknown; alias: string; description?: unknown } =
          await request.json();
        keys.push(body.idempotencyKey);
        aliases.push(body.alias);
        descriptions.push(body.description);
        const answer = create.shift();
        if (answer instanceof Error) throw answer;
        return (
          answer ?? Response.json({ ...brainBody('pending'), alias: body.alias }, { status: 201 })
        );
      }
      if (url.pathname === '/v1/brains/p') {
        statusReads.push(url.pathname);
        const answer =
          typeof status === 'function' ? status() : (status.shift() ?? brainAnswer('pending'));
        if (answer instanceof Error) throw answer;
        return answer;
      }
      return Response.json({ message: 'not routed' }, { status: 404 });
    },
  });
  return { client, keys, aliases, descriptions, statusReads };
}

function creating(
  client: PublicApiClient,
  name: string,
  options: {
    audience?: 'team' | 'restricted';
    description?: string;
    sleep?: (ms: number) => Promise<void>;
    onReach?: (reach: string) => void;
  } = {},
) {
  return createCloudBrain(
    client,
    {
      workspace,
      audience: options.audience ?? 'team',
      name,
      description: options.description ?? '',
      alias: kebabAlias(name),
    },
    {
      signal: new AbortController().signal,
      sleep: options.sleep ?? (async () => {}),
      onReach: options.onReach,
    },
  );
}

describe('createCloudBrain', () => {
  it('polls the new brain until it is ready', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'cloud', status: 'pending' })
      .mockResolvedValueOnce({ kind: 'cloud', status: 'ready' });
    const create = vi.fn(async () => ({
      kind: 'cloud',
      id: 'p',
      brainId: 'p',
      alias: 'team-wiki',
      status: 'pending',
    }));
    const result = await creating(api({ brains: { create, get } }), 'Team Wiki');
    expect(result).toEqual({ ok: true, alias: 'team-wiki' });
    expect(create).toHaveBeenCalledWith(
      {
        workspaceId: 'o1',
        name: 'Team Wiki',
        alias: 'team-wiki',
        audience: 'team',
        idempotencyKey: expect.any(String),
      },
      expect.anything(),
    );
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith({ brainId: 'p' }, expect.anything());
  });

  it('sends a description, and a retry after a lost reply repeats the first key and description even after the description changed', async () => {
    const { client, keys, descriptions } = routedApi({
      create: [new TypeError('Failed to fetch')],
      status: [brainAnswer('ready')],
    });
    expect(await creating(client, 'Field Notes', { description: 'First' })).toEqual({
      ok: false,
      reason: 'try-again',
    });
    expect(await creating(client, 'Field Notes', { description: 'Second' })).toEqual({
      ok: true,
      alias: 'field-notes',
    });
    expect(descriptions).toEqual(['First', 'First']);
    expect(keys[1]).toBe(keys[0]);
  });

  it.each([
    {
      cause: 'the plan limit',
      refusal: () =>
        publicApiError(409, 'PLAN_LIMIT', 'The workspace is at its plan limit', {
          limit: 'brainCount',
          maximum: 3,
          reasons: ['plan_limit'],
        }),
    },
    {
      cause: 'a read-only workspace',
      refusal: () =>
        publicApiError(409, 'WORKSPACE_READ_ONLY', 'The workspace is read-only', {
          reasons: ['workspace_read_only'],
        }),
    },
    {
      cause: 'a refused permission',
      refusal: () =>
        publicApiError(403, 'FORBIDDEN', 'FORBIDDEN', {
          reason: 'insufficient_role',
          reasons: ['insufficient_role'],
          retryable: false,
        }),
    },
    {
      cause: 'a workspace that no longer lists you',
      refusal: () =>
        publicApiError(404, 'NOT_FOUND', 'Workspace not found', { resource: 'workspace' }),
    },
  ])(
    'sends the edited description under a new key after $cause, which created nothing',
    async ({ refusal }) => {
      const { client, keys, descriptions } = routedApi({
        create: [await refusal()],
        status: [brainAnswer('ready')],
      });
      expect((await creating(client, 'Field Notes', { description: 'Draft' })).ok).toBe(false);
      expect(await creating(client, 'Field Notes', { description: 'Published' })).toEqual({
        ok: true,
        alias: 'field-notes',
      });
      expect(descriptions).toEqual(['Draft', 'Published']);
      expect(keys[1]).not.toBe(keys[0]);
    },
  );

  it('opens the alias the create answered when a replay finds the brain renamed', async () => {
    const { client } = routedApi({
      create: [Response.json({ ...brainBody('pending'), alias: 'renamed-wiki' }, { status: 201 })],
      status: [brainAnswer('ready')],
    });
    expect(await creating(client, 'Team Wiki')).toEqual({ ok: true, alias: 'renamed-wiki' });
  });

  it.each([
    ['failed', { ok: false, reason: 'failed' }],
    ['ready', { ok: true, alias: 'answered-wiki' }],
    ['suspended', { ok: true, alias: 'answered-wiki' }],
  ] as const)('ends a creation whose brain reads %s as %o', async (status, result) => {
    const { client } = routedApi({
      status: [brainAnswer('pending'), Response.json({ kind: 'cloud', brainId: 'p', status })],
    });
    expect(await creating(client, 'Answered Wiki')).toEqual(result);
  });

  it('keeps waiting through hours of a pending creation and returns the answer the server gives', async () => {
    const threeHoursOfReads = 3 * 60 * 60;
    let reads = 0;
    let waited = 0;
    const result = await creating(
      api({
        brains: {
          create: async () => ({
            kind: 'cloud',
            id: 'p',
            brainId: 'p',
            alias: 'long-setup',
            status: 'pending',
          }),
          get: async () => {
            reads += 1;
            return { kind: 'cloud', status: reads > threeHoursOfReads ? 'failed' : 'pending' };
          },
        },
      }),
      'Long Setup',
      {
        sleep: async (ms) => {
          waited += ms;
        },
      },
    );
    expect(result).toEqual({ ok: false, reason: 'failed' });
    expect(waited).toBeGreaterThanOrEqual(threeHoursOfReads * 1000);
  });

  it('waits out status reads that cannot reach the server, longer each time, then returns the answer', async () => {
    const { client } = routedApi({
      status: [
        new TypeError('Failed to fetch'),
        new TypeError('Failed to fetch'),
        brainAnswer('pending'),
        brainAnswer('ready'),
      ],
    });
    const waits: number[] = [];
    const reach: string[] = [];
    const result = await creating(client, 'Offline Wiki', {
      sleep: async (ms) => {
        waits.push(ms);
      },
      onReach: (next) => reach.push(next),
    });
    expect(result).toEqual({ ok: true, alias: 'offline-wiki' });
    expect(waits).toEqual([2000, 4000, 1000]);
    expect(reach).toEqual(['unreachable', 'unreachable', 'reachable', 'reachable']);
  });

  it.each([
    [503, 'SERVICE_UNAVAILABLE', 'Workspace storage is busy; retry shortly'],
    [429, 'TOO_MANY_REQUESTS', 'Too many requests'],
    [500, 'INTERNAL_SERVER_ERROR', 'Internal server error'],
    [502, 'BAD_GATEWAY', 'Bad gateway'],
    [504, 'GATEWAY_TIMEOUT', 'Gateway timeout'],
  ])(
    'waits out status reads the server answers with %i, longer each time, then returns the answer',
    async (status, code, message) => {
      const { client, statusReads } = routedApi({
        status: [
          brainAnswer('pending'),
          publicApiError(status, code, message),
          publicApiError(status, code, message),
          brainAnswer('pending'),
          brainAnswer('ready'),
        ],
      });
      const waits: number[] = [];
      const reach: string[] = [];
      const result = await creating(client, `Busy Wiki ${status}`, {
        sleep: async (ms) => {
          waits.push(ms);
        },
        onReach: (next) => reach.push(next),
      });
      expect(result).toEqual({ ok: true, alias: `busy-wiki-${status}` });
      expect(statusReads).toHaveLength(5);
      expect(waits).toEqual([1000, 2000, 4000, 1000]);
      expect(reach).toEqual(['reachable', 'reachable', 'reachable', 'reachable', 'reachable']);
    },
  );

  it('keeps one backoff across status reads that cannot reach the server and reads it answers busy', async () => {
    const { client } = routedApi({
      status: [
        new TypeError('Failed to fetch'),
        publicApiError(503, 'SERVICE_UNAVAILABLE', 'Workspace storage is busy; retry shortly'),
        new TypeError('Failed to fetch'),
        brainAnswer('ready'),
      ],
    });
    const waits: number[] = [];
    const reach: string[] = [];
    const result = await creating(client, 'Patchy Wiki', {
      sleep: async (ms) => {
        waits.push(ms);
      },
      onReach: (next) => reach.push(next),
    });
    expect(result).toEqual({ ok: true, alias: 'patchy-wiki' });
    expect(waits).toEqual([2000, 4000, 8000]);
    expect(reach).toEqual(['unreachable', 'reachable', 'unreachable', 'reachable']);
  });

  describe('a status read the server keeps answering busy', () => {
    const start = Date.parse('2026-11-12T12:00:00.000Z');
    const minutes = (count: number) => count * 60_000;
    const busy = () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error');
    const advanceClock = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(start);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('gives up with try-again at the first busy answer more than 12 minutes into a run of them, logs that answer once, and keeps the creation key', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const readAt: number[] = [];
      const { client, keys } = routedApi({
        status: () => {
          readAt.push(Date.now() - start);
          return Date.now() - start < minutes(60) ? busy() : brainAnswer('ready');
        },
      });
      expect(await creating(client, 'Stuck Wiki', { sleep: advanceClock })).toEqual({
        ok: false,
        reason: 'try-again',
      });
      expect(readAt.at(-1)).toBeGreaterThan(minutes(12));
      expect(readAt.at(-2)).toBeLessThanOrEqual(minutes(12));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[launcher] project creation status stayed busy',
        expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
      );

      vi.setSystemTime(start + minutes(60));
      expect(await creating(client, 'Stuck Wiki', { sleep: advanceClock })).toEqual({
        ok: true,
        alias: 'stuck-wiki',
      });
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
    });

    it('starts the 12 minutes again after a status read that succeeds', async () => {
      let answeredRunning = false;
      const { client } = routedApi({
        status: () => {
          const elapsed = Date.now() - start;
          if (elapsed >= minutes(20)) return brainAnswer('ready');
          if (elapsed >= minutes(10) && !answeredRunning) {
            answeredRunning = true;
            return brainAnswer('pending');
          }
          return busy();
        },
      });
      expect(await creating(client, 'Patchy Busy Wiki', { sleep: advanceClock })).toEqual({
        ok: true,
        alias: 'patchy-busy-wiki',
      });
      expect(answeredRunning).toBe(true);
    });

    it('never ends the wait on reads that cannot reach the server, however long they go on', async () => {
      const { client, statusReads } = routedApi({
        status: () => {
          const elapsed = Date.now() - start;
          if (elapsed === 0) return busy();
          return elapsed < minutes(30) ? new TypeError('Failed to fetch') : brainAnswer('ready');
        },
      });
      expect(await creating(client, 'Offline Busy Wiki', { sleep: advanceClock })).toEqual({
        ok: true,
        alias: 'offline-busy-wiki',
      });
      expect(statusReads.length).toBeGreaterThan(2);
    });
  });

  it('says the session ended when the server answers the request with 401, and keeps the creation key', async () => {
    const { client, keys, statusReads } = routedApi({
      create: [publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED')],
      status: [brainAnswer('ready')],
    });
    expect(await creating(client, 'Signed Out Wiki')).toEqual({ ok: false, reason: 'signed-out' });
    expect(statusReads).toHaveLength(0);
    expect(await creating(client, 'Signed Out Wiki')).toEqual({
      ok: true,
      alias: 'signed-out-wiki',
    });
    expect(keys[1]).toBe(keys[0]);
  });

  it('says the session ended when the server answers a status read with 401', async () => {
    const { client, statusReads } = routedApi({
      status: [brainAnswer('pending'), publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED')],
    });
    expect(await creating(client, 'Signed Out Later')).toEqual({ ok: false, reason: 'signed-out' });
    expect(statusReads).toHaveLength(2);
  });

  it('reports that the server accepted the request before the first status read', async () => {
    const { client } = routedApi({ status: [brainAnswer('ready')] });
    const heard: string[] = [];
    await createCloudBrain(
      client,
      { workspace, audience: 'team', name: 'Accepted', description: '', alias: 'accepted' },
      {
        signal: new AbortController().signal,
        sleep: async () => {},
        onAccepted: () => {
          heard.push('accepted');
          return false;
        },
        onReach: (reach) => heard.push(reach),
      },
    );
    expect(heard).toEqual(['accepted', 'reachable']);
  });

  it('reads no status once the caller takes the accepted creation over, so only the caller follows it', async () => {
    const { client, statusReads } = routedApi({ status: [brainAnswer('ready')] });
    const controller = new AbortController();
    await expect(
      createCloudBrain(
        client,
        { workspace, audience: 'team', name: 'Taken', description: '', alias: 'taken' },
        {
          signal: controller.signal,
          sleep: async () => {},
          onAccepted: () => {
            controller.abort();
            return true;
          },
        },
      ),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusReads).toEqual([]);
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ])(
    'stops waiting when the server answers a status read with a %i refusal',
    async (status, code) => {
      const { client, statusReads } = routedApi({
        status: [publicApiError(status, code, code)],
      });
      await expect(creating(client, `Refused Read ${status}`)).rejects.toMatchObject({ code });
      expect(statusReads).toHaveLength(1);
    },
  );

  it('ends a create answered with a failed brain as failed, without handing it off, and sends a new key next time', async () => {
    const accepted: unknown[] = [];
    const { client, keys, statusReads } = routedApi({
      create: [
        Response.json({ kind: 'cloud', id: 'p', brainId: 'p', status: 'failed' }, { status: 201 }),
      ],
      status: [brainAnswer('ready')],
    });
    expect(
      await createCloudBrain(
        client,
        { workspace, audience: 'team', name: 'Lapsed', description: '', alias: 'lapsed' },
        {
          signal: new AbortController().signal,
          sleep: async () => {},
          onAccepted: (creation) => {
            accepted.push(creation);
            return false;
          },
        },
      ),
    ).toEqual({ ok: false, reason: 'failed' });
    expect(accepted).toEqual([]);
    expect(statusReads).toEqual([]);
    expect(await creating(client, 'Lapsed')).toEqual({ ok: true, alias: 'lapsed' });
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('reuses the creation key for the same workspace, name and access until a final answer, and sends a new one after it failed', async () => {
    const { client, keys } = routedApi({
      create: [
        new TypeError('Failed to fetch'),
        publicApiError(409, 'CONFLICT', 'CONFLICT', { reason: 'busy', retryable: true }),
      ],
      status: [brainAnswer('failed'), brainAnswer('ready')],
    });
    expect(await creating(client, 'Key Reuse')).toEqual({ ok: false, reason: 'try-again' });
    expect(await creating(client, 'Key Reuse', { audience: 'restricted' })).toEqual({
      ok: false,
      reason: 'try-again',
    });
    expect(await creating(client, 'Key Reuse')).toEqual({ ok: false, reason: 'failed' });
    expect(await creating(client, 'Key Reuse')).toEqual({ ok: true, alias: 'key-reuse' });
    const [first, restricted, retried, afterFailure] = keys;
    expect(typeof first).toBe('string');
    expect(retried).toBe(first);
    expect(restricted).not.toBe(first);
    expect(afterFailure).not.toBe(first);
  });

  it('does not send a new creation when the tab cannot remember its key', async () => {
    const { client, keys, aliases } = routedApi({ status: [brainAnswer('ready')] });
    vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
    const setItem = vi.fn().mockImplementationOnce(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem, removeItem: vi.fn() });
    bindPageAccount('usr_a');
    onTestFinished(() => {
      vi.unstubAllGlobals();
      stopCreationFollowersForTests();
      resetPageAccountForTests();
    });
    expect(await creating(client, 'No space')).toEqual({
      ok: false,
      reason: 'browser-storage-unavailable',
    });
    expect(keys).toHaveLength(0);
    expect(await creating(client, 'No space')).toEqual({ ok: true, alias: 'no-space' });
    expect(aliases).toEqual(['no-space']);
    expect(keys).toEqual([JSON.parse(setItem.mock.calls[1][1]).key]);
  });

  function launcherTab() {
    const tab = new Map<string, string>();
    vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
    vi.stubGlobal('sessionStorage', {
      getItem: (name: string) => tab.get(name) ?? null,
      setItem: (name: string, value: string) => tab.set(name, value),
      removeItem: (name: string) => tab.delete(name),
    });
    function reload(account: string) {
      stopCreationFollowersForTests();
      resetPageAccountForTests();
      bindPageAccount(account);
    }
    onTestFinished(() => {
      vi.unstubAllGlobals();
      stopCreationFollowersForTests();
      resetPageAccountForTests();
    });
    return { tab, reload };
  }

  it('recovers the original request after a reload only in the same account', async () => {
    const { client, keys, aliases, descriptions } = routedApi({
      create: [new TypeError('Failed to fetch')],
      status: [brainAnswer('ready')],
    });
    const { tab, reload } = launcherTab();
    const input = {
      workspace,
      name: 'Reload',
      alias: 'reload',
      description: 'First',
      audience: 'team',
    } as const;
    const options = { signal: new AbortController().signal, sleep: async () => {} };
    reload('usr_a');
    expect(await createCloudBrain(client, input, options)).toEqual({
      ok: false,
      reason: 'try-again',
    });
    const [storageName, saved] = Array.from(tab.entries())[0];
    tab.set(storageName, JSON.stringify({ ...JSON.parse(saved), alias: 'invalid/alias' }));
    reload('usr_a');
    expect(unfinishedCreationAlias(input)).toBeNull();
    tab.set(storageName, saved);
    reload('usr_b');
    expect(unfinishedCreationAlias(input)).toBeNull();
    reload('usr_a');
    expect(unfinishedCreationAlias(input)).toBe('reload');
    expect(
      await createCloudBrain(
        client,
        { ...input, alias: 'reload-2', description: 'Second' },
        options,
      ),
    ).toEqual({ ok: true, alias: 'reload' });
    expect(aliases).toEqual(['reload', 'reload']);
    expect(descriptions).toEqual(['First', 'First']);
    expect(keys[1]).toBe(keys[0]);
    reload('usr_a');
    expect(unfinishedCreationAlias(input)).toBeNull();
  });

  it('resumes an unfinished creation at the alias it first sent, whatever alias a retry offers', async () => {
    const { client, keys, aliases } = routedApi({
      create: [new TypeError('Failed to fetch')],
      status: [brainAnswer('ready')],
    });
    const input = { workspace, name: 'Resumed', description: '', audience: 'team' } as const;
    const options = { signal: new AbortController().signal, sleep: async () => {} };

    expect(await createCloudBrain(client, { ...input, alias: 'resumed' }, options)).toEqual({
      ok: false,
      reason: 'try-again',
    });
    expect(unfinishedCreationAlias(input)).toBe('resumed');
    expect(await createCloudBrain(client, { ...input, alias: 'resumed-2' }, options)).toEqual({
      ok: true,
      alias: 'resumed',
    });
    expect(aliases).toEqual(['resumed', 'resumed']);
    expect(keys[1]).toBe(keys[0]);
    expect(unfinishedCreationAlias(input)).toBeNull();
  });

  it.each([
    {
      reason: 'forbidden',
      refusal: publicApiError(403, 'FORBIDDEN', 'FORBIDDEN', {
        reason: 'insufficient_role',
        reasons: ['insufficient_role'],
        retryable: false,
      }),
    },
    {
      reason: 'unavailable',
      refusal: publicApiError(404, 'NOT_FOUND', 'Workspace not found', { resource: 'workspace' }),
    },
  ])('resumes on reload after a retry is $reason', async ({ reason, refusal }) => {
    const { reload } = launcherTab();
    reload('usr_a');
    const { client, keys, aliases, descriptions } = routedApi({
      create: [new TypeError('Failed to fetch'), refusal],
      status: [brainAnswer('ready')],
    });
    const input = {
      workspace,
      name: 'Plans',
      description: 'First',
      audience: 'team',
      alias: 'plans',
    } as const;
    const retry = { ...input, alias: 'plans-2', description: 'Edited' };
    const options = { signal: new AbortController().signal, sleep: async () => {} };

    expect(await createCloudBrain(client, input, options)).toEqual({
      ok: false,
      reason: 'try-again',
    });
    expect(await createCloudBrain(client, retry, options)).toEqual({ ok: false, reason });
    expect(unfinishedCreationAlias(input)).toBe('plans');
    reload('usr_a');
    expect(await createCloudBrain(client, retry, options)).toEqual({ ok: true, alias: 'plans' });
    expect(keys).toEqual([expect.any(String), keys[0], keys[0]]);
    expect(aliases).toEqual(['plans', 'plans', 'plans']);
    expect(descriptions).toEqual(['First', 'First', 'First']);
    expect(unfinishedCreationAlias(input)).toBeNull();
  });

  it.each([
    { code: 'ALIAS_TAKEN', name: 'Taken Then Free' },
    { code: 'IDEMPOTENCY_KEY_REUSED', name: 'Check First' },
  ])(
    'allows a new creation after the server refuses the original request ($code)',
    async ({ code, name }) => {
      const { client, keys, aliases } = routedApi({
        create: [new TypeError('Failed to fetch'), publicApiError(409, code, 'Refused')],
        status: [brainAnswer('ready')],
      });
      const input = { workspace, name, description: '', audience: 'team' } as const;
      const options = { signal: new AbortController().signal, sleep: async () => {} };

      await createCloudBrain(client, { ...input, alias: 'first' }, options);
      expect(await createCloudBrain(client, { ...input, alias: 'second' }, options)).toEqual({
        ok: false,
        reason: code === 'IDEMPOTENCY_KEY_REUSED' ? 'check-brain' : 'alias-taken',
      });
      expect(unfinishedCreationAlias(input)).toBeNull();
      expect(await createCloudBrain(client, { ...input, alias: 'third' }, options)).toEqual({
        ok: true,
        alias: 'third',
      });
      expect(aliases).toEqual(['first', 'first', 'third']);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
    },
  );

  it.each([
    {
      cause: 'a taken name',
      refusal: publicApiError(409, 'ALIAS_TAKEN', 'Alias taken'),
      result: { ok: false, reason: 'alias-taken' },
    },
    {
      cause: 'the plan limit',
      refusal: publicApiError(409, 'PLAN_LIMIT', 'The workspace is at its plan limit', {
        limit: 'brainCount',
        maximum: 3,
      }),
      result: { ok: false, reason: 'plan-limit', limit: 'brainCount', maximum: 3 },
    },
    {
      cause: 'a read-only workspace',
      refusal: publicApiError(409, 'WORKSPACE_READ_ONLY', 'The workspace is read-only'),
      result: { ok: false, reason: 'workspace-read-only' },
    },
    {
      cause: 'a change still applying',
      refusal: publicApiError(409, 'CONFLICT', 'CONFLICT', { reason: 'busy', retryable: true }),
      result: { ok: false, reason: 'try-again' },
    },
    {
      cause: 'a reused key',
      refusal: publicApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'The key was reused'),
      result: { ok: false, reason: 'check-brain' },
    },
    {
      cause: 'an unknown reason',
      refusal: publicApiError(409, 'CONFLICT', 'CONFLICT', { reason: 'a_reason_from_later' }),
      result: { ok: false, reason: 'try-again' },
    },
    {
      cause: 'a conflict with no reason',
      refusal: publicApiError(409, 'CONFLICT', 'CONFLICT'),
      result: { ok: false, reason: 'try-again' },
    },
    {
      cause: 'a refused permission',
      refusal: publicApiError(403, 'FORBIDDEN', 'FORBIDDEN', {
        reason: 'insufficient_role',
        reasons: ['insufficient_role'],
        retryable: false,
      }),
      result: { ok: false, reason: 'forbidden' },
    },
    {
      cause: 'a workspace that no longer lists you',
      refusal: publicApiError(404, 'NOT_FOUND', 'Workspace not found', { resource: 'workspace' }),
      result: { ok: false, reason: 'unavailable' },
    },
  ])('reads $cause as $result.reason', async ({ refusal, result }) => {
    const { client, statusReads } = routedApi({ create: [refusal] });
    expect(await creating(client, `Refused ${crypto.randomUUID()}`)).toEqual(result);
    expect(statusReads).toHaveLength(0);
  });
});

describe('a creation whose dialog lets go before the server settles it', () => {
  const start = Date.parse('2026-11-12T12:00:00.000Z');
  const minutes = (count: number) => count * 60_000;
  const advanceClock = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    stopCreationFollowersForTests();
    resetWatchedCreationsForTests();
  });

  function lettingGo(
    answer: (read: number) => Response | Error,
    {
      sleep = advanceClock,
      letGoAtRead = 1,
      create,
    }: {
      sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
      letGoAtRead?: number;
      create?: (Response | Error)[];
    } = {},
  ) {
    const dialog = new AbortController();
    const readAt: number[] = [];
    const { client, statusReads } = routedApi({
      ...(create === undefined ? {} : { create }),
      status: () => {
        readAt.push(Date.now() - start);
        if (statusReads.length === letGoAtRead) dialog.abort();
        return answer(statusReads.length);
      },
    });
    const settled = createCloudBrain(
      client,
      {
        workspace,
        audience: 'restricted',
        name: 'Field notes',
        description: '',
        alias: 'field-notes',
      },
      { signal: dialog.signal, sleep },
    );
    return { settled, statusReads, readAt, client };
  }

  const fieldNotes = {
    brainId: 'p',
    workspaceId: 'o1',
    workspaceAlias: 'acme',
    name: 'Field notes',
    description: '',
    alias: 'field-notes',
    audience: 'restricted',
  };

  it('is pending in the tab while the dialog waits on it', async () => {
    const seen: unknown[] = [];
    const { client } = routedApi({
      status: () => {
        seen.push(watchedCreations());
        return brainAnswer('ready');
      },
    });
    await createCloudBrain(
      client,
      {
        workspace,
        audience: 'restricted',
        name: 'Field notes',
        description: '',
        alias: 'field-notes',
      },
      { signal: new AbortController().signal, sleep: advanceClock },
    );
    expect(seen).toEqual([[{ ...fieldNotes, phase: 'pending' }]]);
    expect(watchedCreations()).toEqual([]);
  });

  it('leaves nothing in the tab when the dialog itself sees the creation fail', async () => {
    const { client } = routedApi({ status: [brainAnswer('pending'), brainAnswer('failed')] });
    const result = await createCloudBrain(
      client,
      {
        workspace,
        audience: 'restricted',
        name: 'Field notes',
        description: '',
        alias: 'field-notes',
      },
      { signal: new AbortController().signal, sleep: advanceClock },
    );
    expect(result).toEqual({ ok: false, reason: 'failed' });
    expect(watchedCreations()).toEqual([]);
  });

  it('keeps following a creation through a status this version does not know', async () => {
    const { client, statusReads } = routedApi({
      status: [brainAnswer('provisioning'), brainAnswer('ready')],
    });
    const result = await createCloudBrain(
      client,
      {
        workspace,
        audience: 'restricted',
        name: 'Field notes',
        description: '',
        alias: 'field-notes',
      },
      { signal: new AbortController().signal, sleep: advanceClock },
    );
    expect(result).toEqual({ ok: true, alias: 'field-notes' });
    expect(statusReads).toEqual(['/v1/brains/p', '/v1/brains/p']);
  });

  it('turns failed in the tab when the server fails it after the dialog let go', async () => {
    const { settled } = lettingGo((read) => brainAnswer(read < 4 ? 'pending' : 'failed'));
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() =>
      expect(watchedCreations()).toEqual([{ ...fieldNotes, phase: 'failed' }]),
    );
    expect(
      unfinishedCreationAlias({ workspace, name: 'Field notes', audience: 'restricted' }),
    ).toBeNull();
  });

  it('leaves nothing in the tab when the server finishes it after the dialog let go', async () => {
    const { settled, statusReads } = lettingGo((read) =>
      brainAnswer(read < 3 ? 'pending' : 'ready'),
    );
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() => expect(statusReads).toHaveLength(3));
    await vi.waitFor(() => expect(watchedCreations()).toEqual([]));
  });

  it('claims no failure when the first read sent past the creation deadline and its sweep, counted from acceptance, answers that it is still running', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let dialogWaited = false;
    const { settled, statusReads, readAt } = lettingGo(() => brainAnswer('pending'), {
      letGoAtRead: 2,
      sleep: async (ms) => {
        if (dialogWaited) return advanceClock(ms);
        dialogWaited = true;
        return advanceClock(minutes(5));
      },
    });
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() => expect(watchedCreations()).toEqual([]));
    const reads = statusReads.length;
    expect(readAt[1]).toBe(minutes(5));
    expect(readAt.at(-1)).toBeGreaterThan(minutes(12));
    expect(readAt.at(-2)).toBeLessThanOrEqual(minutes(12));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[launcher] project creation had not settled when following it stopped',
      expect.objectContaining({ brainId: 'p', status: 'pending' }),
    );
    await advanceClock(minutes(10));
    expect(statusReads).toHaveLength(reads);
  });

  it('keeps following reads that cannot reach the server, past the creation deadline and its sweep for two more minutes, then claims no failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { settled, statusReads, readAt } = lettingGo((read) =>
      read === 1 ? brainAnswer('pending') : new TypeError('Failed to fetch'),
    );
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() => expect(watchedCreations()).toEqual([]));
    const reads = statusReads.length;
    const firstPastBound = readAt.find((at) => at > minutes(12));
    if (firstPastBound === undefined) throw new Error('no read was sent past the bound');
    expect(readAt.at(-1)).toBeGreaterThan(firstPastBound + minutes(2));
    expect(readAt.at(-2)).toBeLessThanOrEqual(firstPastBound + minutes(2));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[launcher] project creation status went unread when following it stopped',
      expect.objectContaining({ brainId: 'p' }),
      expect.anything(),
    );
    await advanceClock(minutes(10));
    expect(statusReads).toHaveLength(reads);
  });

  it('reads once more when a wait carries it past the creation deadline and its sweep, and shows the failure the server answers then', async () => {
    const { settled, readAt } = lettingGo((read) => brainAnswer(read < 3 ? 'pending' : 'failed'), {
      sleep: async () => advanceClock(minutes(13)),
    });
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() =>
      expect(watchedCreations()).toEqual([{ ...fieldNotes, phase: 'failed' }]),
    );
    expect(readAt.at(-1)).toBeGreaterThan(minutes(12));
  });

  it('tries again when the first read past the creation deadline and its sweep gets no answer, and shows the failure it then reads', async () => {
    let jumped = false;
    const { settled, statusReads } = lettingGo(
      (read) =>
        read < 3
          ? brainAnswer('pending')
          : read === 3
            ? new TypeError('Failed to fetch')
            : brainAnswer('failed'),
      {
        sleep: async (ms) => {
          if (jumped) return advanceClock(ms);
          jumped = true;
          return advanceClock(minutes(13));
        },
      },
    );
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() =>
      expect(watchedCreations()).toEqual([{ ...fieldNotes, phase: 'failed' }]),
    );
    expect(statusReads).toHaveLength(4);
  });

  it('keeps following when a read sent before the creation deadline and its sweep is answered after them', async () => {
    const { settled, statusReads } = lettingGo((read) => {
      if (read === 2) vi.setSystemTime(Date.now() + minutes(13));
      return brainAnswer(read < 3 ? 'pending' : 'failed');
    });
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() =>
      expect(watchedCreations()).toEqual([{ ...fieldNotes, phase: 'failed' }]),
    );
    expect(statusReads).toHaveLength(3);
  });

  it('stops the follower and turns the creation failed in the tab when a same-key create answers the brain failed', async () => {
    let followerStopped = false;
    const { settled, statusReads, client } = lettingGo(() => brainAnswer('pending'), {
      sleep: (_ms, signal) => {
        if (signal === undefined || signal.aborted) return Promise.resolve();
        return new Promise<void>((resolve) =>
          signal.addEventListener(
            'abort',
            () => {
              followerStopped = true;
              resolve();
            },
            { once: true },
          ),
        );
      },
      create: [
        Response.json(
          { kind: 'cloud', id: 'p', brainId: 'p', alias: 'field-notes', status: 'pending' },
          { status: 201 },
        ),
        Response.json({ kind: 'cloud', id: 'p', brainId: 'p', status: 'failed' }, { status: 201 }),
      ],
    });
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() => expect(statusReads).toHaveLength(2));
    expect(
      await createCloudBrain(
        client,
        {
          workspace,
          audience: 'restricted',
          name: 'Field notes',
          description: '',
          alias: 'field-notes',
        },
        { signal: new AbortController().signal, sleep: advanceClock },
      ),
    ).toEqual({ ok: false, reason: 'failed' });
    expect(followerStopped).toBe(true);
    expect(watchedCreations()).toEqual([{ ...fieldNotes, phase: 'failed' }]);
    expect(statusReads).toHaveLength(2);
    expect(
      unfinishedCreationAlias({ workspace, name: 'Field notes', audience: 'restricted' }),
    ).toBeNull();
  });

  it.each([
    { refusal: 'forbidden', answer: () => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN') },
    { refusal: 'not found', answer: () => publicApiError(404, 'NOT_FOUND', 'NOT_FOUND') },
  ])('stops following at a $refusal status read, and claims no failure', async ({ answer }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { settled, statusReads } = lettingGo((read) =>
      read === 1 ? brainAnswer('pending') : answer(),
    );
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() => expect(watchedCreations()).toEqual([]));
    expect(statusReads).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(
      '[launcher] project creation status read refused',
      { brainId: 'p' },
      expect.anything(),
    );
    await advanceClock(minutes(10));
    expect(statusReads).toHaveLength(2);
  });

  it('stops following when the session ends, and claims no failure', async () => {
    const { settled } = lettingGo((read) =>
      read === 1 ? brainAnswer('pending') : publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
    );
    await expect(settled).rejects.toThrow();
    await vi.waitFor(() => expect(watchedCreations()).toEqual([]));
  });
});

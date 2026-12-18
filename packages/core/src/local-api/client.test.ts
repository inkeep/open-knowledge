import { describe, expect, it } from 'vitest';
import { createContractClient } from '../public-api/contract-client.ts';
import { classifyPublicApiError, isPublicApiRouteNotFound } from '../public-api/errors.ts';
import { createLocalApiClient } from './client.ts';
import { localEndpointContract } from './contract.ts';

interface Seen {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: unknown;
}

function recording(seen: Seen[], answer: unknown) {
  return async (url: URL | string, init: RequestInit) => {
    seen.push({
      url: String(url),
      method: init.method,
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    });
    return Response.json(answer);
  };
}

describe('local API client', () => {
  it.each(['full', 'except-outputs'] as const)(
    'keeps unfamiliar local states in %s',
    async (validation) => {
      const answering = (answer: unknown) =>
        createContractClient(localEndpointContract, {
          connection: 'relay',
          validation,
          origin: 'http://127.0.0.1:5173',
          fetch: recording([], answer),
        });
      const raw = { kind: 'switching', cloudOrigin: 'https://cloud.example' };
      expect(await answering(raw).account.get()).toEqual({ kind: 'unknown', raw });
      const oldRelease = { kind: 'unknown' };
      expect(await answering(oldRelease).cloudRelease.get()).toEqual({
        kind: 'unknown',
        raw: oldRelease,
      });
      const login = { chosen: 'minimized', system: 'registered' };
      expect(await answering(login).device.startAtLogin.get()).toEqual(login);
    },
  );

  it('reads from /v1/local with no credential', async () => {
    const seen: Seen[] = [];
    const counters = await createLocalApiClient({
      validation: 'full',
      origin: 'http://127.0.0.1:5173',
      fetch: recording(seen, { reconciles: 2 }),
    }).metrics.reconciliation.get();
    expect(counters).toEqual({ reconciles: 2 });
    expect(seen.map(({ url, method }) => [url, method])).toEqual([
      ['http://127.0.0.1:5173/v1/local/metrics/reconciliation', 'GET'],
    ]);
    expect(seen[0]?.headers.get('accept')).toBe('application/json');
    expect(seen[0]?.headers.has('authorization')).toBe(false);
  });

  it.each(['full', 'except-outputs'] as const)(
    'preserves an unfamiliar folder sync pause alongside a known one in %s',
    async (validation) => {
      const repository = { path: '', lockedBranch: 'main', checkedOutBranch: 'main' };
      const busy = { kind: 'busy', ...repository };
      const raw = { kind: 'sparse-checkout', ...repository };
      const folderSync = {
        kind: 'paused',
        repositories: [repository],
        pauses: [raw, busy],
        action: null,
      };
      const read = await createLocalApiClient({
        validation,
        origin: 'http://127.0.0.1:5173',
        fetch: recording([], folderSync),
      }).folderSync.get();
      expect(read).toEqual({ ...folderSync, pauses: [{ kind: 'unknown', raw }, busy] });
    },
  );

  it('sends a client-log batch as a JSON body', async () => {
    const seen: Seen[] = [];
    const answer = await createLocalApiClient({
      validation: 'except-outputs',
      origin: 'http://127.0.0.1:5173',
      fetch: recording(seen, { accepted: 1 }),
    }).clientLogs.submit({ entries: [{ level: 'warn', message: 'slow' }] });
    expect(answer).toEqual({ accepted: 1 });
    expect(seen).toMatchObject([
      {
        url: 'http://127.0.0.1:5173/v1/local/client-logs/submit',
        method: 'POST',
        body: { entries: [{ level: 'warn', message: 'slow' }] },
      },
    ]);
    expect(seen[0]?.headers.get('content-type')).toMatch(/^application\/json/);
  });

  it('loads document notices that carry values this client does not know', async () => {
    const notices = [
      {
        id: 'n1',
        path: 'notes',
        file: 'notes.md',
        createdAt: '2026-12-05T10:00:00.000Z',
        lastAt: '2026-12-05T10:00:00.000Z',
        events: 1,
        kind: 'moved_to_backup',
        side: 'both',
        reason: 'merge-timeout',
        backup: '.ok/backups/notes.md',
      },
      {
        id: 'n2',
        path: 'notes',
        file: 'notes.md',
        createdAt: '2026-12-05T10:01:00.000Z',
        lastAt: '2026-12-05T10:01:00.000Z',
        events: 1,
        kind: 'save_held',
        cause: 'disk-quota',
      },
    ];
    const listed = await createLocalApiClient({
      validation: 'full',
      origin: 'http://127.0.0.1:5173',
      fetch: recording([], { items: [...notices, { kind: 'pending' }], nextCursor: null }),
    }).docNotices.list({});
    expect(listed.items).toEqual([...notices, { kind: 'unknown', raw: { kind: 'pending' } }]);
  });

  it('keeps a warning whose code this client does not know, with its text', async () => {
    const moved = await createLocalApiClient({
      validation: 'full',
      origin: 'http://127.0.0.1:5173',
      fetch: recording([], {
        path: null,
        droppedLocations: [],
        warnings: [{ code: 'skill_source_moved', detail: 'The source moved to a new address.' }],
      }),
    }).skills.moveScope({ name: 'review', fromScope: 'brain', toScope: 'global' });
    expect(moved.warnings).toEqual([
      { code: 'skill_source_moved', detail: 'The source moved to a new address.' },
    ]);
  });

  it.each(['full', 'except-outputs'] as const)(
    "keeps an earlier host's missing-skill move refusal defined under %s validation",
    async (validation) => {
      const answer = async () =>
        Response.json(
          {
            code: 'NOT_FOUND',
            message: 'No skill named review at the Project level.',
            data: {
              reason: 'not_found',
              moveState: 'nothing-written',
              retentionLedger: 'occupant-unverifiable',
              droppedLocations: [],
            },
          },
          { status: 404 },
        );
      const error = await createLocalApiClient({
        validation,
        origin: 'http://127.0.0.1:5173',
        fetch: answer,
      })
        .skills.moveScope({ name: 'review', fromScope: 'brain', toScope: 'global' })
        .then(
          () => undefined,
          (cause: unknown) => cause,
        );

      expect(classifyPublicApiError(error)).toMatchObject({
        code: 'NOT_FOUND',
        defined: true,
        data: { moveState: 'nothing_written', retentionLedger: 'occupant_unverifiable' },
      });
      expect(isPublicApiRouteNotFound(error)).toBe(false);
    },
  );
});

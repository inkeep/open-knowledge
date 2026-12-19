import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  fetchPipeline,
  isBetaRelease,
  KEY_REJECTED_OUTPUT,
  LinearKeyRejectedError,
  linear,
  planTicketReconciliation,
  prMergeSha,
  reconcile,
  recordFailureOutputs,
  summarize,
} from './stamp-by-containment.mjs';

const rel = (id, version) => ({ id, name: `v${version}`, version });

const R = {
  '0.35.1': rel('r-0351', '0.35.1'),
  '0.35.6': rel('r-0356', '0.35.6'),
  '0.36.0': rel('r-0360', '0.36.0'),
  '0.42.0': rel('r-0420', '0.42.0'),
  '0.43.0': rel('r-0430', '0.43.0'),
  '0.45.3': rel('r-0453', '0.45.3'),
  '0.46.0': rel('r-0460', '0.46.0'),
  '0.46.1': rel('r-0461', '0.46.1'),
  '0.46.0-beta.35': rel('r-b35', '0.46.0-beta.35'),
  '0.47.0-beta.5': rel('r-b5', '0.47.0-beta.5'),
};
const byVersion = new Map(Object.entries(R));

const publishedStableTags = new Set(
  Object.keys(R)
    .filter((v) => !v.includes('beta'))
    .map((v) => `v${v}`),
);
const plan = (args) =>
  planTicketReconciliation({ releaseByVersion: byVersion, publishedStableTags, ...args });

describe('isBetaRelease', () => {
  test.each([
    ['0.46.0-beta.35', true],
    ['0.47.0-beta.5', true],
    ['0.46.0', false],
    ['0.45.3', false],
  ])('%s -> beta=%s', (version, expected) => {
    expect(isBetaRelease({ version })).toBe(expected);
  });

  test('a missing version is not treated as a beta', () => {
    expect(isBetaRelease({})).toBe(false);
    expect(isBetaRelease(null)).toBe(false);
  });
});

describe('planTicketReconciliation', () => {
  test('only withdraws a confirmed stable from a ticket with historical and published links', () => {
    const attachedReleases = [rel('historical', '0.77.5'), R['0.46.0']];
    expect(
      plan({ attachedReleases, shippedTag: null, evidence: 'proven-not-shipped' }),
    ).toMatchObject({
      remove: ['r-0460'],
      add: [],
    });
    expect(plan({ attachedReleases, shippedTag: 'v0.36.0', evidence: 'shipped' })).toMatchObject({
      remove: ['r-0460'],
      add: ['r-0360'],
    });
  });

  test.each([null, '', 'planned'])('leaves non-stable version %s attached', (version) => {
    const attachedReleases = [rel('future', version), R['0.46.0']];
    for (const shippedTag of ['v0.36.0', null]) {
      expect(
        plan({
          attachedReleases,
          shippedTag,
          evidence: shippedTag ? 'shipped' : 'proven-not-shipped',
        }).remove,
      ).toEqual(['r-0460']);
    }
  });

  test('an unresolvable fix commit is never acted on', () => {
    const p = plan({
      attachedReleases: [R['0.46.0']],
      shippedTag: null,
      evidence: 'unresolvable',
    });
    expect(p).toMatchObject({ action: 'skip', add: [], remove: [] });
  });

  test('an already-correct ticket is a noop', () => {
    expect(
      plan({ attachedReleases: [R['0.36.0']], shippedTag: 'v0.36.0', evidence: 'shipped' }).action,
    ).toBe('noop');
  });

  test('a ticket stamped ~10 releases late is moved to the earliest container', () => {
    const p = plan({
      attachedReleases: [R['0.46.0']],
      shippedTag: 'v0.36.0',
      evidence: 'shipped',
    });
    expect(p.action).toBe('attach');
    expect(p.add).toEqual([R['0.36.0'].id]);
    expect(p.remove).toEqual([R['0.46.0'].id]);
  });

  test('a spurious extra stable is dropped while the correct one is kept', () => {
    const p = plan({
      attachedReleases: [R['0.35.1'], R['0.35.6']],
      shippedTag: 'v0.35.6',
      evidence: 'shipped',
    });
    expect(p.action).toBe('reattach');
    expect(p.add).toEqual([]);
    expect(p.remove).toEqual([R['0.35.1'].id]);
  });

  test('an accumulator artifact is dropped without disturbing the real stamp', () => {
    const p = plan({
      attachedReleases: [R['0.45.3'], R['0.46.0']],
      shippedTag: 'v0.45.3',
      evidence: 'shipped',
    });
    expect(p.remove).toEqual([R['0.46.0'].id]);
    expect(p.add).toEqual([]);
  });

  test('BETA attachments are never touched', () => {
    const p = plan({
      attachedReleases: [R['0.46.0-beta.35'], R['0.46.0']],
      shippedTag: 'v0.46.1',
      evidence: 'shipped',
    });
    expect(p.add).toEqual([R['0.46.1'].id]);
    expect(p.remove).toEqual([R['0.46.0'].id]);
    expect(p.remove).not.toContain(R['0.46.0-beta.35'].id);
  });

  test('a beta-only ticket whose fix is not yet in a stable stays untouched', () => {
    const p = plan({
      attachedReleases: [R['0.47.0-beta.5']],
      shippedTag: null,
      evidence: 'proven-not-shipped',
    });
    expect(p).toMatchObject({ action: 'noop', add: [], remove: [], reason: 'not-in-any-stable' });
  });

  test('a stable stamp is withdrawn when the fix is PROVABLY not in any stable', () => {
    const p = plan({
      attachedReleases: [R['0.46.0'], R['0.47.0-beta.5']],
      shippedTag: null,
      evidence: 'proven-not-shipped',
    });
    expect(p.action).toBe('reattach');
    expect(p.remove).toEqual([R['0.46.0'].id]);
    expect(p.add).toEqual([]);
  });

  test('an UNRESOLVABLE fix commit never strips a stable, unlike a proven one', () => {
    const attachedReleases = [R['0.46.0'], R['0.47.0-beta.5']];
    const proven = plan({ attachedReleases, shippedTag: null, evidence: 'proven-not-shipped' });
    const unknown = plan({ attachedReleases, shippedTag: null, evidence: 'unresolvable' });

    expect(proven.remove).toEqual([R['0.46.0'].id]);
    expect(unknown.remove).toEqual([]);
    expect(unknown.action).toBe('skip');
  });

  test('a containing stable with no release object is reported, not invented', () => {
    const p = plan({
      attachedReleases: [R['0.46.0']],
      shippedTag: 'v0.99.9',
      evidence: 'shipped',
    });
    expect(p.action).toBe('skip');
    expect(p.reason).toBe('no-release-object:0.99.9');
    expect(p.remove).toEqual([]);
  });

  test('a ticket with no attachments at all gets the correct stable attached', () => {
    const p = plan({ attachedReleases: [], shippedTag: 'v0.43.0', evidence: 'shipped' });
    expect(p).toMatchObject({ action: 'attach', add: [R['0.43.0'].id], remove: [] });
  });
});

describe('summarize', () => {
  test('counts every action kind', () => {
    const plans = [
      { plan: { action: 'noop' } },
      { plan: { action: 'attach' } },
      { plan: { action: 'attach' } },
      { plan: { action: 'reattach' } },
      { plan: { action: 'skip' } },
    ];
    expect(summarize(plans)).toEqual({ noop: 1, attach: 2, reattach: 1, skip: 1 });
  });
});

const page = (nodes, endCursor = null) => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
});

describe('fetchPipeline', () => {
  const issues = Array.from({ length: 171 }, (_, i) => ({ id: String(i), identifier: `T-${i}` }));
  const pipeline = (releases) => ({ release: { pipeline: { releases } } });
  const releases = (connection) => pipeline(page([{ ...rel('r', '1.0.0'), issues: connection }]));
  const pr = (i) => ({ url: `https://github.com/inkeep/agents-private/pull/${i}` });

  test('does not fall back to a workspace scan without the synced release ID', async () => {
    const request = vi.fn();
    await expect(fetchPipeline(request, '')).rejects.toThrow(/Missing Linear release ID/);
    expect(request).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'reads 171 issues and a last-page PR once despite overlapping pages (live: %s)',
    async (live) => {
      const cursors = [];
      const updates = [];
      const request = async (query, variables) => {
        const { id, ids, after, releaseId } = variables;
        if (query.startsWith('mutation')) {
          updates.push(variables);
          return { issueUpdate: { success: true } };
        }
        const selectedPage = (nodes, cursor) => {
          const connection = page(nodes, cursor);
          if (!query.includes('pageInfo{ hasNextPage endCursor } nodes{'))
            delete connection.pageInfo.endCursor;
          return connection;
        };
        if (ids) {
          expect(ids.length).toBeLessThanOrEqual(25);
          return {
            issues: page(
              ids.map((key) => ({
                id: key,
                attachments:
                  key === '170'
                    ? selectedPage(
                        Array.from({ length: 50 }, (_, i) => pr(i + 1)),
                        'more',
                      )
                    : page([]),
              })),
            ),
          };
        }
        if (!id) {
          expect(query).toContain('release(id:$releaseId)');
          expect(releaseId).toBe('r');
          const outside = page([{ ...rel('other', '1.0.0'), issues: page([issues[170]]) }]);
          const scoped = after
            ? page([
                { ...rel('old', '0.99.0'), issues: page([]) },
                { ...rel('planned', null), issues: page([issues[170]]) },
              ])
            : page(
                [{ ...rel('r', '1.0.0'), issues: selectedPage(issues.slice(0, 50), '49') }],
                'next-release',
              );
          return { ...pipeline(scoped), releases: outside };
        }
        if (id === '170') {
          expect(query).toContain('issue(id:$id)');
          expect(after).toBe('more');
          return { issue: { attachments: page([pr(50), pr(51)]) } };
        }
        expect(id).toBe('r');
        expect(query).toContain('release(id:$id)');
        cursors.push(after);
        const start = Number(after);
        return {
          release: {
            issues: selectedPage(
              issues.slice(start, start + 50),
              start < 147 ? String(start + 49) : null,
            ),
          },
        };
      };
      const sha = 'a'.repeat(40);
      const plans = await reconcile({
        live,
        releaseId: 'r',
        request,
        report: () => {},
        publishedTags: () => ['v0.99.0', 'v1.0.0'],
        mergeSha: async ({ number }) => (number === 51 ? sha : null),
        findMirroredCommits: () => [{ sha, message: `GitOrigin-RevId: ${sha}` }],
        contains: () => true,
      });
      const tickets = plans.map(({ ticket }) => ticket);
      expect(plans.at(-1).plan).toMatchObject({ add: ['old'], remove: ['r'] });
      expect(cursors).toEqual(['49', '98', '147']);
      expect(tickets.map((t) => t.id)).toEqual(issues.map((i) => i.id));
      expect(tickets.slice(0, -1).every((t) => t.attachedReleases.length === 1)).toBe(true);
      expect(tickets.at(-1).attachedReleases.map((r) => r.id)).toEqual(['r', 'planned']);
      expect(updates).toEqual(
        live ? [{ id: '170', in: { addedReleaseIds: ['old'], removedReleaseIds: ['r'] } }] : [],
      );
      expect(tickets.at(-1).prs).toEqual(Array.from({ length: 51 }, (_, i) => pr(i + 1).url));
    },
  );

  test('uses published tags observed after memberships and never removes an unseen stable', async () => {
    const sha = 'b'.repeat(40);
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(page([issues[0]])))
      .mockResolvedValueOnce({ issues: page([{ id: '0', attachments: page([pr(1)]) }]) });
    const publishedTags = vi.fn(() => ['v0.99.0']);
    await expect(
      reconcile({
        releaseId: 'r',
        live: true,
        request,
        publishedTags,
        report: () => {},
        mergeSha: async () => sha,
        findMirroredCommits: () => [{ sha, message: `GitOrigin-RevId: ${sha}` }],
        contains: () => false,
      }),
    ).resolves.toMatchObject([{ plan: { action: 'noop', add: [], remove: [] } }]);
    expect(request.mock.invocationCallOrder.at(-1)).toBeLessThan(
      publishedTags.mock.invocationCallOrder[0],
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('preserves v0.77.5 while correcting published stamps in order with bounded, shared lookups', async () => {
    const candidates = issues.slice(0, 9);
    const writes = [];
    const request = async (query, variables) => {
      if (query.startsWith('mutation')) {
        writes.push(variables);
        return { issueUpdate: { success: true } };
      }
      if (!variables.ids)
        return pipeline(
          page([
            { ...rel('new', '1.0.1'), issues: page(candidates) },
            { ...rel('historical', '0.77.5'), issues: page([issues[0]]) },
            { ...rel('first', '1.0.0'), issues: page([]) },
          ]),
        );
      return {
        issues: page(
          candidates.map(({ id }, i) => ({
            id,
            attachments: page([pr((i % 6) + 1), pr(1)]),
          })),
        ),
      };
    };
    let active = 0;
    let peak = 0;
    const completed = [];
    const mergeSha = vi.fn(async ({ number }) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      if (number === 1) await Promise.resolve();
      active--;
      completed.push(number);
      return number === 6 ? null : 'a'.repeat(40);
    });
    const findMirroredCommits = vi.fn((sha) => [{ sha, message: `GitOrigin-RevId: ${sha}` }]);
    const plans = await reconcile({
      live: true,
      releaseId: 'new',
      request,
      mergeSha,
      findMirroredCommits,
      contains: () => true,
      publishedTags: () => ['v1.0.0', 'v1.0.1'],
      report: () => {},
    });
    expect(peak).toBe(4);
    expect(completed[0]).not.toBe(1);
    expect(mergeSha).toHaveBeenCalledTimes(6);
    expect(findMirroredCommits).toHaveBeenCalledTimes(1);
    expect(plans.map(({ ticket }) => ticket.id)).toEqual(candidates.map(({ id }) => id));
    expect(writes).toEqual(
      candidates.map(({ id }) => ({
        id,
        in: { addedReleaseIds: ['first'], removedReleaseIds: ['new'] },
      })),
    );
  });

  test('a failed batch stops the next batch and prevents partial writes', async () => {
    const candidates = issues.slice(0, 5);
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(page(candidates)))
      .mockResolvedValueOnce({
        issues: page(candidates.map(({ id }, i) => ({ id, attachments: page([pr(i + 1)]) }))),
      });
    const completed = [];
    const mergeSha = vi.fn(async ({ number }) => {
      if (number === 2) throw new Error('quota exhausted');
      await Promise.resolve();
      completed.push(number);
      return 'a'.repeat(40);
    });
    await expect(
      reconcile({
        releaseId: 'r',
        live: true,
        request,
        mergeSha,
        report: () => {},
        publishedTags: () => ['v1.0.0'],
      }),
    ).rejects.toThrow('quota exhausted');
    expect(completed).toEqual([1, 3, 4]);
    expect(mergeSha).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('a failed published inventory stops before any PR lookup or write', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(page([issues[0]])))
      .mockResolvedValueOnce({ issues: page([{ id: '0', attachments: page([pr(1)]) }]) });
    const mergeSha = vi.fn();
    await expect(
      reconcile({
        releaseId: 'r',
        live: true,
        request,
        mergeSha,
        publishedTags: () => {
          throw new Error('inventory unavailable');
        },
      }),
    ).rejects.toThrow('inventory unavailable');
    expect(mergeSha).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('an unconfirmed mutation fails the live run', async () => {
    const sha = 'b'.repeat(40);
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(page([issues[0]])))
      .mockResolvedValueOnce({ issues: page([{ id: '0', attachments: page([pr(1)]) }]) })
      .mockResolvedValueOnce({ issueUpdate: { success: false } });
    await expect(
      reconcile({
        releaseId: 'r',
        live: true,
        request,
        publishedTags: () => ['v1.0.0'],
        mergeSha: async () => sha,
        findMirroredCommits: () => [{ sha, message: `GitOrigin-RevId: ${sha}` }],
        contains: () => false,
        report: () => {},
      }),
    ).rejects.toThrow(/did not confirm/);
  });

  test.each(['', 'same'])('refuses an empty or repeating cursor: %s', async (cursor) => {
    const connection = page(issues.slice(0, 1), cursor);
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(connection))
      .mockResolvedValueOnce({ release: { issues: connection } });
    await expect(fetchPipeline(request, 'r')).rejects.toThrow(/cursor/i);
    expect(request.mock.calls.length).toBe(cursor ? 2 : 1);
  });

  test('a missing issue is not an empty list of attachments', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(page(issues.slice(0, 1))))
      .mockResolvedValueOnce({ issues: page([]) });
    await expect(fetchPipeline(request, 'r')).rejects.toThrow(/missing.*0/i);
  });

  test('stops even when a broken connection keeps returning new cursors', async () => {
    let count = 0;
    await expect(
      fetchPipeline(async () => {
        count++;
        if (count > 1000) throw new Error('too many requests');
        return pipeline(page([], String(count)));
      }, 'r'),
    ).rejects.toThrow(/cursor/i);
  });

  test.each([{ nodes: [], pageInfo: {} }, page(null), page([{}])])(
    'refuses incomplete attachment data: %j',
    async (attachments) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(releases(page(issues.slice(0, 1))))
        .mockResolvedValueOnce({ issues: page([{ id: '0', attachments }]) });
      await expect(fetchPipeline(request, 'r')).rejects.toThrow(/incomplete/i);
    },
  );

  test('cannot use partial attachments after a failed continuation', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(releases(page(issues.slice(0, 1))))
      .mockResolvedValueOnce({ issues: page([{ id: '0', attachments: page([pr(1)], 'next') }]) })
      .mockRejectedValueOnce(new Error('linear graphql: denied'));
    await expect(fetchPipeline(request, 'r')).rejects.toThrow('linear graphql: denied');
  });
});

const timing = () => ({ sleep: vi.fn(), random: () => 0.5, deadline: Infinity });

describe('linear', () => {
  const reply = (status, body) => async () => ({
    ok: status < 400,
    status,
    text: async () => body,
  });

  test('a 401 names the rejected key so the alert can ask for rotation', async () => {
    const fetchImpl = vi.fn(reply(401, '{"errors":[{"code":"AUTHENTICATION_ERROR"}]}'));
    const deps = timing();
    const call = linear(
      'query {}',
      {},
      {
        apiKey: 'k',
        fetchImpl,
        ...deps,
      },
    );
    await expect(call).rejects.toBeInstanceOf(LinearKeyRejectedError);
    await expect(call).rejects.toThrow(/rotate the LINEAR_API_KEY secret/);
    await expect(call).rejects.toThrow(/AUTHENTICATION_ERROR/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  test('exhausted HTTP failures keep the status and body', async () => {
    const fetchImpl = vi.fn(reply(503, 'upstream'));
    const call = linear('query {}', {}, { apiKey: 'k', fetchImpl, ...timing() });
    await expect(call).rejects.toThrow('linear HTTP 503: upstream');
    await expect(call).rejects.not.toBeInstanceOf(LinearKeyRejectedError);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  test('honors Retry-After, then backs off on a timeout and a bad gateway', async () => {
    const deps = timing();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '5' } }))
      .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockImplementationOnce(reply(502, 'gateway'))
      .mockImplementationOnce(reply(200, '{"data":{"ok":true}}'));
    await expect(linear('query {}', {}, { fetchImpl, ...deps })).resolves.toEqual({ ok: true });
    expect(deps.sleep.mock.calls.flat()).toEqual([5000, 1250, 2500]);
    expect(new Set(fetchImpl.mock.calls.map(([, init]) => init.signal)).size).toBe(4);
  });

  test.each([400, 403, 200])('fails fast on HTTP %i with schema errors', async (status) => {
    const fetchImpl = vi.fn(reply(status, '{"errors":[{"message":"unknown field"}],"data":{}}'));
    await expect(linear('query {}', {}, { fetchImpl, ...timing() })).rejects.toThrow(
      'unknown field',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('never replays an update whose response was lost', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(linear('mutation {}', {}, { fetchImpl, ...timing() })).rejects.toThrow(
      'fetch failed',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('keeps the underlying certificate error without retrying', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } }));
    await expect(linear('query {}', {}, { fetchImpl, ...timing() })).rejects.toThrow(
      'CERT_HAS_EXPIRED',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('stops rather than retrying before a server deadline outside the budget', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('', { status: 429, headers: { 'retry-after': '9999' } }));
    await expect(linear('query {}', {}, { fetchImpl, ...timing() })).rejects.toThrow('9999s');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('stops before a Linear reset would leave too little time for the next request', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000000);
      const headers = {
        'x-ratelimit-requests-remaining': '0',
        'x-ratelimit-requests-reset': '1045000',
      };
      const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 429, headers }));
      const deps = timing();
      await expect(
        linear('query {}', {}, { fetchImpl, ...deps, deadline: 1060000 }),
      ).rejects.toThrow('45s');
      expect(deps.sleep).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a late wake retains the service error without starting another request', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000000);
      const fetchImpl = vi.fn(reply(503, 'unavailable'));
      const sleep = async () => vi.setSystemTime(1001000);
      await expect(
        linear('query {}', {}, { fetchImpl, ...timing(), sleep, deadline: 1020625 }),
      ).rejects.toThrow(/linear HTTP 503.*not enough job time/);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('respects long server delays and recovers from connection loss and HTTP 408', async () => {
    const deps = timing();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '120' } }))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockImplementationOnce(reply(408, 'timeout'))
      .mockImplementationOnce(reply(200, '{"data":{"ok":true}}'));
    await expect(linear('query {}', {}, { fetchImpl, ...deps })).resolves.toEqual({ ok: true });
    expect(deps.sleep.mock.calls.flat()).toEqual([120000, 1250, 2500]);
  });

  test('a broken response body cannot disguise a rejected key as a timeout', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => {
        throw new TypeError('terminated');
      },
    }));
    await expect(linear('query {}', {}, { fetchImpl, ...timing() })).rejects.toBeInstanceOf(
      LinearKeyRejectedError,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('prMergeSha', () => {
  const ref = { owner: 'inkeep', repo: 'agents-private', number: 1 };
  const failure = (stderr, code) => Object.assign(new Error('gh failed'), { stderr, code });

  test('retries an async gh timeout after 200 headers', async () => {
    const exec = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Command failed'), {
          killed: true,
          signal: 'SIGKILL',
          code: null,
          stdout: 'HTTP/2.0 200 OK\n\r\n',
        }),
      )
      .mockResolvedValueOnce('HTTP/2.0 200 OK\n\r\nnull\nnull');
    await expect(prMergeSha(ref, { exec, ...timing() })).resolves.toBeNull();
    expect(exec).toHaveBeenCalledTimes(2);
  });

  test.each(['HTTP 429', 'HTTP 502', 'HTTP 503', 'connection reset by peer', 'ETIMEDOUT'])(
    'recovers from %s',
    async (message) => {
      const sha = 'a'.repeat(40);
      const deps = timing();
      const exec = vi
        .fn()
        .mockImplementationOnce(() => {
          throw failure(message, message === 'ETIMEDOUT' ? message : undefined);
        })
        .mockImplementationOnce(
          (_, args) =>
            `${args.includes('--include') ? 'HTTP/2.0 200 OK\n\r\n' : ''}2026-12-18\n${sha}\n`,
        );
      await expect(prMergeSha(ref, { exec, ...deps })).resolves.toBe(sha);
      expect(exec.mock.calls.map(([, , options]) => options.timeout)).toEqual([20000, 20000]);
      expect(deps.sleep.mock.calls.flat()).toEqual([message === 'HTTP 429' ? 60000 : 625]);
    },
  );

  test.each([
    ['200 OK', '', 'ETIMEDOUT', 625],
    ['200 OK', '', 'connection reset by peer', 625],
    ['200 OK', '', 'stream error: stream ID 3; INTERNAL_ERROR; received from peer', 625],
    ['503 Unavailable', '', "invalid character '<'", 625],
    ['503 Unavailable', 'Retry-After: Thu, 01 Jan 1970 00:17:00 GMT', 'unavailable', 20000],
    ['429 Limited', 'Retry-After: 15', 'rate limit', 15000],
    ['403 Forbidden', 'X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1010', 'rate limit', 10000],
    ['403 Forbidden', '', 'secondary rate limit', 60000],
  ])('reads %s status and headers even if jq fails', async (status, headers, stderr, wait) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000000);
      const deps = timing();
      const exec = vi
        .fn()
        .mockImplementationOnce((_, args) => {
          throw Object.assign(new Error('gh failed'), {
            stderr,
            stdout: args.includes('--include') ? `HTTP/2.0 ${status}\n${headers}\r\n\r\n` : '',
          });
        })
        .mockReturnValueOnce('HTTP/2.0 200 OK\n\r\nnull\nnull');
      await expect(prMergeSha(ref, { exec, ...deps })).resolves.toBeNull();
      expect(deps.sleep.mock.calls.flat()).toEqual([wait]);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([401, 403, 404, 503])('handles HTTP %i without guessing a merge', async (status) => {
    const exec = vi.fn(() => {
      throw failure(`gh: error (HTTP ${status})`);
    });
    const call = prMergeSha(ref, { exec, ...timing() });
    if (status === 404) await expect(call).resolves.toBeNull();
    else await expect(call).rejects.toThrow(`HTTP ${status}`);
    expect(exec).toHaveBeenCalledTimes(status === 503 ? 4 : 1);
  });
});

describe('recordFailureOutputs', () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const outputFile = () => {
    const dir = mkdtempSync(join(tmpdir(), 'stamp-output-'));
    dirs.push(dir);
    const path = join(dir, 'output');
    writeFileSync(path, '');
    return path;
  };

  test('a rejected key leaves the output the alert step reads', () => {
    const path = outputFile();
    recordFailureOutputs(new LinearKeyRejectedError('{}'), path);
    expect(readFileSync(path, 'utf8')).toBe(`${KEY_REJECTED_OUTPUT}=true\n`);
  });

  test('any other failure leaves the output empty', () => {
    const path = outputFile();
    recordFailureOutputs(new Error('linear HTTP 503: upstream'), path);
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  test('without an output file nothing is written and nothing throws', () => {
    expect(() => recordFailureOutputs(new LinearKeyRejectedError('{}'), undefined)).not.toThrow();
  });
});

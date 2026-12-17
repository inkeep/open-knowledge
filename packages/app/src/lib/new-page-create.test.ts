import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { CreatePageResult } from './create-page-request';
import { createKeyStillRemembered, createNewPage, type NewPageCreateHost } from './new-page-create';

type Event =
  | { readonly kind: 'sent'; readonly documentPath: string }
  | { readonly kind: 'renamed'; readonly from: string; readonly to: string }
  | { readonly kind: 'created'; readonly sent: string; readonly created: string }
  | {
      readonly kind: 'refused';
      readonly documentPath: string;
      readonly status: number | 'unconfirmed';
    }
  | { readonly kind: 'waited'; readonly resends: number; readonly atLeastMs: number };

const TAKEN: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 409, title: 'File already exists.', nameTaken: true },
};
const ACCOUNT_CHANGED: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 409, title: 'Account changed' },
};
const BUSY: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 503, title: 'Busy' },
};
const UNCONFIRMED: CreatePageResult = { ok: false, error: { kind: 'unconfirmed' } };
const OFFLINE: CreatePageResult = { ok: false, error: { kind: 'network' } };
const NOT_SENT: CreatePageResult = { ok: false, error: { kind: 'network', notSent: true } };
const BRAIN_OPEN_FAILED: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 503, title: 'The brain did not open.', brainOpenFailed: true },
};
const RATE_LIMITED: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 429, title: 'Slow down', retryAfterMs: 20_000 },
};
const FULL: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 507, outOfStorage: true },
};

function created(path: string): CreatePageResult {
  return { ok: true, path: storedDocumentPath(path), documentId: 'created-document' };
}

function host(
  answers: readonly CreatePageResult[],
  signal = new AbortController().signal,
  usable: (documentPath: string) => boolean = () => true,
  adopts: (sent: string, createdPath: string) => boolean = () => true,
): {
  readonly host: NewPageCreateHost;
  readonly events: Event[];
  readonly keys: string[];
  readonly retries: Array<() => Promise<boolean>>;
} {
  const events: Event[] = [];
  const keys: string[] = [];
  const retries: Array<() => Promise<boolean>> = [];
  const queue = [...answers];
  let nextFree = 2;
  let waits = 0;
  return {
    events,
    keys,
    retries,
    host: {
      signal,
      send: async (documentPath, key) => {
        events.push({ kind: 'sent', documentPath });
        keys.push(key);
        const answer = queue.shift();
        if (answer === undefined) throw new Error(`no answer left for ${documentPath}`);
        return answer;
      },
      freeName: () => `untitled-${nextFree++}.md`,
      rename: (from, to) => {
        if (!usable(to)) return false;
        events.push({ kind: 'renamed', from, to });
        return true;
      },
      created: (sent, createdPath) => {
        if (!adopts(sent, createdPath)) return false;
        events.push({ kind: 'created', sent, created: createdPath });
        return true;
      },
      refused: (documentPath, error, retry) => {
        events.push({
          kind: 'refused',
          documentPath,
          status: error.kind === 'http' ? error.status : error.kind,
        });
        if (retry) retries.push(retry);
      },
      waitToResend: async (_backoff, _signal, atLeastMs) => {
        events.push({ kind: 'waited', resends: waits++, atLeastMs });
      },
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

describe('creating a new page whose tab is already open', () => {
  test('a committed create without an answer ends in recovery without any resend', async () => {
    const run = host([{ ok: false, error: { kind: 'unconfirmed', committed: true } }, TAKEN]);
    expect(await createNewPage('untitled.md', run.host)).toBe(false);
    expect(run.keys).toHaveLength(1);
    expect(run.retries).toHaveLength(0);
  });

  test('a retry after a lost response and a real collision moves the draft to a free name', async () => {
    const run = host([OFFLINE, TAKEN, created('untitled-2.md')]);
    expect(await createNewPage('untitled.md', run.host)).toBe(false);
    expect(await run.retries[0]?.()).toBe(true);
    expect(run.events.slice(-3)).toEqual([
      { kind: 'renamed', from: 'untitled.md', to: 'untitled-2.md' },
      { kind: 'sent', documentPath: 'untitled-2.md' },
      { kind: 'created', sent: 'untitled-2.md', created: 'untitled-2.md' },
    ]);
    expect(run.keys[2]).not.toBe(run.keys[0]);
  });

  test('a long outage cannot replay an expired create, even after a crash', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(500_000);
    const run = host([OFFLINE, created('untitled.md')]);
    const delayed = {
      ...run.host,
      waitToResend: async () => {
        clock.mockReturnValue(550_000);
      },
    };
    expect(
      await createNewPage('untitled.md', delayed, {
        kind: 'resumed',
        idempotencyKey: 'original',
        firstSentAt: 10_000,
      }),
    ).toBe(false);
    expect(run.keys).toEqual(['original']);
    expect(run.retries).toHaveLength(0);
  });

  test('a manual retry cannot renew an expired key', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const run = host([...Array<CreatePageResult>(5).fill(UNCONFIRMED), created('untitled.md')]);
    expect(await createNewPage('untitled.md', run.host)).toBe(false);
    clock.mockReturnValue(601_000);
    expect(await run.retries[0]?.()).toBe(false);
    expect(run.keys).toHaveLength(5);
  });

  test('ends created under the name the server answers with', async () => {
    const run = host([created('untitled.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'created', sent: 'untitled.md', created: 'untitled.md' },
    ]);
  });

  test('moves to the next free name when the name is taken, and sends again', async () => {
    const run = host([TAKEN, created('untitled-2.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'renamed', from: 'untitled.md', to: 'untitled-2.md' },
      { kind: 'sent', documentPath: 'untitled-2.md' },
      { kind: 'created', sent: 'untitled-2.md', created: 'untitled-2.md' },
    ]);
  });

  test.each([
    ['an unconfirmed response', UNCONFIRMED],
    ['a dropped connection', OFFLINE],
    ['a timeout', { ok: false, error: { kind: 'http', status: 408 } }],
    ['a bad gateway', { ok: false, error: { kind: 'http', status: 502 } }],
  ] as const)('keeps the draft when the name is taken after %s', async (_, lost) => {
    const run = host([lost, BUSY, TAKEN]);

    expect(await createNewPage('untitled.md', run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'waited', resends: 0, atLeastMs: 0 },
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'waited', resends: 1, atLeastMs: 0 },
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 'unconfirmed' },
    ]);
  });

  test('a refusal keeps the page and a retry sends the same name again', async () => {
    const run = host([FULL, created('untitled.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(false);
    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 507 },
    ]);

    expect(await run.retries[0]?.()).toBe(true);
    expect(run.events.slice(2)).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'created', sent: 'untitled.md', created: 'untitled.md' },
    ]);
  });

  test('stops renaming after five taken names and reports the last one refused', async () => {
    const run = host([TAKEN, TAKEN, TAKEN, TAKEN, TAKEN]);

    expect(await createNewPage('untitled.md', run.host)).toBe(false);

    expect(run.events.filter((event) => event.kind === 'sent')).toHaveLength(5);
    expect(run.events.at(-1)).toEqual({
      kind: 'refused',
      documentPath: 'untitled-5.md',
      status: 409,
    });
  });

  test('does nothing more once the brain it was made in is left', async () => {
    const leaving = new AbortController();
    const run = host([UNCONFIRMED], leaving.signal);
    const leavingHost: NewPageCreateHost = {
      ...run.host,
      send: async (documentPath) => {
        run.events.push({ kind: 'sent', documentPath });
        leaving.abort();
        return UNCONFIRMED;
      },
    };

    expect(await createNewPage('untitled.md', leavingHost)).toBe(false);

    expect(run.events).toEqual([{ kind: 'sent', documentPath: 'untitled.md' }]);
  });

  test('a created answer that arrives after the brain was left is logged as discarded', async () => {
    const leaving = new AbortController();
    const run = host([created('untitled.md')], leaving.signal);
    const leavingHost: NewPageCreateHost = {
      ...run.host,
      send: async (documentPath) => {
        run.events.push({ kind: 'sent', documentPath });
        leaving.abort();
        return created(documentPath);
      },
    };

    expect(await createNewPage('untitled.md', leavingHost)).toBe(false);

    expect(run.events).toEqual([{ kind: 'sent', documentPath: 'untitled.md' }]);
    expect(console.warn).toHaveBeenCalledWith(
      '[new-page-create] stopped sending a new page',
      expect.objectContaining({ documentPath: 'untitled.md', sends: 1, discarded: 'created' }),
    );
  });

  test('sends again after a refusal that may pass, such as a busy server', async () => {
    const run = host([BUSY, created('untitled.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'waited', resends: 0, atLeastMs: 0 },
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'created', sent: 'untitled.md', created: 'untitled.md' },
    ]);
  });

  test('a 409 that does not say the name is taken is refused, not renamed', async () => {
    const run = host([ACCOUNT_CHANGED]);

    expect(await createNewPage('untitled.md', run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 409 },
    ]);
  });

  test('skips a free name the page cannot move to and moves to the next one', async () => {
    const run = host([TAKEN, created('untitled-3.md')], undefined, (to) => to !== 'untitled-2.md');

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'renamed', from: 'untitled.md', to: 'untitled-3.md' },
      { kind: 'sent', documentPath: 'untitled-3.md' },
      { kind: 'created', sent: 'untitled-3.md', created: 'untitled-3.md' },
    ]);
  });

  test('a busy answer from a brain that did not open is refused, not sent again', async () => {
    const run = host([BRAIN_OPEN_FAILED]);

    expect(await createNewPage('untitled.md', run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 503 },
    ]);
  });

  test('resends of one name carry one idempotency key, and a new name gets a new key', async () => {
    const run = host([NOT_SENT, BUSY, TAKEN, created('untitled-2.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    const [first, second, third, renamed] = run.keys;
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(renamed).not.toBe(first);
  });

  test('replays the first create after three lost answers without creating another page', async () => {
    const run = host([]);
    const pages = new Map<string, string>();
    const sending: NewPageCreateHost = {
      ...run.host,
      send: async (name, key) => {
        const originalKey = pages.get(name);
        if (originalKey !== undefined && originalKey !== key) return TAKEN;
        pages.set(name, key);
        run.keys.push(key);
        return run.keys.length <= 3 ? UNCONFIRMED : created(name);
      },
    };

    expect(await createNewPage('untitled.md', sending)).toBe(true);

    expect([...pages.keys()]).toEqual(['untitled.md']);
    expect(run.events.at(-1)).toEqual({
      kind: 'created',
      sent: 'untitled.md',
      created: 'untitled.md',
    });
  });

  test('stops on persistently unconfirmed answers and lets the user retry with the same key', async () => {
    const run = host([...Array<CreatePageResult>(5).fill(UNCONFIRMED), created('untitled.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(false);
    expect(run.events.at(-1)).toEqual({
      kind: 'refused',
      documentPath: 'untitled.md',
      status: 'unconfirmed',
    });
    expect(await run.retries[0]?.()).toBe(true);
    expect(new Set(run.keys).size).toBe(1);
  });

  test('keeps trying on the same key when offline and honors later backoff', async () => {
    const run = host([
      OFFLINE,
      OFFLINE,
      OFFLINE,
      OFFLINE,
      OFFLINE,
      RATE_LIMITED,
      created('untitled.md'),
    ]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);
    expect(run.events).toContainEqual({ kind: 'waited', resends: 5, atLeastMs: 20_000 });
    expect(new Set(run.keys).size).toBe(1);
  });

  test('sends that never left this device keep the key, so a create whose answer was lost is replayed', async () => {
    const run = host([OFFLINE, NOT_SENT, NOT_SENT, NOT_SENT, created('untitled.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    expect(new Set(run.keys).size).toBe(1);
    expect(run.events.at(-1)).toEqual({
      kind: 'created',
      sent: 'untitled.md',
      created: 'untitled.md',
    });
  });

  test('waits at least as long as a rate-limit answer asks before sending again', async () => {
    const run = host([RATE_LIMITED, created('untitled.md')]);

    expect(await createNewPage('untitled.md', run.host)).toBe(true);

    expect(run.events[1]).toEqual({ kind: 'waited', resends: 0, atLeastMs: 20_000 });
  });

  test('retrying a created page the tab could not adopt asks for that same page', async () => {
    const run = host(
      [created('elsewhere'), created('elsewhere')],
      undefined,
      undefined,
      () => false,
    );

    expect(await createNewPage('untitled.md', run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 409 },
    ]);
    expect(await run.retries[0]?.()).toBe(false);
    expect(new Set(run.keys).size).toBe(1);
  });
});

describe('a create sent again after a crash', () => {
  test('starts from the key the crashed window used, and keeps it across an unanswered resend', async () => {
    const run = host([UNCONFIRMED, created('untitled.md')]);

    expect(
      await createNewPage('untitled.md', run.host, {
        kind: 'resumed',
        idempotencyKey: 'key-of-the-crashed-window',
        firstSentAt: Date.now(),
      }),
    ).toBe(true);

    expect(run.keys).toEqual(['key-of-the-crashed-window', 'key-of-the-crashed-window']);
  });

  test('a resumed create cannot tell who took the name when its answer is gone', async () => {
    const run = host([TAKEN]);

    expect(
      await createNewPage('untitled.md', run.host, {
        kind: 'resumed',
        idempotencyKey: 'key-of-the-crashed-window',
        firstSentAt: Date.now(),
      }),
    ).toBe(false);

    expect(run.keys).toEqual(['key-of-the-crashed-window']);
    expect(run.events.at(-1)).toEqual({
      kind: 'refused',
      documentPath: 'untitled.md',
      status: 'unconfirmed',
    });
  });

  test('keeps the answered key through four unconfirmed resends after a crash', async () => {
    const run = host([UNCONFIRMED, UNCONFIRMED, UNCONFIRMED, UNCONFIRMED, created('untitled.md')]);

    expect(
      await createNewPage('untitled.md', run.host, {
        kind: 'answered',
        idempotencyKey: 'key-of-the-answered-create',
        firstSentAt: Date.now(),
      }),
    ).toBe(true);

    expect(run.keys).toEqual(Array(5).fill('key-of-the-answered-create'));
  });

  test('reuses a key only while the server still remembers it, with a minute to spare', () => {
    const sentAt = 1_000_000;

    expect(createKeyStillRemembered(sentAt, sentAt)).toBe(true);
    expect(createKeyStillRemembered(sentAt, sentAt + 9 * 60_000 - 1)).toBe(true);
    expect(createKeyStillRemembered(sentAt, sentAt + 9 * 60_000)).toBe(false);
    expect(createKeyStillRemembered(sentAt, sentAt - 1)).toBe(false);
  });
});

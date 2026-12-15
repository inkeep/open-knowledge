import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { operationProblem } from '../brain-operation-error.ts';
import { createKeyedChanges } from '../public-api/keyed-changes.ts';
import { failedAfterChange, keyedHttpChange } from './keyed-http-change.ts';

const KEY = '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11';

function route() {
  const changes = createKeyedChanges();
  let applied = 0;
  const send = (body: Record<string, unknown>, respond: () => Promise<Response>) =>
    keyedHttpChange(changes, { caller: 'person', operation: 'brains_folders_move', body }, () => {
      applied += 1;
      return respond();
    });
  return { send, applied: () => applied };
}

describe('keyed legacy file changes', () => {
  test('a repeat answers the first response without running the route again', async () => {
    const { send, applied } = route();
    const body = { fromPath: 'a.md', toPath: 'b.md', idempotencyKey: KEY };
    const first = await send(body, async () => Response.json({ renamed: 1 }));
    const repeat = await send(body, async () => Response.json({ renamed: 2 }));

    expect(first.status).toBe(200);
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual({ renamed: 1 });
    expect(applied()).toBe(1);
  });

  test('a route failure that may have changed something is thrown once and answered as unknown to a repeat', async () => {
    const { send, applied } = route();
    const body = { fromPath: 'a.md', toPath: 'b.md', idempotencyKey: KEY };
    const failure = new Error('disk vanished');

    await expect(send(body, () => Promise.reject(failure))).rejects.toBe(failure);
    const repeat = await send(body, async () => Response.json({ renamed: 1 }));

    expect(repeat.status).toBe(504);
    expect(applied()).toBe(1);
  });

  test('a refusal that changed nothing frees the key for a retry', async () => {
    const { send, applied } = route();
    const body = { fromPath: 'a.md', toPath: 'b.md', idempotencyKey: KEY };
    const refusal = operationProblem(404, 'doc-not-found', 'Not found');

    await expect(send(body, () => Promise.reject(refusal))).rejects.toBe(refusal);
    const retried = await send(body, async () => Response.json({ renamed: 1 }));

    expect(retried.status).toBe(200);
    expect(applied()).toBe(2);
  });

  test('a failure raised after the route changed the brain is never freed, even when it is a validation error', async () => {
    const { send, applied } = route();
    const body = { fromPath: 'a.md', toPath: 'b.md', idempotencyKey: KEY };
    const unreadableAnswer = failedAfterChange(new z.ZodError([]));

    await expect(send(body, () => Promise.reject(unreadableAnswer))).rejects.toBe(unreadableAnswer);
    const repeat = await send(body, async () => Response.json({ renamed: 1 }));

    expect(repeat.status).toBe(504);
    expect(await repeat.json()).toMatchObject({ reason: 'write_outcome_unknown' });
    expect(applied()).toBe(1);
  });

  test('a key that is not a UUID is refused before the route runs', async () => {
    const { send, applied } = route();
    const answer = await send({ fromPath: 'a.md', idempotencyKey: 'again' }, async () =>
      Response.json({}),
    );

    expect(answer.status).toBe(400);
    expect(applied()).toBe(0);
  });

  test('a request without a key runs the route every time', async () => {
    const { send, applied } = route();
    await send({ fromPath: 'a.md' }, async () => Response.json({}));
    await send({ fromPath: 'a.md' }, async () => Response.json({}));

    expect(applied()).toBe(2);
  });
});

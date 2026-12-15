import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrainOpenRefusal } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import {
  holdFirstOpenCheck,
  holdImportCopy,
  replaceReadWait,
} from './first-open-window.test-helper.ts';
import {
  arrivals,
  cleanUpImportAgain,
  failedHost,
  heldAnswers,
  holding,
  hostInFirstOpen,
  nextOpening,
  notesFolder,
  onDisk,
  retried,
  v1Create,
} from './import-again.test-helper.ts';

vi.mock('./brain-open-gate.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./brain-open-gate.ts')>()),
  BRAIN_OPEN_HOLD_MS: 2_000,
  BRAIN_OPEN_READ_HOLD_MS: 1_000,
}));

const carriedWaits = vi.hoisted((): number[] => []);

vi.mock('./request-arrival.ts', async (importOriginal) => {
  const arrival = await importOriginal<typeof import('./request-arrival.ts')>();
  return {
    ...arrival,
    waitedSinceArrival: () => {
      const waited = arrival.waitedSinceArrival();
      carriedWaits.push(waited);
      return waited;
    },
  };
});

afterEach(async () => {
  carriedWaits.splice(0);
  await cleanUpImportAgain();
});

test('a request held past its limit while Import again copies the files gets the answer the first open gives a held request whose limit ran out, and an MCP request gets the brain-busy problem', async () => {
  const notes = await notesFolder();
  const { host, check } = await hostInFirstOpen(notes);
  await writeFile(join(notes.folder, 'later.md'), '# Later\n');
  const admission = host.runtime.writeAdmission;
  if (admission === undefined) throw new Error('Expected the first open to hold writes');
  replaceReadWait(admission, () => Promise.reject(BrainOpenRefusal.opening().forRead()));
  const admit = vi
    .spyOn(admission, 'admit')
    .mockImplementation(() => Promise.reject(BrainOpenRefusal.opening()));
  const windowAnswers = await heldAnswers(host);
  admit.mockRestore();
  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();

  const copy = holding(holdImportCopy());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const [gapAnswers, mcp] = await Promise.all([
    heldAnswers(host),
    fetch(`${host.url}/brain-mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
  ]);
  copy.release();
  await (await next).opening;

  expect(gapAnswers).toEqual({ ...windowAnswers, read: windowAnswers.pageRead });
  expect(gapAnswers.write.body).toBe(
    JSON.stringify({
      defined: true,
      code: 'BRAIN_BUSY',
      message: 'The brain is still opening.',
    }),
  );
  expect(gapAnswers.write.headers['retry-after']).toBe('2');
  expect({
    status: mcp.status,
    contentType: mcp.headers.get('content-type'),
    retryAfter: mcp.headers.get('retry-after'),
  }).toEqual({ status: 503, contentType: 'application/problem+json', retryAfter: '2' });
  expect(await mcp.json()).toMatchObject({
    type: 'urn:openknowledge:error:brain-busy',
    title: 'The brain is still opening.',
    status: 503,
  });
});

test("a write held while Import again copies the files starts the new copy's limit from when it was sent, not from when the gap let it go", async () => {
  const { folder, host } = await failedHost();
  const copy = holding(holdImportCopy());
  const check = holding(holdFirstOpenCheck());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;

  const reached = arrivals(host, 1);
  const write = v1Create(host, 'carried.md', '# Carried\n');
  await reached;
  const arrivedBy = performance.now();
  expect(
    (await fetch(`${host.url}/healthz`, { headers: { 'openknowledge-connection-type': 'cli' } }))
      .status,
  ).toBe(200);
  const releasedFrom = performance.now();
  copy.release();
  await check.checking;
  await expect.poll(() => carriedWaits.length).toBe(1);

  expect(carriedWaits[0]).toBeGreaterThanOrEqual(releasedFrom - arrivedBy);
  check.release();
  await (await next).opening;
  const written = await write;
  expect(written.status, await written.clone().text()).toBe(201);
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'carried.md')).toBe('# Carried\n');
});

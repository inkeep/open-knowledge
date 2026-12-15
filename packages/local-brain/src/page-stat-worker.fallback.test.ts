import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const fake = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  const state = {
    startFails: false,
    workers: [] as FakeWorker[],
    logs: [] as { level: string; fields: Record<string, unknown>; message: string }[],
  };
  class FakeWorker {
    readonly posted: unknown[] = [];
    refed = true;
    terminated = false;
    readonly #handlers = new Map<string, Handler[]>();
    constructor() {
      if (state.startFails) throw new Error('Worker threads are unavailable');
      state.workers.push(this);
    }
    on(event: string, handler: Handler): this {
      this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), handler]);
      return this;
    }
    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.#handlers.get(event) ?? []) handler(...args);
    }
    postMessage(message: unknown): void {
      this.posted.push(message);
    }
    reply(count: number): void {
      this.emit('message', { fields: new BigInt64Array(count * 7), failures: [] });
    }
    ref(): void {
      this.refed = true;
    }
    unref(): void {
      this.refed = false;
    }
    terminate(): Promise<number> {
      this.terminated = true;
      this.emit('exit', 1);
      return Promise.resolve(1);
    }
  }
  return { state, FakeWorker };
});

vi.mock('node:worker_threads', () => ({ Worker: fake.FakeWorker }));
vi.mock('@inkeep/openknowledge-server', () => ({
  getLogger: () => ({
    warn: (fields: Record<string, unknown>, message: string) =>
      fake.state.logs.push({ level: 'warn', fields, message }),
    info: (fields: Record<string, unknown>, message: string) =>
      fake.state.logs.push({ level: 'info', fields, message }),
  }),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.resetModules();
  fake.state.startFails = false;
  fake.state.workers.length = 0;
  fake.state.logs.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

const freshModule = () => import('./page-stat-worker.ts');

test('a worker that cannot start hands each request back, and no start is tried again for a minute', async () => {
  const { lstatPages } = await freshModule();
  fake.state.startFails = true;

  await expect(lstatPages(['/a.md'])).resolves.toBeUndefined();
  fake.state.startFails = false;
  vi.advanceTimersByTime(59_999);
  await expect(lstatPages(['/a.md'])).resolves.toBeUndefined();
  expect(fake.state.workers).toHaveLength(0);

  vi.advanceTimersByTime(1);
  const later = lstatPages(['/a.md']);
  expect(fake.state.workers).toHaveLength(1);
  fake.state.workers[0]?.reply(1);
  await expect(later).resolves.toHaveLength(1);
});

test('a worker that fails or exits mid-request hands that request back, and the next worker starts a minute later', async () => {
  const { lstatPages } = await freshModule();

  const failed = lstatPages(['/a.md']);
  fake.state.workers[0]?.emit('error', new Error('Worker crashed'));
  fake.state.workers[0]?.emit('exit', 1);
  await expect(failed).resolves.toBeUndefined();
  await expect(lstatPages(['/a.md'])).resolves.toBeUndefined();
  expect(fake.state.workers).toHaveLength(1);

  vi.advanceTimersByTime(60_000);
  const exited = lstatPages(['/a.md']);
  expect(fake.state.workers).toHaveLength(2);
  fake.state.workers[1]?.emit('exit', 1);
  await expect(exited).resolves.toBeUndefined();
});

test('while one request is in flight, another is handed back at once and no second worker starts', async () => {
  const { lstatPages } = await freshModule();

  const stuck = lstatPages(['/stalled/a.md', '/stalled/b.md']);
  expect(fake.state.workers[0]?.refed).toBe(true);
  await expect(lstatPages(['/other/c.md'])).resolves.toBeUndefined();
  await expect(lstatPages(['/other/d.md'])).resolves.toBeUndefined();
  expect(fake.state.workers).toHaveLength(1);
  expect(fake.state.workers[0]?.posted).toEqual([['/stalled/a.md', '/stalled/b.md']]);

  fake.state.workers[0]?.reply(2);
  await expect(stuck).resolves.toHaveLength(2);
  expect(fake.state.workers[0]?.refed).toBe(false);
  const next = lstatPages(['/other/c.md']);
  fake.state.workers[0]?.reply(1);
  await expect(next).resolves.toHaveLength(1);
  expect(fake.state.workers).toHaveLength(1);
});

test('an idle worker is terminated after a minute and the next request starts a new one', async () => {
  const { lstatPages } = await freshModule();
  const first = lstatPages(['/a.md']);
  fake.state.workers[0]?.reply(1);
  await first;

  vi.advanceTimersByTime(59_999);
  expect(fake.state.workers[0]?.terminated).toBe(false);
  vi.advanceTimersByTime(1);
  expect(fake.state.workers[0]?.terminated).toBe(true);
  const second = lstatPages(['/a.md']);
  expect(fake.state.workers).toHaveLength(2);
  fake.state.workers[1]?.reply(1);
  await expect(second).resolves.toHaveLength(1);
});

test('a request held for 10 s is logged once with its folder, and its late reply counts the requests handed back', async () => {
  const { lstatPages } = await freshModule();
  const stuck = lstatPages(['/stalled/a.md', '/stalled/b.md']);

  vi.advanceTimersByTime(9_999);
  expect(fake.state.logs).toEqual([]);
  vi.advanceTimersByTime(1);
  await lstatPages(['/other/c.md']);
  await lstatPages(['/other/d.md']);
  vi.advanceTimersByTime(30_000);
  expect(fake.state.logs).toEqual([
    expect.objectContaining({
      level: 'warn',
      fields: { folder: '/stalled', pages: 2, waitedMs: 10_000 },
    }),
  ]);

  fake.state.workers[0]?.reply(2);
  await stuck;
  expect(fake.state.logs[1]).toMatchObject({
    level: 'info',
    fields: { folder: '/stalled', waitedMs: 40_000, handedBack: 2 },
  });
});

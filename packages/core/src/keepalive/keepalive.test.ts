import { setImmediate as runMicrotasks } from 'node:timers/promises';
import { describe, expect, test } from 'vitest';
import type { KeepaliveScheduler, MinimalWebSocket } from './keepalive.ts';
import { startKeepalive } from './keepalive.ts';

interface ManualScheduler extends KeepaliveScheduler {
  advance: (ms: number) => void;
  pending: () => number;
}

function createScheduler(): ManualScheduler {
  type Entry = { id: number; cb: () => void; dueAt: number };
  let now = 0;
  let nextId = 1;
  const queue: Entry[] = [];
  return {
    setTimeout: (cb, ms) => {
      const id = nextId++;
      queue.push({ id, cb, dueAt: now + ms });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (handle) => {
      const id = handle as unknown as number;
      const idx = queue.findIndex((e) => e.id === id);
      if (idx >= 0) queue.splice(idx, 1);
    },
    advance(ms) {
      now += ms;
      for (let pass = 0; pass < 100; pass++) {
        const due = queue.filter((e) => e.dueAt <= now);
        if (due.length === 0) return;
        for (const e of due) {
          const idx = queue.indexOf(e);
          if (idx >= 0) queue.splice(idx, 1);
          e.cb();
        }
      }
    },
    pending: () => queue.length,
  };
}

class FakeWebSocket implements MinimalWebSocket {
  readyState = 0;
  url: string;
  closed = false;
  private listeners: Record<string, Array<() => void>> = {
    open: [],
    close: [],
    error: [],
  };
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void {
    this.listeners[type].push(listener);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.fire('close');
  }
  fire(type: 'open' | 'close' | 'error'): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const l of this.listeners[type]) l();
  }
}

describe('startKeepalive', () => {
  test('constructor diagnostics redact URL-bearing causes and cap their length without a caller override', async () => {
    const scheduler = createScheduler();
    const warnings: Array<{ event: string; context?: Record<string, unknown> }> = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://127.0.0.1:4567',
      scheduler,
      createWebSocket: () => {
        throw new TypeError(
          `failed ws://127.0.0.1:4567/collab/keepalive?token=secret-value ${'x'.repeat(400)}`,
        );
      },
      logger: {
        info: () => undefined,
        debug: () => undefined,
        error: () => undefined,
        warn: (event, context) => warnings.push({ event, context }),
      },
    });
    try {
      await runMicrotasks();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        event: 'WebSocket constructor failed',
        context: { errorName: 'TypeError' },
      });
      const message = warnings[0]?.context?.errorMessage;
      expect(message).toContain('[endpoint]');
      expect(message).not.toContain('secret-value');
      expect(String(message).length).toBeLessThanOrEqual(200);
    } finally {
      handle.close();
    }
  });

  test('closing during URL resolution prevents a late socket and reconnect', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const { promise: pending, resolve: ready } = Promise.withResolvers<string>();
    const handle = startKeepalive({
      resolveWsUrl: () => pending,
      scheduler,
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        opened.push(socket);
        return socket;
      },
    });
    await runMicrotasks();
    handle.close();
    ready('ws://localhost:12345');
    await runMicrotasks();
    expect(opened).toEqual([]);
    expect(scheduler.pending()).toBe(0);
  });

  test('closing aborts an in-flight resolver without a reconnect warning', async () => {
    const scheduler = createScheduler();
    const warnings: string[] = [];
    const { promise: wasAborted, resolve: aborted } = Promise.withResolvers<void>();
    const handle = startKeepalive({
      resolveWsUrl: (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted();
            reject(new Error('Intentional close'));
          });
        }),
      scheduler,
      logger: {
        info: () => undefined,
        warn: (message) => warnings.push(message),
        error: () => undefined,
        debug: () => undefined,
      },
      createWebSocket: () => new FakeWebSocket('unused'),
    });
    await runMicrotasks();
    handle.close();
    await wasAborted;
    await runMicrotasks();
    expect(warnings).toEqual([]);
    expect(scheduler.pending()).toBe(0);
  });
  test('connects immediately when resolveWsUrl returns a URL', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      pid: process.pid,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });

    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).toContain('ws://localhost:12345/collab/keepalive');
    expect(opened[0].url).toContain(`pid=${process.pid}`);

    opened[0].fire('open');
    expect(handle.isConnected()).toBe(true);
    handle.close();
  });

  test('schedules a reconnect when resolveWsUrl returns undefined', async () => {
    const scheduler = createScheduler();
    let calls = 0;
    const handle = startKeepalive({
      resolveWsUrl: async () => {
        calls++;
        return undefined;
      },
      scheduler,
      initialBackoffMs: 100,
      createWebSocket: () => new FakeWebSocket('unused'),
    });

    await runMicrotasks();
    expect(calls).toBe(1);
    expect(scheduler.pending()).toBe(1);

    scheduler.advance(100);
    await runMicrotasks();
    expect(calls).toBe(2);

    handle.close();
  });

  test('schedules a reconnect when resolveWsUrl rejects', async () => {
    const scheduler = createScheduler();
    const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => {
        throw new Error('lock file unreadable');
      },
      scheduler,
      initialBackoffMs: 100,
      createWebSocket: () => new FakeWebSocket('unused'),
      logger: {
        info: () => undefined,
        warn: (message, context) => warnings.push({ message, context }),
        error: () => undefined,
        debug: () => undefined,
      },
    });

    await runMicrotasks();
    expect(scheduler.pending()).toBe(1);
    expect(warnings).toContainEqual({
      message: 'resolveWsUrl threw',
      context: {
        errorName: 'Error',
        errorMessage: 'lock file unreadable',
      },
    });
    handle.close();
  });

  test('schedules a reconnect when createWebSocket throws', async () => {
    const scheduler = createScheduler();
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      initialBackoffMs: 100,
      createWebSocket: () => {
        throw new Error('bad URL');
      },
    });

    await runMicrotasks();
    expect(scheduler.pending()).toBe(1);
    handle.close();
  });

  test('reconnects with exponential backoff after server-side close', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      initialBackoffMs: 100,
      maxBackoffMs: 1000,
      rng: () => 0,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });

    await runMicrotasks();
    expect(opened.length).toBe(1);

    opened[0].fire('close');
    expect(scheduler.pending()).toBe(1);
    scheduler.advance(100);
    await runMicrotasks();
    expect(opened.length).toBe(2);

    opened[1].fire('close');
    scheduler.advance(100);
    await runMicrotasks();
    expect(opened.length).toBe(2);
    scheduler.advance(100);
    await runMicrotasks();
    expect(opened.length).toBe(3);

    handle.close();
  });

  test('resets backoff after a successful open', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      initialBackoffMs: 100,
      rng: () => 0,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });

    await runMicrotasks();
    opened[0].fire('open');
    opened[0].fire('close');
    scheduler.advance(100);
    await runMicrotasks();
    expect(opened.length).toBe(2);

    opened[1].fire('close');
    scheduler.advance(100);
    await runMicrotasks();
    expect(opened.length).toBe(2);
    scheduler.advance(100);
    await runMicrotasks();
    expect(opened.length).toBe(3);

    handle.close();
  });

  test('emits a debug breadcrumb on websocket error events', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const debugEvents: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const logger = {
      sessionId: 'keepalive-test',
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: (msg: string, ctx: Record<string, unknown> = {}) => {
        debugEvents.push({ msg, ctx });
      },
      child: () => logger,
      asCallback: () => () => {},
    };
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      logger,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });

    await runMicrotasks();
    opened[0].fire('error');

    expect(debugEvents).toContainEqual({
      msg: 'websocket error observed',
      ctx: {
        url: 'ws://localhost:12345',
        readyState: 0,
        reason: 'error-event',
      },
    });

    handle.close();
  });

  test('close() stops further reconnects and closes the WS', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      initialBackoffMs: 100,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });

    await runMicrotasks();
    expect(opened.length).toBe(1);

    handle.close();
    expect(opened[0].closed).toBe(true);
    expect(scheduler.pending()).toBe(0);

    scheduler.advance(60_000);
    await runMicrotasks();
    expect(opened.length).toBe(1);
  });

  test('close() is idempotent', () => {
    const handle = startKeepalive({
      resolveWsUrl: async () => undefined,
      initialBackoffMs: 100,
      createWebSocket: () => new FakeWebSocket('unused'),
    });
    handle.close();
    expect(() => handle.close()).not.toThrow();
  });

  test('URL omits connectionId query param when option is not set', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });
    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).not.toContain('connectionId=');
    handle.close();
  });

  test('URL contains connectionId= when option is set (deterministic cleanup)', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      connectionId: 'abcdef12-3456-7890-abcd-ef1234567890',
      pid: process.pid,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });
    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).toContain('connectionId=abcdef12-3456-7890-abcd-ef1234567890');
    expect(opened[0].url).toContain(`pid=${process.pid}`);
    handle.close();
  });

  test('URL percent-encodes connectionId values containing reserved characters', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      connectionId: 'user/agent=1&2',
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });
    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).toContain('connectionId=user%2Fagent%3D1%262');
    handle.close();
  });

  test('URL carries no client version params', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      connectionId: 'cid-1',
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });
    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).not.toContain('clientProtocol');
    expect(opened[0].url).not.toContain('clientRuntime');
    expect(opened[0].url).not.toContain('clientKind');
    handle.close();
  });

  test('URL omits pid when no pid option is provided (browser-safe)', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });
    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).toBe('ws://localhost:12345/collab/keepalive');
    expect(opened[0].url).not.toContain('pid=');
    handle.close();
  });

  test('URL carries no identity params when displayName/clientName/colorSeed are omitted', async () => {
    const scheduler = createScheduler();
    const opened: FakeWebSocket[] = [];
    const handle = startKeepalive({
      resolveWsUrl: async () => 'ws://localhost:12345',
      scheduler,
      connectionId: 'cid-presence-invisible',
      createWebSocket: (url) => {
        const fake = new FakeWebSocket(url);
        opened.push(fake);
        return fake;
      },
    });
    await runMicrotasks();
    expect(opened.length).toBe(1);
    expect(opened[0].url).toContain('connectionId=cid-presence-invisible');
    expect(opened[0].url).not.toContain('displayName=');
    expect(opened[0].url).not.toContain('clientName=');
    expect(opened[0].url).not.toContain('colorSeed=');
    handle.close();
  });
});

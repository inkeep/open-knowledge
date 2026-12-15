import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, metrics, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flushLocalSpanFile, getTracer, initTelemetry, shutdownTelemetry } from './telemetry.ts';

const seam = vi.hoisted(() => ({
  root: undefined as string | undefined,
  held: [] as Array<() => void>,
  reached: Promise.withResolvers<void>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fsp = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile = (async (...args: Parameters<typeof fsp.writeFile>) => {
    const [file] = args;
    if (seam.root !== undefined && typeof file === 'string' && file.startsWith(seam.root)) {
      seam.reached.resolve();
      await new Promise<void>((resolve) => seam.held.push(resolve));
    }
    return fsp.writeFile(...args);
  }) as typeof fsp.writeFile;
  return { ...fsp, default: { ...fsp, writeFile }, writeFile };
});

let brainDir: string;

beforeEach(async () => {
  await shutdownTelemetry();
  brainDir = mkdtempSync(join(tmpdir(), 'ok-telemetry-flush-bound-'));
  seam.root = brainDir;
  seam.reached = Promise.withResolvers<void>();
});

afterEach(async () => {
  vi.useRealTimers();
  seam.root = undefined;
  for (const release of seam.held.splice(0)) release();
  await shutdownTelemetry();
  trace.disable();
  metrics.disable();
  context.disable();
  rmSync(brainDir, { recursive: true, force: true });
});

test('flushing the local span file gives up after five seconds when its write never finishes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  initTelemetry({
    localSink: {
      projectDir: brainDir,
      home: join(brainDir, 'home'),
      spansMaxBytes: 1_048_576,
      attributeDenylist: [],
    },
  });
  getTracer().startSpan('stalled-write').end();

  let settled = false;
  const flushing = flushLocalSpanFile().then(() => {
    settled = true;
  });
  await seam.reached.promise;
  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await flushing;
  expect(settled).toBe(true);
});

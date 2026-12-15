import type { CloudAssetWriteResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createAssetStatusRelay } from './asset-status-relay.ts';
import type { AssetWriter } from './asset-write.ts';
import type { WriteToLinkOutcome } from './asset-write-telemetry.ts';
import { createWriteToLinkTimer } from './write-to-link.ts';

const BRAIN_A = 'https://cloud.example/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRAIN_B = 'https://cloud.example/projects/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BUDGET_MS = 1_500;
const T0 = Date.parse('2026-10-05T12:00:00Z');

interface Recorded {
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly outcome: WriteToLinkOutcome;
}

function answering(result: CloudAssetWriteResult, tookMs = 0): AssetWriter {
  return {
    write: async () => {
      vi.advanceTimersByTime(tookMs);
      return result;
    },
  };
}

function rig() {
  const recorded: Recorded[] = [];
  const timer = createWriteToLinkTimer({
    budgetMs: BUDGET_MS,
    record: (startedAtMs, endedAtMs, outcome) => recorded.push({ startedAtMs, endedAtMs, outcome }),
  });
  return { timer, recorded };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('write-to-link timing', () => {
  test('a written file whose created event reaches a window closes as created at that moment', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: false }, 40));

    await writer.write(BRAIN_A, {});
    vi.advanceTimersByTime(200);
    timer.created(BRAIN_A, 'shot.png');

    expect(recorded).toEqual([{ startedAtMs: T0, endedAtMs: T0 + 240, outcome: 'created' }]);
  });

  test('without a created event inside the wait budget it closes as fallback-timeout', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: false }, 40));

    await writer.write(BRAIN_A, {});
    vi.advanceTimersByTime(BUDGET_MS - 1);
    expect(recorded).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(recorded).toEqual([
      { startedAtMs: T0, endedAtMs: T0 + 40 + BUDGET_MS, outcome: 'fallback-timeout' },
    ]);
  });

  test('a created event after the budget ran out records nothing more', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: false }));

    await writer.write(BRAIN_A, {});
    vi.advanceTimersByTime(BUDGET_MS);
    timer.created(BRAIN_A, 'shot.png');

    expect(recorded.map((span) => span.outcome)).toEqual(['fallback-timeout']);
  });

  test('a created event for another path or another brain leaves the wait open', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: false }));

    await writer.write(BRAIN_A, {});
    timer.created(BRAIN_A, 'other.png');
    timer.created(BRAIN_B, 'shot.png');
    expect(recorded).toEqual([]);
    vi.advanceTimersByTime(300);
    timer.created(BRAIN_A, 'shot.png');

    expect(recorded).toEqual([{ startedAtMs: T0, endedAtMs: T0 + 300, outcome: 'created' }]);
  });

  test('a refused write closes at once as refused', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: false, reason: 'unsupported-file' }, 15));

    await expect(writer.write(BRAIN_A, {})).resolves.toEqual({
      ok: false,
      reason: 'unsupported-file',
    });

    expect(recorded).toEqual([{ startedAtMs: T0, endedAtMs: T0 + 15, outcome: 'refused' }]);
  });

  test('a write that links an existing same-bytes file closes at once as deduped', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: true }, 15));

    await writer.write(BRAIN_A, {});
    vi.advanceTimersByTime(BUDGET_MS);

    expect(recorded).toEqual([{ startedAtMs: T0, endedAtMs: T0 + 15, outcome: 'deduped' }]);
  });

  test('disposing drops every open wait without recording it', async () => {
    const { timer, recorded } = rig();
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: false }));

    await writer.write(BRAIN_A, {});
    timer.dispose();
    vi.advanceTimersByTime(BUDGET_MS);
    timer.created(BRAIN_A, 'shot.png');

    expect(recorded).toEqual([]);
  });
});

describe('write-to-link timing composed with the project-scoped relay', () => {
  test("the created event reaching the dropping brain's window closes the wait", async () => {
    const { timer, recorded } = rig();
    const relay = createAssetStatusRelay({
      windows: () => [{ id: 1, send: () => {} }],
      brainOf: (id) => (id === 1 ? BRAIN_A : null),
      onCreatedDelivered: (brainUrl, relPath) => timer.created(brainUrl, relPath),
    });
    const writer = timer.track(answering({ ok: true, path: 'shot.png', deduped: false }));

    await writer.write(BRAIN_A, {});
    vi.advanceTimersByTime(120);
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'shot.png',
      reservedPath: 'shot-1.png',
      uploadId: 'up-1',
      deduped: false,
    });

    expect(recorded).toEqual([{ startedAtMs: T0, endedAtMs: T0 + 120, outcome: 'created' }]);
  });
});

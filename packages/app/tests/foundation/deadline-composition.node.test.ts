import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import stock from '../../playwright.config.ts';
import {
  nestedRunHostingShortfall,
  OWNED_WORKER_CASE_CALLER,
  OWNED_WORKER_OUTER_DEADLINE_MS,
} from '../stress/_helpers/port-ownership/owned-worker-deadlines.test-helper.ts';
import {
  WORKER_SERVER_BUDGET_RESERVES,
  WORKER_SERVER_BUDGET_TOTAL_MS,
} from '../stress/_helpers/worker-server-budget.ts';

const WORKER_SLOT_WITHOUT_WARMUP_MS =
  WORKER_SERVER_BUDGET_TOTAL_MS -
  WORKER_SERVER_BUDGET_RESERVES.warmupGoto -
  WORKER_SERVER_BUDGET_RESERVES.warmupVisible;

function definedMs(value: number | undefined, field: string): number {
  if (value === undefined) throw new Error(`${field} is not set`);
  return value;
}

async function ownedWorkerRunDeadlineMs(): Promise<number> {
  const runDir = mkdtempSync(join(tmpdir(), 'ok-ownership-deadline-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(runDir, { recursive: true, force: true });
  });
  vi.stubEnv('OK_PORT_OWNERSHIP_RUN_DIR', runDir);
  vi.stubEnv('OK_PORT_OWNERSHIP_CALLER', OWNED_WORKER_CASE_CALLER);
  const { default: config } = await import(
    '../stress/_helpers/port-ownership/ownership-run.config.ts?owned-worker-deadline'
  );
  return definedMs(config.globalTimeout, 'the owned worker run globalTimeout');
}

describe('owned worker ownership run deadlines', () => {
  it('give the nested run more than the worker slot left without the warmup', async () => {
    expect(await ownedWorkerRunDeadlineMs()).toBeGreaterThan(WORKER_SLOT_WITHOUT_WARMUP_MS);
  });

  it('let the hosting test report the nested run inside its own deadline', async () => {
    const nestedRunDeadlineMs = await ownedWorkerRunDeadlineMs();

    expect(
      nestedRunHostingShortfall(OWNED_WORKER_OUTER_DEADLINE_MS, nestedRunDeadlineMs),
    ).toBeUndefined();
  });

  it('refuse to host the nested run under the stock per-test deadline', async () => {
    const nestedRunDeadlineMs = await ownedWorkerRunDeadlineMs();
    const stockTimeoutMs = definedMs(stock.timeout, 'the stock per-test timeout');

    expect(nestedRunHostingShortfall(stockTimeoutMs, nestedRunDeadlineMs)).toContain(
      `the hosting test's ${stockTimeoutMs}ms deadline cannot report a nested run bounded at ${nestedRunDeadlineMs}ms`,
    );
  });
});

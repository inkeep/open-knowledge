import {
  WORKER_SERVER_BUDGET_RESERVES,
  WORKER_SERVER_BUDGET_TOTAL_MS,
} from '../worker-server-budget.ts';

export const OWNED_WORKER_CASE_CALLER = 'owned-dev-server.ts';

export const WORKER_ALLOWANCE_WITHOUT_WARMUP_MS =
  WORKER_SERVER_BUDGET_TOTAL_MS -
  WORKER_SERVER_BUDGET_RESERVES.warmupGoto -
  WORKER_SERVER_BUDGET_RESERVES.warmupVisible;

export const NESTED_WORKER_LOAD_AND_REPORT_RESERVE_MS = 30_000;

export const NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS = 60_000;

export const PRODUCTION_SHELL_STARTUP_CALLER = 'production-shell-startup';

export const PRODUCTION_SHELL_STARTUP_NESTED_DEADLINE_MS =
  WORKER_SERVER_BUDGET_TOTAL_MS + NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS;

export const PRODUCTION_SHELL_STARTUP_OUTER_DEADLINE_MS =
  PRODUCTION_SHELL_STARTUP_NESTED_DEADLINE_MS + NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS;

export const OWNED_WORKER_NESTED_RUN_DEADLINE_MS =
  WORKER_ALLOWANCE_WITHOUT_WARMUP_MS + NESTED_WORKER_LOAD_AND_REPORT_RESERVE_MS;

export const OWNED_WORKER_OUTER_DEADLINE_MS =
  OWNED_WORKER_NESTED_RUN_DEADLINE_MS + NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS;

export function nestedRunHostingShortfall(
  hostTimeoutMs: number,
  nestedRunDeadlineMs: number,
): string | undefined {
  const requiredMs = nestedRunDeadlineMs + NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS;
  if (hostTimeoutMs >= requiredMs) return undefined;
  return `the hosting test's ${hostTimeoutMs}ms deadline cannot report a nested run bounded at ${nestedRunDeadlineMs}ms: it needs ${requiredMs}ms, the nested run's deadline plus the ${NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS}ms reserve for launching the nested runner before its deadline starts, draining its output, parsing its report and releasing its scratch`;
}

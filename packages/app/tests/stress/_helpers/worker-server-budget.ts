export const WORKER_SERVER_BUDGET_TOTAL_MS = 240_000;

export const WORKER_SERVER_BUDGET_RESERVES = {
  apiConfig: 2_000,
  collabSync: 10_000,
  warmupGoto: 60_000,
  warmupVisible: 60_000,
  devServerReap: 5_000,
  setupOverhead: 15_000,
  teardown: 15_000,
} as const;

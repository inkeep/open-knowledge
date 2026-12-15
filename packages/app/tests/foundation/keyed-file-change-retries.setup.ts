import { afterAll, beforeEach, vi } from 'vitest';

const timing = () => import('@/lib/keyed-file-change-timing');

beforeEach(async () => {
  const { KEYED_FILE_CHANGE_TIMING } = await timing();
  vi.spyOn(KEYED_FILE_CHANGE_TIMING, 'wait').mockImplementation(
    async (_ms, signal) => !signal.aborted,
  );
});

afterAll(async () => {
  const { KEYED_FILE_CHANGE_TIMING } = await timing();
  if (vi.isMockFunction(KEYED_FILE_CHANGE_TIMING.wait)) KEYED_FILE_CHANGE_TIMING.wait.mockRestore();
});

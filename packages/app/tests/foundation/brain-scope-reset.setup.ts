import { afterAll, afterEach, beforeEach } from 'vitest';

let brainPathAtTestStart: string | null = null;

const loadBrainScope = () => import('@/lib/brain-scope');

beforeEach(async () => {
  const { getBrainScope } = await loadBrainScope();
  brainPathAtTestStart = getBrainScope().brainPath;
});

afterEach(async () => {
  const { getBrainScope, initializeBrainScope } = await loadBrainScope();
  if (getBrainScope().brainPath === brainPathAtTestStart) return;
  initializeBrainScope({ brainPath: brainPathAtTestStart });
});

afterAll(async () => {
  const { getBrainScope, initializeBrainScope } = await loadBrainScope();
  if (getBrainScope().brainPath === null) return;
  initializeBrainScope({ brainPath: null });
});

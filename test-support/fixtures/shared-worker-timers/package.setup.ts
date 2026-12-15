import { expect } from 'vitest';
import { worker } from './worker.test-helper.ts';

if (expect.getState().testPath?.endsWith('01-failed.fixture.ts')) {
  worker.enteredFailedSetup = true;
  globalThis.setTimeout = Object.assign(() => {
    throw new Error('Timer left by the failed setup');
  }, globalThis.setTimeout);
  throw new Error('Planted package setup failure');
}

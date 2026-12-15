import { expect } from 'vitest';
import { enter } from './shared-worker-timers.ts';

const file = expect.getState().testPath;
if (!file) throw new Error('Shared-worker timer setup requires a file');
enter(file);

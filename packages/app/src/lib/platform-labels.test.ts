import { expect, test } from 'vitest';
import { thisComputerLabel } from './platform-labels';

test.each([
  ['darwin', 'This Mac'],
  ['win32', 'This PC'],
  ['linux', 'This computer'],
] as const)('this computer is named for its system: %s calls it %s', (platform, label) => {
  expect(thisComputerLabel(platform)).toBe(label);
});

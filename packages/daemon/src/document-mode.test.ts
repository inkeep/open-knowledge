import { describe, expect, test } from 'vitest';
import { executableBitOf } from './asset-model.ts';
import { documentModeStep } from './document-mode.ts';

describe('the executable bit a synced document carries', () => {
  test.each([
    { local: false, base: false, cloud: false, step: { kind: 'none' } },
    { local: true, base: true, cloud: true, step: { kind: 'none' } },
    { local: true, base: false, cloud: false, step: { kind: 'push', executable: true } },
    { local: false, base: true, cloud: true, step: { kind: 'push', executable: false } },
    { local: false, base: false, cloud: true, step: { kind: 'apply', executable: true } },
    { local: true, base: true, cloud: false, step: { kind: 'apply', executable: false } },
    { local: true, base: false, cloud: true, step: { kind: 'settle', executable: true } },
    { local: false, base: true, cloud: false, step: { kind: 'settle', executable: false } },
  ] as const)(
    'with the file $local, the last agreed bit $base and the cloud $cloud, the step is $step.kind',
    ({ local, base, cloud, step }) => {
      expect(documentModeStep({ local, base, cloud })).toEqual(step);
    },
  );

  test.each([
    { local: false, base: false, cloud: true, step: { kind: 'push', executable: false } },
    { local: true, base: true, cloud: false, step: { kind: 'push', executable: true } },
    { local: true, base: false, cloud: false, step: { kind: 'push', executable: true } },
    { local: true, base: false, cloud: true, step: { kind: 'settle', executable: true } },
    { local: false, base: false, cloud: false, step: { kind: 'settle', executable: false } },
    { local: undefined, base: false, cloud: true, step: { kind: 'none' } },
  ] as const)(
    'while a bit this folder sent has no answer, with the file $local, the last agreed bit $base and the cloud $cloud, the step is $step.kind',
    ({ local, base, cloud, step }) => {
      for (const outstanding of [false, true])
        expect(documentModeStep({ local, base, cloud, outstanding })).toEqual(step);
    },
  );

  test('on Windows the daemon changes no mode', () => {
    const local = executableBitOf(0o100755, 'win32');
    for (const base of [false, true])
      for (const cloud of [false, true])
        expect(documentModeStep({ local, base, cloud })).toEqual({ kind: 'none' });
  });
});

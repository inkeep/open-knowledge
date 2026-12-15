import { describe, expect, test } from 'vitest';
import { cloudBrainNameProblem, isConvertStageTerminal } from './cloud-convert';

describe('cloudBrainNameProblem', () => {
  test('trims before checking and caps at the public API limit', () => {
    expect(cloudBrainNameProblem('  Team Notes  ')).toBeNull();
    expect(cloudBrainNameProblem('   ')).toBe('empty');
    expect(cloudBrainNameProblem(` ${'n'.repeat(120)} `)).toBeNull();
    expect(cloudBrainNameProblem('n'.repeat(121))).toBe('too-long');
  });
});

describe('category and stage helpers', () => {
  test('terminal stages end polling', () => {
    expect(
      (['ready', 'needs-attention', 'stopped', 'failed'] as const).every(isConvertStageTerminal),
    ).toBe(true);
    expect(
      (['preparing', 'creating', 'uploading', 'checking', 'connecting'] as const).some(
        isConvertStageTerminal,
      ),
    ).toBe(false);
  });
});

import { expect, test } from 'vitest';
import { localDiskNameHazard, localDiskSegmentHazard } from './windows-names.ts';

test.each([
  ['What?.md', 'posix', null],
  ['con', 'posix', null],
  ['trail .png', 'posix', null],
  ['c\\d.md', 'posix', 'backslash'],
  ['c\\d.md', 'windows', 'backslash'],
  ['What?.md', 'windows', 'reserved-character'],
  ['a:b.md', 'windows', 'reserved-character'],
  ['bell\u0007.md', 'windows', 'control-character'],
  ['dir.', 'windows', 'trailing-dot-or-space'],
  ['con', 'windows', 'device-name'],
  ['nul.txt', 'windows', 'device-name'],
  ['x'.repeat(256), 'windows', 'too-long'],
  ['notes .md', 'windows', null],
] as const)('a segment %j on %s is held as %s', (segment, rules, hazard) => {
  expect(localDiskSegmentHazard(segment, rules)).toBe(hazard);
});

test('a path takes the hazard of its first refused segment', () => {
  expect(localDiskNameHazard('docs/con/What?.md', 'windows')).toBe('device-name');
  expect(localDiskNameHazard('docs/con/What?.md', 'posix')).toBeNull();
  expect(localDiskNameHazard('docs/a\\b/page.md', 'posix')).toBe('backslash');
});

import { describe, expect, test } from 'vitest';
import { passageTextRange } from './passage-text-range';

const SOURCE = [
  '# Setup',
  '',
  '| Step | Owner |',
  '| --- | --- |',
  '| Invite people | Admin |',
  '',
  'Run the build.',
].join('\n');

describe('finding a quoted passage in markdown source', () => {
  test('finds a single-piece passage where it appears', () => {
    const at = SOURCE.indexOf('Run the build.');
    expect(passageTextRange(SOURCE, 'Run the build.')).toEqual({ from: at, to: at + 14 });
  });

  test('spans a passage split across table cells, from its first piece to its last', () => {
    const range = passageTextRange(SOURCE, 'Invite people\nAdmin');
    expect(range).not.toBeNull();
    expect(SOURCE.slice(range?.from, range?.to)).toBe('Invite people | Admin');
  });

  test('spans a passage split across paragraphs separated by a blank line', () => {
    const range = passageTextRange(SOURCE, 'Admin\nRun the build.');
    expect(SOURCE.slice(range?.from, range?.to)).toBe('Admin |\n\nRun the build.');
  });

  test('does not match pieces that appear out of order', () => {
    expect(passageTextRange(SOURCE, 'Admin\nInvite people')).toBeNull();
  });

  test('a passage that is gone has no range', () => {
    expect(passageTextRange(SOURCE, 'Deleted sentence.')).toBeNull();
  });
});

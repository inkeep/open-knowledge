import { containsConflictMarkers } from '@inkeep/openknowledge-server/merge';
import { describe, expect, test } from 'vitest';
import { containsConflictBlock } from './conflict-block.ts';

describe('containsConflictBlock', () => {
  test('a complete merge block is a conflict', () => {
    expect(
      containsConflictBlock('intro\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n'),
    ).toBe(true);
  });

  test('a diff3 block with a base section is a conflict', () => {
    expect(
      containsConflictBlock(
        '<<<<<<< ours\nmine\n||||||| base\norig\n=======\ntheirs\n>>>>>>> theirs\n',
      ),
    ).toBe(true);
  });

  test('a block with CRLF line endings or bare markers is a conflict', () => {
    expect(containsConflictBlock('<<<<<<< a\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\n')).toBe(true);
    expect(containsConflictBlock('<<<<<<<\nx\n=======\ny\n>>>>>>>\n')).toBe(true);
  });

  test('a setext heading underline of exactly seven equals signs is not a conflict', () => {
    const setext = 'Release Notes\n=======\n\nWe shipped it.\n';
    expect(containsConflictMarkers(setext)).toBe(true);
    expect(containsConflictBlock(setext)).toBe(false);
  });

  test('stray markers that never form a block are not a conflict', () => {
    expect(containsConflictBlock('<<<<<<< ours\nmine\n')).toBe(false);
    expect(containsConflictBlock('prose\n>>>>>>> theirs\n')).toBe(false);
    expect(containsConflictBlock('<<<<<<< ours\nmine\n>>>>>>> theirs\n')).toBe(false);
    expect(containsConflictBlock('>>>>>>> a\n=======\n<<<<<<< b\n')).toBe(false);
  });

  test('markers that are only part of a longer run are not block lines', () => {
    expect(containsConflictBlock('<<<<<<<< a\n========\n>>>>>>>> b\n')).toBe(false);
    expect(containsConflictBlock('<<<<<<< a\n======= not alone\n>>>>>>> b\n')).toBe(false);
  });
});

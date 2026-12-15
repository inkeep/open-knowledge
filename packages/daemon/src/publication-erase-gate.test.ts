import { CUSTODY_PUBLICATION_OP_IDS } from '@inkeep/openknowledge-sqlite-storage/local-projection/erase-gate';
import { expect, test } from 'vitest';
import { PUBLICATION_OP_ID } from './publication.ts';
import { PUBLICATION_ABSENCE_OP_ID } from './publication-absence.ts';

test('the local erase gate waits on exactly the custody publication records', () => {
  expect(CUSTODY_PUBLICATION_OP_IDS).toEqual([PUBLICATION_OP_ID, PUBLICATION_ABSENCE_OP_ID]);
});

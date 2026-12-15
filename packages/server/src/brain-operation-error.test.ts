import { expect, test } from 'vitest';
import { CommittedChangeError } from './brain-operation-error.ts';

test('a committed change report cannot unsay that the change committed or where it stopped', () => {
  const report = { committed: false, stoppedAt: 'elsewhere', deleted: ['.cursor/skills/alpha'] };

  expect(new CommittedChangeError(new Error('busy'), 'copy-placement', report).extensions).toEqual({
    committed: true,
    stoppedAt: 'copy-placement',
    deleted: ['.cursor/skills/alpha'],
  });
});

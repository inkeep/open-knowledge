import { describe, expect, test } from 'vitest';
import {
  ContentTrashPutError,
  ContentTrashStillMovingError,
  ContentTrashUnsettledError,
} from './content-trash.ts';
import { restoreUnsettledProblem, trashPutFailureProblem } from './trash-answers.ts';

const fileError = (code: string, message: string) => Object.assign(new Error(message), { code });

describe('a trash put that failed on a file error', () => {
  test.each([
    {
      name: 'a folder another app holds open, with nothing deleted',
      target: { kind: 'folder' as const, path: 'gone' },
      cause: fileError('EBUSY', "EBUSY: resource busy or locked, rename '/abs/gone' -> '/abs/t'"),
      detail:
        'OpenKnowledge could not move the folder gone to the trash (EBUSY: resource busy or locked). Delete it again once that error clears.',
    },
    {
      name: 'an error whose message does not start with its code',
      target: { kind: 'asset' as const, path: 'scan.pdf' },
      cause: fileError('EPERM', "operation not permitted at '/abs/scan.pdf'"),
      detail:
        'OpenKnowledge could not move the file scan.pdf to the trash (EPERM). Delete it again once that error clears.',
    },
  ])('$name names the item and the error without its paths', ({ target, cause, detail }) => {
    const problem = trashPutFailureProblem(target, new ContentTrashPutError(cause)).problem;
    expect(problem).toMatchObject({ status: 503, type: 'urn:openknowledge:error:trash-failed' });
    expect(problem.options?.detail).toBe(detail);
  });

  test('a failure with no file error behind it carries no detail', () => {
    const problem = trashPutFailureProblem(
      { kind: 'folder', path: 'gone' },
      new ContentTrashPutError(new Error('database is busy')),
    ).problem;
    expect(problem.options).not.toHaveProperty('detail');
    expect(problem.options?.extensions).toEqual({ committed: false });
  });
});

describe('a folder put refused while items of another folder are still moving out of it answers concurrent-operation', () => {
  test.each([
    {
      name: 'one page moving to one folder',
      type: 'urn:openknowledge:error:concurrent-operation',
      items: [{ path: 'c.md', movingTo: 'moved' }],
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since c.md in it is still moving to moved. Delete sub again once it has.',
    },
    {
      name: 'three items moving to two folders',
      type: 'urn:openknowledge:error:concurrent-operation',
      items: [
        { path: 'a.md', movingTo: 'moved' },
        { path: 'c.md', movingTo: 'other' },
        { path: 'x/', movingTo: 'moved' },
      ],
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since a.md, c.md and x/ in it are still moving to moved and other. Delete sub again once they have.',
    },
    {
      name: 'more items than it names, one moving to the top of the project',
      type: 'urn:openknowledge:error:concurrent-operation',
      items: [
        { path: 'a.md', movingTo: 'moved' },
        { path: 'b.md', movingTo: '' },
        { path: 'c.md', movingTo: 'other' },
        { path: 'd.md', movingTo: 'moved' },
        { path: 'e.md', movingTo: '' },
      ],
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since a.md, b.md, c.md and 2 more in it are still moving to the top of the brain, moved and other. Delete sub again once they have.',
    },
    {
      name: 'names holding control and bidirectional characters',
      type: 'urn:openknowledge:error:concurrent-operation',
      items: [
        { path: 'a\u0007.md', movingTo: 'other\u001b' },
        { path: 'c‮.md', movingTo: 'mo⁦ved' },
      ],
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since a\\u0007.md and c\\u202e.md in it are still moving to mo\\u2066ved and other\\u001b. Delete sub again once they have.',
    },
  ])('$name names what is moving and where', ({ type, items, detail }) => {
    const problem = trashPutFailureProblem(
      { kind: 'folder', path: 'sub' },
      new ContentTrashPutError(new ContentTrashStillMovingError(items)),
    ).problem;
    expect(problem).toMatchObject({ status: 503, type });
    expect(problem.options?.detail).toBe(detail);
  });

  test('the answer carries the folder, the first three moving items with where each is going, and how many there are', () => {
    const problem = trashPutFailureProblem(
      { kind: 'folder', path: 'sub' },
      new ContentTrashPutError(
        new ContentTrashStillMovingError([
          { path: 'a.md', movingTo: 'moved' },
          { path: 'b.md', movingTo: '' },
          { path: 'c.md', movingTo: 'other' },
          { path: 'd.md', movingTo: 'moved' },
          { path: 'e.md', movingTo: '' },
        ]),
      ),
    ).problem;
    expect(problem.options?.extensions).toEqual({
      committed: false,
      stillMoving: {
        folder: 'sub',
        items: [
          { path: 'a.md', movingTo: 'moved' },
          { path: 'b.md', movingTo: '' },
          { path: 'c.md', movingTo: 'other' },
        ],
        total: 5,
      },
    });
  });
});

describe('a folder put refused while the brain is unsettled', () => {
  test.each([
    {
      reason: 'git-operation' as const,
      status: 409,
      type: 'urn:openknowledge:error:git-operation-in-progress',
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since a Git operation is in progress in the brain. Delete sub again once it ends.',
    },
    {
      reason: 'file-conflict' as const,
      status: 503,
      type: 'urn:openknowledge:error:document-in-conflict',
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since a file conflict in the brain is waiting to be resolved. Delete sub again once it is.',
    },
    {
      reason: 'items-moving' as const,
      status: 503,
      type: 'urn:openknowledge:error:concurrent-operation',
      detail:
        'OpenKnowledge did not move the folder sub to the trash, since items in the brain are still moving into or out of place. Delete sub again once they have.',
    },
  ])(
    '$reason is named as the cause and in the problem type',
    ({ reason, status, type, detail }) => {
      const problem = trashPutFailureProblem(
        { kind: 'folder', path: 'sub' },
        new ContentTrashPutError(new ContentTrashUnsettledError(reason)),
      ).problem;
      expect(problem).toMatchObject({ status, type });
      expect(problem.options?.detail).toBe(detail);
    },
  );
});

describe('a restore refused while the brain is unsettled', () => {
  test.each([
    {
      reason: 'git-operation' as const,
      status: 409,
      type: 'urn:openknowledge:error:git-operation-in-progress',
      detail:
        'OpenKnowledge did not restore this entry from the trash, since a Git operation is in progress in the brain. Restore it again once it ends.',
    },
    {
      reason: 'file-conflict' as const,
      status: 503,
      type: 'urn:openknowledge:error:document-in-conflict',
      detail:
        'OpenKnowledge did not restore this entry from the trash, since a file conflict in the brain is waiting to be resolved. Restore it again once it is.',
    },
    {
      reason: 'items-moving' as const,
      status: 503,
      type: 'urn:openknowledge:error:concurrent-operation',
      detail:
        'OpenKnowledge did not restore this entry from the trash, since items in the brain are still moving into or out of place. Restore it again once they have.',
    },
  ])('$reason is named as the cause', ({ reason, status, type, detail }) => {
    const problem = restoreUnsettledProblem(new ContentTrashUnsettledError(reason))?.problem;
    expect(problem).toMatchObject({ status, type });
    expect(problem?.options?.detail).toBe(detail);
  });

  test('any other failure is not an unsettled refusal', () => {
    expect(restoreUnsettledProblem(new Error('boom'))).toBeUndefined();
  });
});

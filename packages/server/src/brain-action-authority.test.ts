import { expect, test } from 'vitest';
import { DocumentClosingError } from './agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type DocumentActionAccess,
  recordBrainActionAuthority,
  withAssetRenameCompensation,
  withBrainActionScope,
  withSkillCopySync,
} from './brain-action-authority.ts';

const unscopedCompletions = {
  withAssetRenameCompensation,
  withSkillCopySync,
};

test.each(Object.entries(unscopedCompletions))(
  '%s cannot unscope sibling or subsequent request work',
  async (_name, unscoped) => {
    const access = { require: async () => ({ assertCurrent() {} }) };
    await withBrainActionScope(access, async () => {
      await unscoped(async () => {
        await Promise.resolve();
        expect(() => assertBrainMutationAuthority(undefined)).not.toThrow();
      });
      expect(() => assertBrainMutationAuthority(undefined)).toThrow('missing action authority');
    });
    expect(() => assertBrainMutationAuthority(undefined)).not.toThrow();
  },
);

test('a document-only request binds the persistence mutation guard', async () => {
  const authority = { documentId: 'file', assertCurrent() {} };
  const access = {
    assertRequestCurrent() {},
    requireDocument: async () => authority,
  } satisfies DocumentActionAccess;
  await withBrainActionScope(access, async () => {
    expect(() => assertBrainMutationAuthority(undefined)).toThrow('missing action authority');
    expect(() => assertBrainMutationAuthority(authority)).not.toThrow();
  });
});

test('a document-closing error raised outside the acquired authority is not its recorded refusal', () => {
  let refusing = false;
  const own = new DocumentClosingError('notes/plan');
  const recorded = recordBrainActionAuthority({
    assertCurrent() {
      if (refusing) throw own;
    },
  });
  const fromPersistence = new DocumentClosingError('notes/plan');
  expect(recorded.isRefusal(fromPersistence)).toBe(false);
  refusing = true;
  expect(() => recorded.authority?.assertCurrent()).toThrow(own);
  expect(recorded.isRefusal(own)).toBe(true);
  expect(recorded.isRefusal(fromPersistence)).toBe(false);
});

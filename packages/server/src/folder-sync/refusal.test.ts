import {
  type FolderSyncAdmissionRefusal,
  folderSyncWireName,
  OperationRefusalSchema,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { folderSyncRefusalError, folderSyncRefusalProblem } from './refusal.ts';

const UPGRADE_REFUSALS = [
  'protocol-missing',
  'protocol-unsupported',
  'binding-missing',
  'binding-malformed',
  'evidence-missing',
] as const satisfies readonly FolderSyncAdmissionRefusal[];

test.each(UPGRADE_REFUSALS)(
  'an UPGRADE_REQUIRED answer for %s still parses as the refusal released folder sync clients read',
  async (refusal) => {
    const error = folderSyncRefusalError(refusal);
    expect(error.code).toBe('UPGRADE_REQUIRED');
    const answered = OperationRefusalSchema.safeParse(error.data);
    expect(answered.success && answered.data).toMatchObject({
      reason: 'upgrade_required',
      folderSyncRefusal: folderSyncWireName(refusal),
    });
    const problem = OperationRefusalSchema.safeParse(
      await folderSyncRefusalProblem(refusal).json(),
    );
    expect(problem.success && problem.data).toMatchObject({
      reason: 'upgrade_required',
      folderSyncRefusal: folderSyncWireName(refusal),
    });
  },
);

test.each(['binding-not-found', 'operation-required'] as const)(
  'a %s answer carries no reason, as clients that read cause codes expect',
  async (refusal) => {
    expect(folderSyncRefusalError(refusal).data).not.toHaveProperty('reason');
    expect(await folderSyncRefusalProblem(refusal).json()).not.toHaveProperty('reason');
  },
);

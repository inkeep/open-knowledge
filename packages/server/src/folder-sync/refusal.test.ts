import {
  type FolderSyncAdmissionRefusal,
  folderSyncWireName,
  OperationRefusalSchema,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { folderSyncRefusalError } from './refusal.ts';

const UPGRADE_REFUSALS = [
  'protocol-missing',
  'protocol-unsupported',
  'binding-missing',
  'binding-malformed',
  'evidence-missing',
] as const satisfies readonly FolderSyncAdmissionRefusal[];

test.each(UPGRADE_REFUSALS)(
  'an UPGRADE_REQUIRED answer for %s still parses as the refusal released folder sync clients read',
  (refusal) => {
    const error = folderSyncRefusalError(refusal);
    expect(error.code).toBe('UPGRADE_REQUIRED');
    const answered = OperationRefusalSchema.safeParse(error.data);
    expect(answered.success && answered.data).toMatchObject({
      reason: 'upgrade_required',
      folderSyncRefusal: folderSyncWireName(refusal),
    });
  },
);

test.each(['binding-not-found', 'operation-required'] as const)(
  'a %s answer carries no reason, as clients that read cause codes expect',
  (refusal) => {
    expect(folderSyncRefusalError(refusal).data).not.toHaveProperty('reason');
  },
);

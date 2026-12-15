import type { AgentWriteSettle } from './agent-write-disk.ts';

declare function answer(settle: AgentWriteSettle): void;

answer({ saved: false, reason: 'conflict', intakeRefusal: 'invalid-utf8' });
answer({ saved: false, reason: 'conflict' });
// @ts-expect-error -- A document whose identity changed at the save answers by the conflicts it still holds, so a settle carries no identity refusal.
answer({ saved: false, reason: 'conflict', intakeRefusal: 'document-identity-changed' });
answer({
  saved: false,
  reason: 'write-error',
  heldPath: 'doc.md',
  heldKind: 'folder',
  cause: 'OpenKnowledge could not update the folder doc on disk',
});
answer({
  saved: false,
  reason: 'write-error',
  heldPath: 'doc.md',
  // @ts-expect-error -- A failed write is to one file or one folder, never a set of folders.
  heldKind: 'folders',
  cause: 'OpenKnowledge could not update the folders on disk',
});

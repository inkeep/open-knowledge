import type { Document } from '@hocuspocus/server';
import { applyAgentMarkdownWrite, type StagedAgentWriteContext } from './agent-sessions.ts';
import type { DocExtensions } from './doc-extensions.ts';

declare const docExtensions: DocExtensions;
declare const document: Document;
declare const completeStage: StagedAgentWriteContext;
declare const missingLiveDocument: Omit<StagedAgentWriteContext, 'liveDocument'>;
declare const missingCommitRegistration: Omit<StagedAgentWriteContext, 'onCommitted'>;

applyAgentMarkdownWrite(
  docExtensions,
  document,
  'direct',
  'replace',
  undefined,
  undefined,
  undefined,
  undefined,
);
applyAgentMarkdownWrite(
  docExtensions,
  completeStage,
  'staged',
  'replace',
  undefined,
  undefined,
  undefined,
  undefined,
);
applyAgentMarkdownWrite(
  docExtensions,
  // @ts-expect-error -- A staged write must consult the resident live document.
  missingLiveDocument,
  'staged',
  'replace',
  undefined,
  undefined,
  undefined,
  undefined,
);
applyAgentMarkdownWrite(
  docExtensions,
  // @ts-expect-error -- A staged write must register its recency update for the durable commit.
  missingCommitRegistration,
  'staged',
  'replace',
  undefined,
  undefined,
  undefined,
  undefined,
);

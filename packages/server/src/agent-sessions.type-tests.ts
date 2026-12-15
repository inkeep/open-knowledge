import type { Document } from '@hocuspocus/server';
import { applyAgentMarkdownWrite, type StagedAgentWriteContext } from './agent-sessions.ts';

declare const document: Document;
declare const completeStage: StagedAgentWriteContext;
declare const missingLiveDocument: Omit<StagedAgentWriteContext, 'liveDocument'>;
declare const missingCommitRegistration: Omit<StagedAgentWriteContext, 'onCommitted'>;

applyAgentMarkdownWrite(document, 'direct', 'replace', undefined, undefined, undefined, undefined);
applyAgentMarkdownWrite(
  completeStage,
  'staged',
  'replace',
  undefined,
  undefined,
  undefined,
  undefined,
);
applyAgentMarkdownWrite(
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
  // @ts-expect-error -- A staged write must register its recency update for the durable commit.
  missingCommitRegistration,
  'staged',
  'replace',
  undefined,
  undefined,
  undefined,
  undefined,
);

import { isBrainStorageFullError } from './brain-capacity.ts';
import { AgentWriteRefusedError } from './providers.ts';

const refusal: unknown = new AgentWriteRefusedError('project-storage-full', 'full');
if (isBrainStorageFullError(refusal)) {
  const reason: 'project-storage-full' = refusal.reason;
  void reason;
  // @ts-expect-error reason-based recognition does not establish capacity metadata
  void refusal.snapshot;
}

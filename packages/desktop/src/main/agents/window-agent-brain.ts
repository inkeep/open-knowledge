import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { SignedInAccount } from '../endpoint-client/account-read.ts';
import type { AgentWindowBrain } from './agent-brain.ts';
import { homeAgentWindowBrain } from './home-agent-brain.ts';

export interface ShownBrain {
  readonly brain: BrainIdentity;
  readonly workspaceId: string | null;
  readonly name: string | null;
  readonly folder: string | null;
}

export function cloudAgentWindowBrain(shown: ShownBrain): AgentWindowBrain | null {
  if (shown.brain.host !== 'cloud' || shown.workspaceId === null) return null;
  return {
    identity: { kind: 'cloud', workspaceId: shown.workspaceId, projectId: shown.brain.brainId },
    name: shown.name ?? '',
    folder: shown.folder,
    cloudOrigin: shown.brain.server,
  };
}

export function terminalAgentWindowBrain(
  shown: ShownBrain | null,
  view: WindowView | undefined,
  account: SignedInAccount,
): AgentWindowBrain | null {
  return shown === null ? homeAgentWindowBrain(view, account) : cloudAgentWindowBrain(shown);
}

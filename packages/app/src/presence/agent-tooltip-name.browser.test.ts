import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { describe, expect, test } from 'vitest';
import { messageText } from '@/lib/named-message';
import { agentPresenceLabel } from './agent-tooltip-name';

type Shown = Pick<AgentPresenceEntry, 'displayName'>;

const codex: Shown = { displayName: 'Codex' };
const unnamed: Shown = { displayName: '' };

describe('agentPresenceLabel', () => {
  test.for<{ case: string; presence: Shown; owner: string | undefined; label: string }>([
    { case: 'owner and named agent', presence: codex, owner: 'Omar', label: "Omar's Codex" },
    {
      case: 'owner and an agent with no name',
      presence: unnamed,
      owner: 'Omar',
      label: "Omar's agent",
    },
    { case: 'no known owner', presence: codex, owner: undefined, label: 'Codex' },
    { case: 'no owner and no name', presence: unnamed, owner: undefined, label: 'Agent' },
  ])('$case', ({ presence, owner, label }) => {
    expect(messageText(agentPresenceLabel(presence, owner))).toBe(label);
  });
});

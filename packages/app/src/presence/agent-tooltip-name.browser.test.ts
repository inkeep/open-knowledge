import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { describe, expect, test } from 'vitest';
import { messageText } from '@/lib/named-message';
import { agentPresenceLabel } from './agent-tooltip-name';

type Shown = Pick<AgentPresenceEntry, 'displayName' | 'icon'>;

const codex: Shown = { displayName: 'Codex', icon: 'openai' };
const unnamedClaude: Shown = { displayName: '', icon: 'claude' };
const unnamedUnknown: Shown = { displayName: '', icon: 'bot-unknown' };

describe('agentPresenceLabel', () => {
  test.for<{ case: string; presence: Shown; owner: string | undefined; label: string }>([
    { case: 'owner and named agent', presence: codex, owner: 'Omar', label: 'Omar via Codex' },
    {
      case: 'owner and an agent named by its icon',
      presence: unnamedClaude,
      owner: 'Omar',
      label: 'Omar via Claude',
    },
    {
      case: 'owner and an agent with no known name',
      presence: unnamedUnknown,
      owner: 'Omar',
      label: "Omar's agent",
    },
    { case: 'no known owner', presence: codex, owner: undefined, label: 'Codex' },
    { case: 'no owner and no name', presence: unnamedUnknown, owner: undefined, label: 'Agent' },
  ])('$case', ({ presence, owner, label }) => {
    expect(messageText(agentPresenceLabel(presence, owner))).toBe(label);
  });
});

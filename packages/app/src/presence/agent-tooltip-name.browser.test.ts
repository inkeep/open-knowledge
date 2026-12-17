import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { render } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { messageContent, messageText } from '@/lib/named-message';
import { agentPresenceLabel } from './agent-tooltip-name';

type Shown = Pick<AgentPresenceEntry, 'displayName'>;

const codex: Shown = { displayName: 'Codex' };
const unnamed: Shown = { displayName: '' };
const generic: Shown = { displayName: 'Agent' };

describe('agentPresenceLabel on a Cloud brain', () => {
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
    {
      case: 'no known owner and the generic name',
      presence: generic,
      owner: undefined,
      label: 'Agent',
    },
  ])('$case', ({ presence, owner, label }) => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());
    expect(messageText(agentPresenceLabel(presence, owner))).toBe(label);
  });
});

describe('agentPresenceLabel in a local brain', () => {
  test.for<{ case: string; presence: Shown; label: string }>([
    { case: 'a named agent reads its name alone', presence: codex, label: 'Codex' },
    { case: 'an agent with no name reads Agent', presence: unnamed, label: 'Agent' },
    { case: 'the generic name stays Agent', presence: generic, label: 'Agent' },
  ])('$case', ({ presence, label }) => {
    expect(messageText(agentPresenceLabel(presence, 'Local User'))).toBe(label);
  });

  test('a named agent keeps its name out of page translation, as comments do', () => {
    const { container } = render(messageContent(agentPresenceLabel(codex, 'Local User')));
    expect(container.querySelector('[translate="no"]')?.textContent).toBe('Codex');
  });
});

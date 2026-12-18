import { describe, expect, it } from 'vitest';
import { agentCapabilities, largestContextWindow } from './index.ts';

describe('agent capabilities', () => {
  it('gives an agent with no entry no extra capabilities', () => {
    expect(agentCapabilities('claude-acp')).toEqual({});
    expect(agentCapabilities('gemini')).toEqual({});
  });

  it('gives Codex a model catalog and a context window launch override', () => {
    const codex = agentCapabilities('codex-acp');
    expect(codex.modelCatalog).toBeTypeOf('function');
    expect(codex.contextWindowLaunchEnv?.({}, 872_000)).toEqual({
      CODEX_CONFIG: JSON.stringify({ model_context_window: 872_000 }),
    });
  });

  it('lets a steer reach Antigravity as a second prompt in the running turn', () => {
    expect(agentCapabilities('antigravity-acp')).toEqual({ steering: 'concurrent-prompt' });
    expect(agentCapabilities('codex-acp').steering).toBeUndefined();
  });

  it('picks the largest window any model in the catalog allows', () => {
    expect(
      largestContextWindow({
        reason: null,
        candidates: [
          { contextChoices: [272_000] },
          { contextChoices: [272_000, 872_000] },
        ] as never,
      }),
    ).toBe(872_000);
    expect(largestContextWindow({ reason: 'unavailable' })).toBeNull();
    expect(largestContextWindow({ reason: null, candidates: [] })).toBeNull();
  });
});

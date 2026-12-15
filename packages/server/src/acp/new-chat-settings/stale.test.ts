import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, it } from 'vitest';
import { staleNewChatSettings } from './stale.ts';

const info: Pick<ThreadInfo, 'modes' | 'configOptions'> = {
  modes: null,
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gpt-5.6-sol',
      options: [
        { value: 'gpt-5.6-sol', name: '5.6 Sol' },
        { value: 'gpt-5.5', name: '5.5' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'workspace-write',
      options: [{ value: 'workspace-write', name: 'Workspace write' }],
    },
    {
      id: 'fast',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      currentValue: true,
    },
  ],
};

describe('staleNewChatSettings', () => {
  it('reports nothing when every saved value took effect', () => {
    expect(
      staleNewChatSettings(
        { configOptions: { model: 'gpt-5.5', fast: true } },
        {
          ...info,
          configOptions: (info.configOptions ?? []).map((o) =>
            o.id === 'model' ? { ...o, currentValue: 'gpt-5.5' } : o,
          ) as typeof info.configOptions,
        },
        false,
      ),
    ).toEqual([]);
  });

  it('names the saved value, the option and what the chat uses instead', () => {
    expect(staleNewChatSettings({ configOptions: { model: 'gpt-5.4' } }, info, false)).toEqual([
      {
        kind: 'config-option',
        optionId: 'model',
        optionName: 'Model',
        saved: 'gpt-5.4',
        nowUsing: '5.6 Sol',
      },
    ]);
  });

  it('reports an option the agent no longer has at all', () => {
    expect(staleNewChatSettings({ configOptions: { effort: 'high' } }, info, false)).toEqual([
      { kind: 'config-option', optionId: 'effort', saved: 'high' },
    ]);
  });

  it('reports a saved mode the agent does not offer, from a mode config option', () => {
    expect(staleNewChatSettings({ configOptions: {}, mode: 'agent-full' }, info, false)).toEqual([
      { kind: 'mode', saved: 'agent-full', nowUsing: 'Workspace write' },
    ]);
  });

  it('reports a saved mode the agent does not offer, from session modes', () => {
    const modes = {
      currentModeId: 'default',
      availableModes: [{ id: 'default', name: 'Default' }],
    };
    expect(
      staleNewChatSettings(
        { configOptions: {}, mode: 'autoEdit' },
        { modes, configOptions: [] },
        false,
      ),
    ).toEqual([{ kind: 'mode', saved: 'autoEdit', nowUsing: 'Default' }]);
  });

  it('reports a larger window that could not be applied, and not one that was', () => {
    const saved = { configOptions: {}, contextWindow: 'largest' as const };
    expect(staleNewChatSettings(saved, info, false)).toEqual([{ kind: 'context-window' }]);
    expect(staleNewChatSettings(saved, info, true)).toEqual([]);
  });
});

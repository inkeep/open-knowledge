import { describe, expect, it } from 'vitest';
import { isEmptyNewChatSettings, resolveNewChatSettings } from './resolve.ts';

describe('resolveNewChatSettings', () => {
  it('starts on the agent defaults when nothing is saved', () => {
    const resolved = resolveNewChatSettings([{}], 'claude-acp');
    expect(resolved).toEqual({ configOptions: {} });
    expect(isEmptyNewChatSettings(resolved)).toBe(true);
  });

  it('returns only the asked agent', () => {
    const global = {
      'claude-acp': { configOptions: { model: 'opus' } },
      'codex-acp': { configOptions: { model: 'gpt-5.5' }, contextWindow: 'largest' as const },
    };
    expect(resolveNewChatSettings([global], 'claude-acp')).toEqual({
      configOptions: { model: 'opus' },
    });
  });

  it('lets a narrower level win key by key and keeps the rest of the broader one', () => {
    const global = { gemini: { configOptions: { model: 'pro', effort: 'high' }, mode: 'plan' } };
    const brain = { gemini: { configOptions: { model: 'flash' } } };
    expect(resolveNewChatSettings([global, brain], 'gemini')).toEqual({
      configOptions: { model: 'flash', effort: 'high' },
      mode: 'plan',
    });
  });

  it('treats null on a narrower level as the agent default for that key', () => {
    const global = {
      'codex-acp': {
        configOptions: { model: 'gpt-5.5', reasoning_effort: 'high' },
        mode: 'read-only',
        contextWindow: 'largest' as const,
      },
    };
    const brain = {
      'codex-acp': { configOptions: { reasoning_effort: null }, mode: null, contextWindow: null },
    };
    expect(resolveNewChatSettings([global, brain], 'codex-acp')).toEqual({
      configOptions: { model: 'gpt-5.5' },
    });
  });

  it('keeps switch options that are off', () => {
    const global = { 'claude-acp': { configOptions: { fast: false } } };
    const resolved = resolveNewChatSettings([global], 'claude-acp');
    expect(resolved).toEqual({ configOptions: { fast: false } });
    expect(isEmptyNewChatSettings(resolved)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  forgetAgent,
  forgetConfigOption,
  forgetMode,
  rememberConfigOption,
  rememberLargestContextWindow,
  rememberMode,
  rememberModel,
} from './edit.ts';
import { resolveNewChatSettings } from './resolve.ts';

describe('remembering what new chats start with', () => {
  it('clears one saved option or the saved mode and keeps the rest', () => {
    const before = {
      'claude-acp': { configOptions: { model: 'opus', fast: true }, mode: 'plan' },
    };
    const withoutFast = forgetConfigOption(before, 'claude-acp', 'fast');
    expect(resolveNewChatSettings([withoutFast], 'claude-acp')).toMatchObject({
      configOptions: { model: 'opus' },
      mode: 'plan',
    });
    const withoutMode = forgetMode(withoutFast, 'claude-acp');
    expect(resolveNewChatSettings([withoutMode], 'claude-acp').mode).toBeUndefined();
    expect(resolveNewChatSettings([withoutMode], 'claude-acp').configOptions).toEqual({
      model: 'opus',
    });
  });

  it('saves a pick for one agent without touching another', () => {
    const before = { 'codex-acp': { configOptions: { model: 'gpt-5.5' } } };
    const after = rememberConfigOption(before, 'claude-acp', 'model', 'opus');
    expect(resolveNewChatSettings([after], 'claude-acp').configOptions).toEqual({ model: 'opus' });
    expect(resolveNewChatSettings([after], 'codex-acp').configOptions).toEqual({
      model: 'gpt-5.5',
    });
  });

  it('replaces an earlier pick of the same option', () => {
    const first = rememberConfigOption({}, 'claude-acp', 'model', 'opus');
    const second = rememberConfigOption(first, 'claude-acp', 'model', 'sonnet');
    expect(resolveNewChatSettings([second], 'claude-acp').configOptions).toEqual({
      model: 'sonnet',
    });
  });

  it('saves a session mode for agents that use session modes', () => {
    const after = rememberMode({}, 'gemini', 'autoEdit');
    expect(resolveNewChatSettings([after], 'gemini')).toEqual({
      configOptions: {},
      mode: 'autoEdit',
    });
  });

  it('turns the larger context window on and off', () => {
    const on = rememberLargestContextWindow({}, 'codex-acp', true);
    expect(resolveNewChatSettings([on], 'codex-acp').contextWindow).toBe('largest');
    const off = rememberLargestContextWindow(on, 'codex-acp', false);
    expect(resolveNewChatSettings([off], 'codex-acp').contextWindow).toBeUndefined();
  });

  it('a model change keeps the larger context window only for a model that has one, and clearing the model turns it off', () => {
    const on = rememberLargestContextWindow(
      rememberConfigOption({}, 'codex-acp', 'model', 'gpt-5.6-sol'),
      'codex-acp',
      true,
    );
    const kept = rememberModel(on, 'codex-acp', 'model', {
      id: 'gpt-5.6-sol-max',
      hasLargerWindow: true,
    });
    expect(resolveNewChatSettings([kept], 'codex-acp')).toEqual({
      configOptions: { model: 'gpt-5.6-sol-max' },
      contextWindow: 'largest',
    });
    const switched = rememberModel(on, 'codex-acp', 'model', {
      id: 'gpt-5.5',
      hasLargerWindow: false,
    });
    expect(resolveNewChatSettings([switched], 'codex-acp')).toEqual({
      configOptions: { model: 'gpt-5.5' },
    });
    const cleared = rememberModel(on, 'codex-acp', 'model', null);
    expect(resolveNewChatSettings([cleared], 'codex-acp')).toEqual({ configOptions: {} });
  });

  it('forgets everything saved for one agent', () => {
    const saved = rememberMode(
      rememberConfigOption({}, 'claude-acp', 'model', 'opus'),
      'gemini',
      'plan',
    );
    const after = forgetAgent(saved, 'claude-acp');
    expect(resolveNewChatSettings([after], 'claude-acp')).toEqual({ configOptions: {} });
    expect(resolveNewChatSettings([after], 'gemini').mode).toBe('plan');
  });
});

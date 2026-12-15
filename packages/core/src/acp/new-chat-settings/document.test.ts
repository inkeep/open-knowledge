import { describe, expect, it } from 'vitest';
import { newChatSettingsDocumentSchema, resolvedNewChatSettingsSchema } from './document.ts';

describe('the stored document', () => {
  it('accepts config options, a session mode and the larger window for several agents', () => {
    const doc = {
      'claude-acp': { configOptions: { model: 'opus', fast: true, effort: null } },
      'codex-acp': { configOptions: { model: 'gpt-5.5' }, contextWindow: 'largest' },
      gemini: { mode: 'autoEdit' },
    };
    expect(newChatSettingsDocumentSchema.parse(doc)).toEqual(doc);
  });

  it('refuses a token count where only the largest window can be saved', () => {
    expect(
      newChatSettingsDocumentSchema.safeParse({ 'codex-acp': { contextWindow: 872000 } }).success,
    ).toBe(false);
  });

  it('refuses a config value that is neither text, a switch nor null', () => {
    expect(
      newChatSettingsDocumentSchema.safeParse({ 'claude-acp': { configOptions: { model: 3 } } })
        .success,
    ).toBe(false);
  });

  it('refuses resolved settings with an empty mode', () => {
    expect(resolvedNewChatSettingsSchema.safeParse({ configOptions: {}, mode: '' }).success).toBe(
      false,
    );
  });
});

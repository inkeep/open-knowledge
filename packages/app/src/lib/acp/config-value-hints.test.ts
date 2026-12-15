import { describe, expect, test } from 'vitest';
import { configValueHint, resolveDefaultOptionLabel } from './config-value-hints';

describe('configValueHint', () => {
  test('resolves the known bare defaults', () => {
    expect(configValueHint('claude-acp', 'effort', 'default')).toBe("Model's default effort");
    expect(configValueHint('codex-acp', 'collaboration_mode', 'default')).toBe(
      'Work directly, no plan step',
    );
  });

  test('returns null outside the table', () => {
    expect(configValueHint('claude-acp', 'effort', 'high')).toBeNull();
    expect(configValueHint('claude-acp', 'model', 'default')).toBeNull();
    expect(configValueHint('cursor', 'mode', 'default')).toBeNull();
  });
});

describe('resolveDefaultOptionLabel', () => {
  type SelectOption = Parameters<typeof resolveDefaultOptionLabel>[1];
  const DESCRIPTION = 'Opus 5 with 1M context · Best for everyday, complex tasks';

  const modelOption = (
    defaultEntry: { value: string; name: string; description?: string },
    currentValue = 'default',
  ): SelectOption =>
    ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue,
      options: [
        defaultEntry,
        { value: 'opus[1m]', name: 'Opus (1M context)', description: DESCRIPTION },
        { value: 'sonnet', name: 'Sonnet', description: 'Sonnet 5 · Efficient' },
      ],
    }) as SelectOption;

  const DEFAULT_ENTRY = {
    value: 'default',
    name: 'Default (recommended)',
    description: DESCRIPTION,
  };

  test("resolves a default sharing a sibling's exact description", () => {
    expect(resolveDefaultOptionLabel('claude-acp', modelOption(DEFAULT_ENTRY))).toBe(
      'Opus (1M context) · default',
    );
  });

  test("names the model in the adapter's description of its default row", () => {
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'Opus (1M context)',
        }),
      ),
    ).toBe('Opus (1M context) · default');
  });

  test('names the model in the SDK description the adapter passes through', () => {
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'Use the default model (currently Opus 4.8 (1M context))',
        }),
      ),
    ).toBe('Opus 4.8 (1M context) · default');
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'Use the default model (currently Sonnet 5) · $3/$15 per Mtok',
        }),
      ),
    ).toBe('Sonnet 5 · default');
  });

  test('returns null when the default description is a tagline rather than a model', () => {
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'Opus 5 with 2M context · Best for long sessions',
        }),
      ),
    ).toBeNull();
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'Opus 4.1 for up to 50% of usage limits, then use Sonnet 4',
        }),
      ),
    ).toBeNull();
  });

  test('names a listed model family under the version-less name the adapter describes it by', () => {
    const option = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Opus (1M context)' },
        { value: 'opus[1m]', name: 'Opus 5', description: DESCRIPTION },
      ],
    } as SelectOption;
    expect(resolveDefaultOptionLabel('claude-acp', option)).toBe('Opus (1M context) · default');
  });

  test('returns null when the default description names no listed model', () => {
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'Use the default model',
        }),
      ),
    ).toBeNull();
  });

  test("leaves another agent's described default model to the row's own name", () => {
    expect(
      resolveDefaultOptionLabel(
        'gemini',
        modelOption({ value: 'default', name: 'Auto', description: 'Gemini 3 Pro' }),
      ),
    ).toBeNull();
  });

  test('names the resolved model id when the adapter lists no row for it', () => {
    expect(
      resolveDefaultOptionLabel(
        'claude-acp',
        modelOption({
          value: 'default',
          name: 'Default (recommended)',
          description: 'claude-opus-5[1m]',
        }),
      ),
    ).toBe('claude-opus-5[1m] · default');
  });

  test("leaves a described default of a non-model option to the option's own name", () => {
    const mode = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
        { value: 'plan', name: 'Plan', description: 'Create a plan before making changes' },
      ],
    } as SelectOption;
    expect(resolveDefaultOptionLabel('claude-acp', mode)).toBeNull();
  });

  test('returns null when the default entry has no description', () => {
    expect(
      resolveDefaultOptionLabel('claude-acp', modelOption({ value: 'default', name: 'Default' })),
    ).toBeNull();
  });

  test('returns null when the current value is not the default entry', () => {
    expect(
      resolveDefaultOptionLabel('claude-acp', modelOption(DEFAULT_ENTRY, 'sonnet')),
    ).toBeNull();
  });

  test('resolves across grouped options', () => {
    const grouped = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default', description: DESCRIPTION },
        {
          group: 'models',
          name: 'Models',
          options: [{ value: 'opus[1m]', name: 'Opus (1M context)', description: DESCRIPTION }],
        },
      ],
    } as SelectOption;
    expect(resolveDefaultOptionLabel('claude-acp', grouped)).toBe('Opus (1M context) · default');
  });
});

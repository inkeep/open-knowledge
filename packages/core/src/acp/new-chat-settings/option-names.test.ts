import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { configValueName, sessionModeName } from './option-names.ts';

const model: SessionConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'gpt-5.6-sol',
  options: [
    { group: 'current', name: 'Current', options: [{ value: 'gpt-5.6-sol', name: '5.6 Sol' }] },
  ],
};

describe('option names', () => {
  it('finds a value name inside grouped options', () => {
    expect(configValueName(model, 'gpt-5.6-sol')).toBe('5.6 Sol');
    expect(configValueName(model, 'gpt-5.4')).toBeUndefined();
  });

  it('names a mode from session modes or from a mode config option', () => {
    const modes = {
      currentModeId: 'default',
      availableModes: [{ id: 'autoEdit', name: 'Auto edit' }],
    };
    expect(sessionModeName(modes, null, 'autoEdit')).toBe('Auto edit');
    const modeOption: SessionConfigOption = {
      ...model,
      id: 'mode',
      category: 'mode',
      options: [{ value: 'plan', name: 'Plan' }],
    };
    expect(sessionModeName(null, [modeOption], 'plan')).toBe('Plan');
  });
});

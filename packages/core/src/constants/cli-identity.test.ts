import { describe, expect, test } from 'vitest';
import { CLI_IDENTITIES } from './cli-identity.ts';

describe('CLI identity', () => {
  test('assigns distinct channel-derived commands and state directories', () => {
    expect(CLI_IDENTITIES).toEqual({
      stable: { commandName: 'openknowledge', stateDirectory: '.openknowledge' },
      beta: { commandName: 'openknowledge-beta', stateDirectory: '.openknowledge-beta' },
      cloud: { commandName: 'openknowledge-cloud', stateDirectory: '.openknowledge-cloud' },
    });
  });
});

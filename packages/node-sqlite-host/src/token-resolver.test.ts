import type { BrainRuntimeOptions } from '@inkeep/openknowledge-server/brain-runtime';
import { expect, test } from 'vitest';
import { localTokenResolver } from './token-resolver.ts';

test('HTTP and collaboration bind the same configured principal and refuse other credentials', async () => {
  const resolver = localTokenResolver('secret', 'alice');
  const cases: Parameters<BrainRuntimeOptions['principalResolver']['resolve']>[0][] = [
    { transport: 'http' as const, headers: { authorization: 'Bearer secret' } },
    { transport: 'ws' as const, headers: {}, tokenCredential: 'secret' },
  ];
  for (const evidence of cases) {
    expect(await resolver.resolve(evidence)).toMatchObject({
      outcome: 'resolved',
      principal: { id: 'alice', source: 'credential-directory' },
    });
  }
  expect(await resolver.resolve({ transport: 'http', headers: {} })).toMatchObject({
    outcome: 'anonymous',
    reason: 'channel-not-handled',
  });
  expect(
    await resolver.resolve({ transport: 'ws', headers: {}, tokenCredential: 'other' }),
  ).toMatchObject({ outcome: 'refused' });
  expect(
    await resolver.resolve({ transport: 'ws', headers: {}, tokenCredential: '' }),
  ).toMatchObject({ outcome: 'refused', reason: 'malformed-credential' });
  expect(() => localTokenResolver('', 'alice')).toThrow();
  expect(() => localTokenResolver('secret', '')).toThrow();
});

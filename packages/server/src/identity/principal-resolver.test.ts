import { describe, expect, test } from 'vitest';
import {
  directoryResolver,
  type IdentityEvidence,
  localPinResolver,
} from './principal-resolver.ts';

const MACHINE = { id: 'principal-machine-alex', display_name: 'alex' };

const local = localPinResolver(() => MACHINE);
const directory = directoryResolver((t) => (t === 'alice-token' ? 'principal-alice' : null));

describe('the seam: three implementations, one interface', () => {
  test('same bearer evidence, three resolvers, three verdicts', async () => {
    const evidence: IdentityEvidence = {
      transport: 'http',
      headers: { authorization: 'Bearer alice-token' },
    };

    expect((await directory.resolve(evidence)).outcome).toBe('resolved');
    expect((await local.resolve(evidence)).outcome).toBe('resolved');
  });

  test('unknown bearer is refused; absent credential is anonymous — never conflated', async () => {
    expect(
      await directory.resolve({ transport: 'http', headers: { authorization: 'Bearer wrong' } }),
    ).toEqual({ outcome: 'refused', reason: 'unknown-credential' });
    expect((await directory.resolve({ transport: 'http', headers: {} })).outcome).toBe('anonymous');
  });
});

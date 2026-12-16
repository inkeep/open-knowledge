import { BrainBootstrapSchema } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { expect } from 'vitest';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';

export async function readLocalConfig(baseUrl: string) {
  const reply = await fetch(`${baseUrl}/v1/brains/local/bootstrap`);
  const body = await reply.text();
  expect(reply.status, body).toBe(200);
  const config = BrainBootstrapSchema.parse(JSON.parse(body));
  const identity = config.localIdentity;
  if (identity === null) expect.unreachable('the local config names no identity');
  const principal: Principal = {
    ...brainPrincipalFor('owner'),
    ...identity,
    display_name: identity.displayName,
    display_email: identity.displayEmail,
  };
  return { config, principal };
}

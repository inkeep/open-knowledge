import {
  createRemoteAccountAuth,
  type NativeRevocationOutcome,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudSignOutOutcome } from '@inkeep/openknowledge-core/desktop-bridge';
import { ControlError } from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import { createCloudRuntime } from './index.ts';

const ORIGIN = 'https://cloud.example';

describe('account sign-out through the broker', () => {
  test.each<{
    broker: string;
    reply: NativeRevocationOutcome | ControlError;
    outcome: CloudSignOutOutcome;
  }>([
    { broker: 'revoked', reply: 'revoked', outcome: 'complete' },
    { broker: 'pending', reply: 'pending', outcome: 'server-unconfirmed' },
    { broker: 'terminal', reply: 'terminal', outcome: 'server-unconfirmed' },
    {
      broker: 'unreachable',
      reply: new ControlError('unreachable', 'The broker is unreachable.'),
      outcome: 'kept-on-device',
    },
  ])('$broker answers $outcome', async (row) => {
    const requests: { method: string; origin: unknown }[] = [];
    const runtime = createCloudRuntime({
      logger: { warn: () => {} },
      signOutAccount: createRemoteAccountAuth(async (method, origin) => {
        requests.push({ method, origin });
        if (row.reply instanceof ControlError) throw row.reply;
        return row.reply;
      }).signOut,
    });

    await expect(runtime.signOutOrigin(ORIGIN)).resolves.toBe(row.outcome);
    expect(requests).toEqual([{ method: 'signOut', origin: ORIGIN }]);
  });
});

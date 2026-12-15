import { expect, test } from 'vitest';
import { buildAuthToken, serializeAuthToken } from './auth-token';

test.each(['page', 'live-embed'] as const)(
  '%s diagnostics survive identity and lineage token renewal',
  (role) => {
    const identity = { principalId: crypto.randomUUID(), tabSessionId: crypto.randomUUID() };
    for (const epoch of ['old-epoch', 'new-epoch'])
      expect(
        JSON.parse(
          buildAuthToken(role, identity, 'server', {
            expectedDocLineageEpoch: epoch,
          }),
        ),
      ).toMatchObject({
        ...identity,
        expectedDocLineageEpoch: epoch,
        collaborationRoleHint: role,
        understandsPageOpenLimit: true,
      });
    expect(JSON.parse(serializeAuthToken(role))).toEqual({ collaborationRoleHint: role });
  },
);

test('server-derived roles add no client hint', () => {
  expect(JSON.parse(buildAuthToken(null, null, 'server'))).not.toHaveProperty(
    'collaborationRoleHint',
  );
});

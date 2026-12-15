import { createORPCClient } from '@orpc/client';
import { describe, expect, it } from 'vitest';
import { publicApiContract } from '../public-api/contract.ts';
import { LOCAL_API_PATH_PREFIX } from '../public-api/define.ts';
import { isLocalContractPermission } from '../public-api/permission.ts';
import { listPublicApiProcedures } from '../public-api/procedures.ts';
import { localApiContract, localEndpointContract, localServerContract } from './contract.ts';

const procedures = listPublicApiProcedures(localApiContract);
const publicProcedures = listPublicApiProcedures(publicApiContract);

describe('local API contract', () => {
  it('serves every procedure under the local prefix with the permission of the host that serves it', () => {
    const hostKinds = [
      ...listPublicApiProcedures(localServerContract).map(() => 'local-server'),
      ...listPublicApiProcedures(localEndpointContract).map(() => 'local-endpoint'),
    ];
    expect(procedures.map((entry) => entry.meta.permission.requires?.kind)).toEqual(hostKinds);
    expect(hostKinds).toEqual(expect.arrayContaining(['local-server', 'local-endpoint']));
    for (const entry of procedures) {
      expect(entry.route.path.startsWith(LOCAL_API_PATH_PREFIX), entry.route.operationId).toBe(
        true,
      );
      expect(entry.meta.description.length, entry.route.operationId).toBeGreaterThan(0);
    }
  });

  it('keeps local procedures out of the public contract', () => {
    for (const entry of publicProcedures) {
      expect(entry.route.path.startsWith(LOCAL_API_PATH_PREFIX), entry.route.operationId).toBe(
        false,
      );
      expect(isLocalContractPermission(entry.meta.permission), entry.route.operationId).toBe(false);
    }
  });

  it('keeps operation ids unique across both contracts', () => {
    const ids = [...procedures, ...publicProcedures].map((entry) => entry.route.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const routes = procedures.map((entry) => `${entry.route.method} ${entry.route.path}`);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('reaches every procedure at its own path through the oRPC client', async () => {
    const reached: string[] = [];
    const client: unknown = createORPCClient({
      call: async (path: readonly string[]) => {
        reached.push(path.join('.'));
      },
    });
    for (const entry of [...procedures, ...publicProcedures]) {
      const name = entry.path.join('.');
      const node = entry.path.reduce<unknown>(
        (parent, key) => (parent as Record<string, unknown>)[key],
        client,
      );
      reached.length = 0;
      await Promise.resolve()
        .then(() => (node as (input: unknown) => Promise<unknown>)(undefined))
        .catch(() => undefined);
      expect(reached, name).toEqual([name]);
    }
  });

  it('serves reads on GET and runs actions with POST', () => {
    for (const entry of procedures) {
      expect(entry.route.method === 'GET', entry.route.operationId).toBe(
        entry.meta.effect === 'read',
      );
      if (entry.meta.effect === 'action' || entry.meta.effect === 'create')
        expect(entry.route.method, entry.route.operationId).toBe('POST');
      if (entry.meta.effect === 'read')
        expect(entry.meta.idempotent, entry.route.operationId).toBeUndefined();
    }
  });
});

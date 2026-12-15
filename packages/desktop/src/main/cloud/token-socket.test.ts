import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountAuthOptions, AccountToken } from '@inkeep/openknowledge-core/cloud-auth';
import { cloudTokenAnswer, cloudTokenReject } from '@inkeep/openknowledge-core/cloud-auth';
import {
  type FederatedMcpPointer,
  requestCloudToken,
  serveCloudTokens,
} from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, it } from 'vitest';

const ORIGIN = 'https://worker.example.com';
const ISSUER_ORIGIN = 'https://cp.example.com';
const BRAIN_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const POINTER: FederatedMcpPointer = {
  resource: `${ORIGIN}/v1/mcp`,
  issuer: `${ISSUER_ORIGIN}/auth`,
  keyringService: 'openknowledge-cloud-host',
};

function account(accessToken: string, expiresAt: number): AccountToken {
  return { accessToken, expiresAt, clientId: 'ok-desktop', issuer: `${ISSUER_ORIGIN}/auth` };
}

function fakeFrontDoor() {
  const calls: unknown[][] = [];
  return {
    calls,
    apiToken: async (origin: string, options: AccountAuthOptions) => {
      calls.push(['apiToken', origin, options]);
      return { kind: 'token' as const, token: account('api-token', 1_002) };
    },
  };
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(pointer: FederatedMcpPointer | undefined) {
  const home = await mkdtemp(join(tmpdir(), 'ok-dts-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const frontDoor = fakeFrontDoor();
  const server: Server = await serveCloudTokens(
    home,
    cloudTokenAnswer({ readPointer: () => pointer, frontDoor }),
  );
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { frontDoor, ask: (resource: string) => requestCloudToken(home, resource) };
}

describe('the Desktop cloud token socket', () => {
  it('still answers the account token for /mcp and the API token for the issuer /v1', async () => {
    const { frontDoor, ask } = await serving(POINTER);
    expect(await ask('https://worker.example.com/v1/mcp')).toEqual({
      token: 'api-token',
      expiresAt: 1_002,
    });
    expect(await ask('https://cp.example.com/v1')).toEqual({
      token: 'api-token',
      expiresAt: 1_002,
    });
    expect(frontDoor.calls).toEqual([
      ['apiToken', 'https://worker.example.com', { interactive: false }],
      ['apiToken', 'https://worker.example.com', { interactive: false }],
    ]);
  });

  it('refuses brain resources that are not exactly a canonical brain on the signed-in origin', async () => {
    const { frontDoor, ask } = await serving(POINTER);
    const refused = [
      `https://other.example.com/projects/${BRAIN_ID}`,
      `https://cp.example.com/projects/${BRAIN_ID}`,
      'https://worker.example.com/projects/not-a-uuid',
      `https://worker.example.com/projects/${BRAIN_ID.toUpperCase()}`,
      `https://worker.example.com/projects/${BRAIN_ID}/`,
      `https://worker.example.com/projects/${BRAIN_ID}/documents`,
      `https://worker.example.com/projects/${BRAIN_ID}?x=1`,
      'https://worker.example.com/projects/',
    ];
    for (const resource of refused) expect(await ask(resource)).toBeUndefined();
    expect(await ask(`https://worker.example.com/projects/${BRAIN_ID}`)).toBeUndefined();
    expect(frontDoor.calls).toEqual([]);
  });

  it('refuses every non-/mcp resource while no sign-in pointer exists', async () => {
    const { frontDoor, ask } = await serving(undefined);
    expect(await ask(`https://worker.example.com/projects/${BRAIN_ID}`)).toBeUndefined();
    expect(await ask('https://cp.example.com/v1')).toBeUndefined();
    expect(await ask('https://worker.example.com/v1/mcp')).toEqual({
      token: 'api-token',
      expiresAt: 1_002,
    });
    expect(frontDoor.calls.map((call) => call[0])).toEqual(['apiToken']);
  });
});

it('routes a rejected credential only within the configured account audiences', () => {
  const rejected: unknown[][] = [];
  const reject = cloudTokenReject({
    readPointer: () => POINTER,
    frontDoor: {
      rejectToken: (...args) => {
        rejected.push(args);
      },
    },
  });
  reject(`${ORIGIN}/v1/mcp`, 'account');
  reject(`${ISSUER_ORIGIN}/v1`, 'api');
  reject(`${ORIGIN}/projects/${BRAIN_ID}`, 'project');
  reject(`https://other.example.com/projects/${BRAIN_ID}`, 'other');
  expect(rejected).toEqual([
    [ORIGIN, 'account'],
    [ORIGIN, 'api'],
  ]);
});

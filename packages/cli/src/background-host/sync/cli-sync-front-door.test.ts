import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cliSyncFrontDoor } from './cli-sync-front-door.ts';

const ORIGIN = 'https://cloud.example';
const TOKEN = {
  kind: 'token' as const,
  token: {
    accessToken: 'cli-access',
    expiresAt: 1,
    clientId: 'cli',
    issuer: `${ORIGIN}/auth`,
  },
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-cli-sync-front-door-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test('folder sync uses the standalone CLI sign-in when the app is not signed in', async () => {
  const apiToken = vi.fn(async () => TOKEN);
  const frontDoor = cliSyncFrontDoor(home, async () => ({ apiToken }));
  expect(await frontDoor.apiToken(ORIGIN, { interactive: false })).toEqual(TOKEN);
  expect(apiToken).toHaveBeenCalledWith(ORIGIN);
});

test('with the app signed in on this computer, folder sync gets no CLI account', async () => {
  writeFederatedMcpPointer(home, {
    resource: `${ORIGIN}/v1/mcp`,
    issuer: `${ORIGIN}/auth`,
    keyringService: 'app',
  });
  const apiToken = vi.fn(async () => TOKEN);
  const frontDoor = cliSyncFrontDoor(home, async () => ({ apiToken }));
  expect(await frontDoor.apiToken(ORIGIN, { interactive: false })).toEqual({
    kind: 'signed-out',
  });
  expect(apiToken).not.toHaveBeenCalled();
});

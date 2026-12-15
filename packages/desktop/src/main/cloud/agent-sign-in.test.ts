import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  configuredCloudOrigin,
  createAgentSignIn,
  launcherAccountOrigin,
} from './agent-sign-in.ts';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function rig(options: { externalAgentConnected?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ok-agent-sign-in-'));
  homes.push(home);
  const ensure = vi.fn(async (_origin: string, _options: { interactive: boolean }) => true);
  const signIn = createAgentSignIn({
    frontDoor: { ensure, close: () => {} },
    home: () => home,
    externalAgentConnected: () => options.externalAgentConnected ?? false,
    configuredOrigin: 'https://cloud.example',
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  });
  return { home, ensure, signIn };
}

describe('configuredCloudOrigin', () => {
  test('reads OK_CLOUD_ORIGIN and normalizes it to an origin', () => {
    expect(configuredCloudOrigin({ OK_CLOUD_ORIGIN: ' https://cloud.example/some/path ' })).toBe(
      'https://cloud.example',
    );
    expect(configuredCloudOrigin({})).toBeUndefined();
  });

  test('trusts nothing instead of throwing when OK_CLOUD_ORIGIN cannot be parsed', () => {
    expect(configuredCloudOrigin({ OK_CLOUD_ORIGIN: 'app.openknowledge.com' })).toBeUndefined();
  });
});

describe('createAgentSignIn', () => {
  test('opening a brain signs in only when an external AI tool is connected', () => {
    const quiet = rig();
    quiet.signIn.brainOpened('https://cloud.example');
    expect(quiet.ensure).not.toHaveBeenCalled();

    const connected = rig({ externalAgentConnected: true });
    connected.signIn.brainOpened('https://cloud.example');
    expect(connected.ensure).toHaveBeenCalledWith('https://cloud.example', { interactive: true });
  });

  test('a thread in a remembered cloud brain signs in without an external tool', () => {
    const { ensure, signIn } = rig();
    signIn.threadStarted('cloud:wine');
    expect(ensure).not.toHaveBeenCalled();
    signIn.rememberAgentBrain('cloud:wine', 'https://cloud.example');
    signIn.threadStarted('cloud:wine');
    expect(ensure).toHaveBeenCalledWith('https://cloud.example', { interactive: true });
  });

  test('the sign-in link signs in to the configured address, never a saved one elsewhere', () => {
    const { home, ensure, signIn } = rig();
    writeFederatedMcpPointer(home, {
      resource: 'https://saved.example/mcp',
      issuer: 'https://saved.example/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    expect(signIn.signInFromLink()).toBe(true);
    expect(ensure.mock.calls.map(([origin]) => origin)).toEqual(['https://cloud.example']);
  });

  test('when the quiet refresh fails, an agent sign-in falls back to the browser', async () => {
    const { home, ensure, signIn } = rig();
    writeFederatedMcpPointer(home, {
      resource: 'https://cloud.example/mcp',
      issuer: 'https://cloud.example/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    ensure.mockImplementation(async (_origin, { interactive }) => interactive);
    signIn.signInFromLink();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(2));
    expect(ensure.mock.calls.map(([, o]) => o.interactive)).toEqual([false, true]);
  });

  test('opening a brain never falls back to the browser after a failed quiet refresh', async () => {
    const { home, ensure, signIn } = rig({ externalAgentConnected: true });
    writeFederatedMcpPointer(home, {
      resource: 'https://cloud.example/mcp',
      issuer: 'https://cloud.example/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    ensure.mockResolvedValue(false);
    signIn.brainOpened('https://cloud.example');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  test('an existing sign-in for the same address refreshes without a browser', () => {
    const { home, ensure, signIn } = rig();
    writeFederatedMcpPointer(home, {
      resource: 'https://cloud.example/mcp',
      issuer: 'https://cloud.example/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    signIn.signInFromLink();
    expect(ensure).toHaveBeenCalledWith('https://cloud.example', { interactive: false });
  });
});

describe('launcherAccountOrigin', () => {
  test('prefers the build origin, then a saved sign-in, then a known brain', () => {
    const brain = 'https://known.example/projects/11111111-1111-4111-8111-111111111111';
    expect(
      launcherAccountOrigin({
        configuredOrigin: 'https://build.example',
        savedResource: 'https://saved.example/mcp',
        knownProjectUrls: [brain],
      }),
    ).toBe('https://build.example');
    expect(
      launcherAccountOrigin({
        configuredOrigin: undefined,
        savedResource: 'https://saved.example/mcp',
        knownProjectUrls: [brain],
      }),
    ).toBe('https://saved.example');
    expect(
      launcherAccountOrigin({
        configuredOrigin: undefined,
        savedResource: undefined,
        knownProjectUrls: [brain],
      }),
    ).toBe('https://known.example');
    expect(
      launcherAccountOrigin({
        configuredOrigin: undefined,
        savedResource: undefined,
        knownProjectUrls: [],
      }),
    ).toBeUndefined();
  });
});

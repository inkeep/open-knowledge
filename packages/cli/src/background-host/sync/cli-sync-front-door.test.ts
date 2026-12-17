import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cliCloudKeyringService, cliCloudPointerPath } from '../../commands/pointer.ts';
import { createHostBrainCredentials } from './brain-credentials.ts';
import { cliSyncFrontDoor } from './cli-sync-front-door.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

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

const realReadFileSync = (await vi.importActual<typeof import('node:fs')>('node:fs')).readFileSync;

let home: string;

beforeEach(() => {
  vi.mocked(readFileSync).mockImplementation(realReadFileSync);
  const created = mkdtempSync(join(tmpdir(), 'ok-cli-sync-front-door-'));
  home = created;
  onTestFinished(() => rmSync(created, { recursive: true, force: true }));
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

const CLOUD = 'https://cloud.example.com';
const BRAIN_ID = '22222222-2222-3333-4444-555555555555';
const BRAIN = `${CLOUD}/brains/${BRAIN_ID}`;
const OTHER_BRAIN = 'https://other.example.com/brains/33333333-2222-3333-4444-555555555555';

function cliAccount(fetchFor: (account: string, url: string) => Response | Promise<Response>) {
  const logged: string[] = [];
  const pointer = cliCloudPointerPath(home);
  mkdirSync(dirname(pointer), { recursive: true });
  let account = 'alice';
  const reads: string[] = [];
  const logIn = (next: string) => {
    account = next;
    atomicWriteFileSync(
      pointer,
      JSON.stringify({
        resource: `${CLOUD}/v1/mcp`,
        issuer: `${CLOUD}/auth`,
        keyringService: cliCloudKeyringService(home),
      }),
    );
  };
  logIn('alice');
  const frontDoor = cliSyncFrontDoor(
    home,
    async () => ({
      apiToken: async () => ({
        kind: 'token' as const,
        token: {
          accessToken: `header.${Buffer.from(JSON.stringify({ sub: account })).toString('base64url')}.sig`,
          expiresAt: Date.now() + 3_600_000,
          clientId: 'cli',
          issuer: `${CLOUD}/auth`,
        },
      }),
    }),
    (line) => logged.push(line),
  );
  const auth = createHostBrainCredentials({
    frontDoor,
    fetch: async (input) => {
      const url = String(input);
      reads.push(`${account} ${new URL(url).origin}`);
      return fetchFor(account, url);
    },
  });
  onTestFinished(() => auth.close());
  return {
    auth,
    reads,
    logged,
    logIn,
    logOut: () => rmSync(pointer, { force: true }),
    damage: () => atomicWriteFileSync(pointer, '{"resource":'),
    failReads: (...failures: ('EMFILE' | 'malformed')[]) => {
      vi.mocked(readFileSync).mockImplementation((...args: Parameters<typeof readFileSync>) => {
        const failure = args[0] === pointer ? failures.shift() : undefined;
        if (failure === 'EMFILE')
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        if (failure === 'malformed') return '{';
        return realReadFileSync(...args);
      });
    },
  };
}

const brainFound = () =>
  Response.json({ kind: 'cloud', id: BRAIN_ID, name: 'Notes', status: 'ready', role: 'editor' });
const brainMissing = () =>
  Response.json({ code: 'NOT_FOUND', message: 'Brain not found' }, { status: 404 });

test('a CLI login to another account on the same server reads a missing brain again at once', async () => {
  const { auth, reads, logIn } = cliAccount((account, url) =>
    account === 'alice' || url.startsWith('https://other.') ? brainMissing() : brainFound(),
  );
  await auth.ensure(BRAIN);
  await auth.ensure(OTHER_BRAIN);
  expect(auth.refreshFailed(BRAIN)).toBe(true);
  expect(auth.refreshFailed(OTHER_BRAIN)).toBe(true);
  logIn('bob');
  await vi.waitFor(() => expect(auth.currentPrincipal(BRAIN)).toBe('bob'), {
    interval: 50,
    timeout: 10_000,
  });
  expect(auth.refreshFailed(OTHER_BRAIN)).toBe(true);
  expect(reads).toEqual([`alice ${CLOUD}`, 'alice https://other.example.com', `bob ${CLOUD}`]);
});

test('a CLI logout drops the credential a brain held without reading it again', async () => {
  const { auth, reads, logOut } = cliAccount(() => brainFound());
  await auth.ensure(BRAIN);
  expect(auth.currentPrincipal(BRAIN)).toBe('alice');
  logOut();
  await vi.waitFor(() => expect(auth.currentCredential(BRAIN)).toBeNull(), {
    interval: 50,
    timeout: 10_000,
  });
  expect(reads).toEqual([`alice ${CLOUD}`]);
});

test('a CLI login to another account moves every brain on that server to it and keeps no credential of the account it replaced', async () => {
  const WAITING = `${CLOUD}/brains/44444444-2222-3333-4444-555555555555`;
  const ALICE_ONLY = `${CLOUD}/brains/55555555-2222-3333-4444-555555555555`;
  const bobRead = Promise.withResolvers<void>();
  let bobReading = false;
  const { auth, logIn } = cliAccount((account, url) => {
    if (account === 'bob' && url.endsWith(BRAIN_ID)) {
      bobReading = true;
      return bobRead.promise.then(brainFound);
    }
    return (account === 'alice' && url.endsWith('/44444444-2222-3333-4444-555555555555')) ||
      (account === 'bob' && url.endsWith('/55555555-2222-3333-4444-555555555555'))
      ? brainMissing()
      : brainFound();
  });
  await auth.ensure(BRAIN);
  await auth.ensure(WAITING);
  await auth.ensure(ALICE_ONLY);
  expect(auth.currentPrincipal(BRAIN)).toBe('alice');
  expect(auth.currentPrincipal(ALICE_ONLY)).toBe('alice');
  expect(auth.refreshFailed(WAITING)).toBe(true);
  logIn('bob');
  await vi.waitFor(() => expect(bobReading).toBe(true), { interval: 50, timeout: 10_000 });
  expect(auth.currentCredential(BRAIN)).toBeNull();
  bobRead.resolve();
  await vi.waitFor(
    () => {
      expect(auth.currentPrincipal(BRAIN)).toBe('bob');
      expect(auth.currentPrincipal(WAITING)).toBe('bob');
      expect(auth.refreshFailed(ALICE_ONLY)).toBe(true);
    },
    { interval: 50, timeout: 10_000 },
  );
  expect(auth.currentCredential(ALICE_ONLY)).toBeNull();
  expect(auth.currentPrincipal(ALICE_ONLY)).toBeNull();
});

test('a CLI login whose account file could not be read for a moment is still reported once it reads, logging each distinct failure once', async () => {
  const { auth, logged, logIn, failReads } = cliAccount((account) =>
    account === 'alice' ? brainMissing() : brainFound(),
  );
  await auth.ensure(BRAIN);
  expect(auth.refreshFailed(BRAIN)).toBe(true);
  failReads('EMFILE', 'malformed', 'EMFILE');
  logIn('bob');
  await vi.waitFor(() => expect(auth.currentPrincipal(BRAIN)).toBe('bob'), {
    interval: 50,
    timeout: 10_000,
  });
  expect(logged).toEqual([
    expect.stringContaining('could not be read (EMFILE)'),
    expect.stringContaining('could not be read (SyntaxError)'),
  ]);
});

test('an account file changed right after the host starts watching is still reported', async () => {
  const pointer = cliCloudPointerPath(home);
  mkdirSync(dirname(pointer), { recursive: true });
  const publish = () =>
    atomicWriteFileSync(
      pointer,
      JSON.stringify({
        resource: `${CLOUD}/v1/mcp`,
        issuer: `${CLOUD}/auth`,
        keyringService: cliCloudKeyringService(home),
      }),
    );
  publish();
  const frontDoor = cliSyncFrontDoor(home, async () => ({ apiToken: async () => TOKEN }));
  const replaced: [string, boolean][] = [];
  onTestFinished(frontDoor.onAccountChange?.((...change) => replaced.push(change)) ?? (() => {}));
  publish();
  await vi.waitFor(() => expect(replaced).toEqual([[CLOUD, true]]), {
    interval: 50,
    timeout: 10_000,
  });

  const removed: [string, boolean][] = [];
  const again = cliSyncFrontDoor(home, async () => ({ apiToken: async () => TOKEN }));
  onTestFinished(again.onAccountChange?.((...change) => removed.push(change)) ?? (() => {}));
  unlinkSync(pointer);
  await vi.waitFor(() => expect(removed).toEqual([[CLOUD, false]]), {
    interval: 50,
    timeout: 10_000,
  });
});

test('an unreadable account file is logged and keeps the signed-in account', async () => {
  const states: string[] = [];
  const { auth, reads, logged, damage, logIn } = cliAccount(() => brainFound());
  await auth.ensure(BRAIN);
  auth.onAuthState((state) => states.push(state.phase));
  damage();
  await vi.waitFor(() => expect(logged).toHaveLength(1), { interval: 50, timeout: 10_000 });
  expect(logged[0]).toContain('could not be read');
  expect(auth.currentPrincipal(BRAIN)).toBe('alice');
  logIn('alice');
  await vi.waitFor(() => expect(reads).toHaveLength(2), { interval: 50, timeout: 10_000 });
  expect(auth.currentPrincipal(BRAIN)).toBe('alice');
  expect(states).not.toContain('idle');
});

test('a CLI login again to the same account keeps a working credential and reads the brain that was waiting again', async () => {
  const WAITING = `${CLOUD}/brains/44444444-2222-3333-4444-555555555555`;
  let granted = false;
  const working: string[] = [];
  const { auth, logIn } = cliAccount((_account, url) =>
    url.includes('44444444') && !granted ? brainMissing() : brainFound(),
  );
  await auth.ensure(BRAIN);
  await auth.ensure(WAITING);
  auth.onAuthState((state) => {
    if (state.projectUrl === BRAIN) working.push(state.phase);
  });
  expect(auth.currentPrincipal(BRAIN)).toBe('alice');
  expect(auth.refreshFailed(WAITING)).toBe(true);
  granted = true;
  logIn('alice');
  await vi.waitFor(() => expect(auth.currentPrincipal(WAITING)).toBe('alice'), {
    interval: 50,
    timeout: 10_000,
  });
  expect(auth.currentPrincipal(BRAIN)).toBe('alice');
  expect(working).not.toContain('idle');
});

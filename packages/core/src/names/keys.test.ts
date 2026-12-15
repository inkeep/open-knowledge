import { describe, expect, test } from 'vitest';
import {
  accountKey,
  brainKey,
  isStorageNameInScope,
  loneFileDigest,
  placeKey,
  type StorageScope,
  storageName,
  storageNameBase,
  storageNameScope,
} from './keys.ts';
import {
  type BrainRef,
  type CloudAccountRef,
  type CloudPlaceRef,
  identityOf,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  placeOf,
} from './references.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ACCOUNT_ID = 'usr_k3v9x2m4q8w1';
const WORKSPACE_ID = 'wsp_7d1e4a90-2c6b-4f3e-9a51-0b8c2d7e6f14';
const ENCODED_SERVER = 'https%3A%2F%2Fapp.example';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.example'));
const ACCOUNT: CloudAccountRef = { server: SERVER, accountId: ACCOUNT_ID };
const WORKSPACE: CloudPlaceRef = { host: 'cloud', account: ACCOUNT, workspaceId: WORKSPACE_ID };
const LOCAL_BRAIN: BrainRef = { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) };
const CLOUD_BRAIN: BrainRef = {
  host: 'cloud',
  account: ACCOUNT,
  workspaceId: WORKSPACE_ID,
  brainId: issued(parseCloudBrainId(BRAIN_ID)),
};

describe('keys for main and the page', () => {
  test('a brain on this computer and a Cloud brain with the same id get different keys', () => {
    expect(brainKey(identityOf(LOCAL_BRAIN))).toBe(`local/${BRAIN_ID}`);
    expect(brainKey(identityOf(CLOUD_BRAIN))).toBe(`${ENCODED_SERVER}/b/${BRAIN_ID}`);
  });

  test("an account's key names its Cloud server, port included", () => {
    const devServer = issued(parseCloudServer('http://localhost:3000'));

    expect(accountKey(ACCOUNT)).toBe(`${ENCODED_SERVER}/a/${ACCOUNT_ID}`);
    expect(accountKey({ server: devServer, accountId: ACCOUNT_ID })).toBe(
      `http%3A%2F%2Flocalhost%3A3000/a/${ACCOUNT_ID}`,
    );
  });

  test('a place is this computer, or an account and a workspace', () => {
    expect(placeKey(placeOf(LOCAL_BRAIN))).toBe('this-computer');
    expect(placeKey(placeOf(CLOUD_BRAIN))).toBe(
      `${ENCODED_SERVER}/a/${ACCOUNT_ID}/w/${WORKSPACE_ID}`,
    );
  });

  test('a Cloud brain keeps one key whatever account and workspace it is reached under', () => {
    const elsewhere: BrainRef = {
      ...CLOUD_BRAIN,
      account: { server: SERVER, accountId: 'usr_p0q1r2s3t4u5' },
      workspaceId: 'wsp_0e2c5b8a-4d6f-4a1b-8c3e-9f7d2a1b0c4e',
    };

    expect(brainKey(identityOf(elsewhere))).toBe(`${ENCODED_SERVER}/b/${BRAIN_ID}`);
  });
});

describe('storage names', () => {
  test('each scope gives the name the form fixes', async () => {
    const digest = await loneFileDigest('/Users/alex/Notes/plan.md');

    expect(storageName('ok-theme-v1', { per: 'app' })).toBe('ok-theme-v1');
    expect(storageName('sidebar-sort-v1', { per: 'brain', brain: LOCAL_BRAIN })).toBe(
      `ok@local/${BRAIN_ID}:sidebar-sort-v1`,
    );
    expect(storageName('scroll-v1', { per: 'lone-file', digest })).toBe(
      'ok@file/8ef32b8eb16d3358:scroll-v1',
    );
    expect(storageName('comment-drafts-v1', { per: 'account', account: ACCOUNT })).toBe(
      `ok@${ENCODED_SERVER}/a/${ACCOUNT_ID}:comment-drafts-v1`,
    );
    expect(storageName('last-open-v1', { per: 'workspace', workspace: WORKSPACE })).toBe(
      `ok@${ENCODED_SERVER}/a/${ACCOUNT_ID}/w/${WORKSPACE_ID}:last-open-v1`,
    );
    expect(storageName('ydoc-v1', { per: 'brain', brain: CLOUD_BRAIN })).toBe(
      `ok@${ENCODED_SERVER}/a/${ACCOUNT_ID}/b/${BRAIN_ID}:ydoc-v1`,
    );
  });

  test("a Cloud brain's names need no workspace, so every place that reaches it makes the same name", () => {
    const reachedByIds = {
      host: 'cloud',
      account: ACCOUNT,
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    } as const;

    expect(storageName('ydoc-v1', { per: 'brain', brain: reachedByIds })).toBe(
      storageName('ydoc-v1', { per: 'brain', brain: CLOUD_BRAIN }),
    );
  });

  test.each<StorageScope>([
    { per: 'account', account: undefined },
    { per: 'workspace', workspace: undefined },
    { per: 'brain', brain: undefined },
    { per: 'lone-file', digest: undefined },
  ])('a scope whose id is missing gives no name: $per', (scope) => {
    expect(storageName('setting-v1', scope)).toBeUndefined();
  });

  test("an account's names are matched on the scope's boundary, never on a bare prefix", () => {
    const signedOut: CloudAccountRef = { server: SERVER, accountId: 'u_1' };
    const other: CloudAccountRef = { server: SERVER, accountId: 'u_12' };
    const signedOutBrain: BrainRef = { ...CLOUD_BRAIN, account: signedOut };
    const signedOutWorkspace: CloudPlaceRef = { ...WORKSPACE, account: signedOut };
    const scope = { per: 'account', account: signedOut } as const;
    const inScope = (name: string | undefined) => isStorageNameInScope(issued(name), scope);

    expect(inScope(storageName('drafts-v1', scope))).toBe(true);
    expect(
      inScope(storageName('last-open-v1', { per: 'workspace', workspace: signedOutWorkspace })),
    ).toBe(true);
    expect(inScope(storageName('ydoc-v1', { per: 'brain', brain: signedOutBrain }))).toBe(true);
    expect(inScope(storageName('drafts-v1', { per: 'account', account: other }))).toBe(false);
    expect(inScope(storageName('sidebar-sort-v1', { per: 'brain', brain: LOCAL_BRAIN }))).toBe(
      false,
    );
    expect(inScope(storageName('ok-theme-v1', { per: 'app' }))).toBe(false);
  });
});

describe('the base of a storage name', () => {
  test('is read back from every scope, with or without a tail', async () => {
    const devAccount: CloudAccountRef = {
      server: issued(parseCloudServer('http://localhost:3000')),
      accountId: ACCOUNT_ID,
    };
    const scopes: readonly StorageScope[] = [
      { per: 'account', account: devAccount },
      { per: 'workspace', workspace: WORKSPACE },
      { per: 'brain', brain: CLOUD_BRAIN },
      { per: 'brain', brain: LOCAL_BRAIN },
      { per: 'lone-file', digest: await loneFileDigest('/Users/alex/Notes/plan.md') },
    ];

    for (const scope of scopes) {
      expect(storageNameBase(issued(storageName('sidebar-sort-v1', scope)))).toBe(
        'sidebar-sort-v1',
      );
      expect(storageNameBase(issued(storageName('ydoc-v1:main:notes%2Fplan', scope)))).toBe(
        'ydoc-v1',
      );
    }
  });

  test('is absent for a name the form did not scope', () => {
    expect(storageNameBase(issued(storageName('ok-theme-v1', { per: 'app' })))).toBeUndefined();
    expect(storageNameBase('ok-sidebar-sort-v1:1a2b3c4d')).toBeUndefined();
  });
});

describe('the scope of a storage name', () => {
  test('is read back as the scope that made it, so making the name again gives it back', async () => {
    const prefixAccount: CloudAccountRef = { server: SERVER, accountId: 'u_1' };
    const longerAccount: CloudAccountRef = { server: SERVER, accountId: 'u_12' };
    const devAccount: CloudAccountRef = {
      server: issued(parseCloudServer('http://localhost:3000')),
      accountId: ACCOUNT_ID,
    };
    const scopes: readonly StorageScope[] = [
      { per: 'account', account: prefixAccount },
      { per: 'account', account: longerAccount },
      { per: 'account', account: devAccount },
      {
        per: 'workspace',
        workspace: { ...WORKSPACE, account: prefixAccount, workspaceId: 'wsp_1' },
      },
      {
        per: 'workspace',
        workspace: { ...WORKSPACE, account: longerAccount, workspaceId: 'wsp_12' },
      },
      {
        per: 'brain',
        brain: {
          host: 'cloud',
          account: longerAccount,
          brainId: issued(parseCloudBrainId(BRAIN_ID)),
        },
      },
      { per: 'brain', brain: LOCAL_BRAIN },
      { per: 'lone-file', digest: await loneFileDigest('/Users/alex/Notes/plan.md') },
    ];

    for (const scope of scopes) {
      const made = issued(storageName('ydoc-v1:main:notes%2Fplan', scope));
      const read = issued(storageNameScope(made));

      expect(read).toEqual(scope);
      expect(storageName('ydoc-v1:main:notes%2Fplan', read)).toBe(made);
    }
  });

  test.each([
    'ok-theme-v1',
    'ok-sidebar-sort-v1:1a2b3c4d',
    'ok@:sidebar-sort-v1',
    'ok@file/xyz:scroll-v1',
    `ok@${ENCODED_SERVER}/a/${ACCOUNT_ID}/q/x:drafts-v1`,
    `ok@${ENCODED_SERVER}/x/${ACCOUNT_ID}:drafts-v1`,
    `ok@https%3a%2f%2fapp.example/a/${ACCOUNT_ID}:drafts-v1`,
    `ok@https%3A%2F%ZZ/a/${ACCOUNT_ID}:drafts-v1`,
    `ok@${ENCODED_SERVER}/a/${ACCOUNT_ID}`,
  ])('is absent for a name the form did not make: %s', (name) => {
    expect(storageNameScope(name)).toBeUndefined();
  });
});

describe('lone file digest', () => {
  test("is the first sixteen hexadecimal characters of the SHA-256 of the path's UTF-8 bytes", async () => {
    expect(await loneFileDigest('/Users/alex/Notes/plan.md')).toBe('8ef32b8eb16d3358');
    expect(await loneFileDigest('/Users/alex/Notes/café.md')).toBe('f809ac2765660b34');
  });
});

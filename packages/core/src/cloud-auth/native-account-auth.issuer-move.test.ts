import { describe, expect, it } from 'vitest';
import { accountTokenOrThrow } from './account-token.ts';
import type { CloudCredentialStore } from './credential-store.ts';
import type { StoredCloudCredential } from './credentials.ts';
import { createNativeAccountAuth } from './native-account-auth.ts';
import { acceptEveryOrigin } from './trusted-origin.ts';

const ORIGIN = 'https://app.openknowledge.com';
const OLD_ISSUER = 'https://ok-cloud-control-plane.preview.inkeep.com/auth';
const NEW_ISSUER = `${ORIGIN}/auth`;
const UNTRUSTED_ISSUER = 'https://issuer.example.net/auth';
const ISSUERS = [OLD_ISSUER, NEW_ISSUER, UNTRUSTED_ISSUER];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function movingIssuer() {
  const records = new Map<string, StoredCloudCredential>();
  const authorizeUrls: URL[] = [];
  const refreshes: { issuer: string; resource: string | null }[] = [];
  let issuer = OLD_ISSUER;
  let oldIssuerRefusal: { status: number; error: string } | undefined;
  let issued = 0;
  let discoveryDown = false;
  let oldRevokeStatus = 200;
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async (from, resource) => records.get(`${from}|${resource}`) ?? null,
    write: async (from, resource, record) => {
      records.set(`${from}|${resource}`, record);
      return 'durable' as const;
    },
    clear: async (from, resource) => {
      records.delete(`${from}|${resource}`);
    },
    list: async () =>
      [...records.keys()].map((key) => ({
        issuer: key.split('|')[0] ?? '',
        projectUrl: key.split('|')[1] ?? '',
      })),
  };
  const auth = createNativeAccountAuth({
    clientKind: 'cli',
    acceptsOrigin: acceptEveryOrigin,
    store,
    keyringService: 'test-issuer-move',
    logger: { info() {}, warn() {}, debug() {} },
    publishPointer: () => {},
    forgetPointer: () => {},
    openExternal: async (url) => {
      authorizeUrls.push(new URL(url));
    },
    env: {},
    setTimer: () => ({}),
    clearTimer: () => {},
    startLoopback: async () => ({
      port: 12345,
      redirectUri: 'http://127.0.0.1:12345/callback',
      waitForCode: async () => 'code',
      close: () => {},
    }),
    fetchImpl: async (url, init) => {
      if (discoveryDown && url.includes('/.well-known/')) throw new Error('discovery down');
      if (url === `${ORIGIN}/.well-known/oauth-protected-resource/mcp`)
        return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [issuer] });
      const metadataOf = ISSUERS.find(
        (candidate) => url === `${candidate}/.well-known/openid-configuration`,
      );
      if (metadataOf)
        return json({
          issuer: metadataOf,
          authorization_endpoint: `${metadataOf}/authorize`,
          token_endpoint: `${metadataOf}/token`,
          registration_endpoint: `${metadataOf}/register`,
          revocation_endpoint: `${metadataOf}/revoke`,
          code_challenge_methods_supported: ['S256'],
        });
      const from = ISSUERS.find((candidate) => url.startsWith(`${candidate}/`));
      if (!from) throw new Error(`Unexpected request ${url}`);
      if (url === `${from}/revoke`)
        return new Response(null, { status: from === OLD_ISSUER ? oldRevokeStatus : 200 });
      if (url === `${from}/token`) {
        const form = new URLSearchParams(String(init?.body));
        if (form.get('grant_type') === 'refresh_token') {
          refreshes.push({ issuer: from, resource: form.get('resource') });
          if (from === OLD_ISSUER && oldIssuerRefusal)
            return json({ error: oldIssuerRefusal.error }, oldIssuerRefusal.status);
        }
        issued += 1;
        return json({
          access_token: `at-${issued}`,
          refresh_token: `rt-${issued}`,
          expires_in: 600,
          id_token: `header.${Buffer.from(
            JSON.stringify({
              iss: from,
              aud: form.get('client_id'),
              exp: Math.floor(Date.now() / 1000) + 3600,
              sub: 'usr_movingacct01',
              nonce:
                form.get('grant_type') === 'authorization_code'
                  ? authorizeUrls.at(-1)?.searchParams.get('nonce')
                  : undefined,
            }),
          ).toString('base64url')}.signature`,
        });
      }
      throw new Error(`Unexpected request ${url}`);
    },
  });
  return {
    auth,
    records,
    authorizeUrls,
    refreshes,
    moveIssuer: (refusal: { status: number; error: string }, to = NEW_ISSUER) => {
      issuer = to;
      oldIssuerRefusal = refusal;
    },
    discoveryDown: (down: boolean) => {
      discoveryDown = down;
    },
    oldRevocation: (status: number) => {
      oldRevokeStatus = status;
    },
  };
}

const INVALID_GRANT = { status: 400, error: 'invalid_grant' };
const OLD_RESOURCE = 'https://ok-cloud-control-plane.preview.inkeep.com/v1';

async function signedInAtOldIssuer() {
  const h = movingIssuer();
  await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
  const token = await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow);
  expect(h.authorizeUrls.map((url) => url.origin)).toEqual([new URL(OLD_ISSUER).origin]);
  return { ...h, expireToken: () => h.auth.rejectToken(ORIGIN, token?.accessToken ?? '') };
}

async function expectSignInAtNewIssuer(h: Awaited<ReturnType<typeof signedInAtOldIssuer>>) {
  await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
  expect(h.authorizeUrls.at(-1)?.origin).toBe(ORIGIN);
  expect(h.authorizeUrls.at(-1)?.searchParams.get('resource')).toBe(`${ORIGIN}/v1`);
  expect(h.records.get(`${NEW_ISSUER}|${ORIGIN}/v1/mcp`)?.refreshToken).toBeTruthy();
}

describe('an account whose issuer moved while the app ran', () => {
  it('signs out on an invalid_grant refresh and signs in again at the new issuer', async () => {
    const h = await signedInAtOldIssuer();
    h.moveIssuer(INVALID_GRANT);
    h.expireToken();

    await expect(h.auth.ensure(ORIGIN, { interactive: false })).resolves.toBe(false);
    expect(h.refreshes).toEqual([{ issuer: OLD_ISSUER, resource: OLD_RESOURCE }]);
    expect(h.records.has(`${OLD_ISSUER}|${ORIGIN}/v1/mcp`)).toBe(false);

    await expectSignInAtNewIssuer(h);
    expect(h.authorizeUrls).toHaveLength(2);
    await h.auth.close();
  });

  it('keeps the credential and its issuer on a refusal that does not end the grant', async () => {
    const h = await signedInAtOldIssuer();
    h.moveIssuer({ status: 503, error: 'temporarily_unavailable' });
    h.expireToken();

    await expect(h.auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'sign-in-failed',
    });
    expect(h.records.get(`${OLD_ISSUER}|${ORIGIN}/v1/mcp`)?.refreshToken).toBeTruthy();
    await expect(h.auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'sign-in-failed',
    });
    expect(h.refreshes.map((refresh) => refresh.issuer)).toEqual([OLD_ISSUER, OLD_ISSUER]);
    await h.auth.close();
  });

  it('never adopts an untrusted rediscovered issuer and recovers once it is corrected', async () => {
    const h = await signedInAtOldIssuer();
    h.moveIssuer(INVALID_GRANT, UNTRUSTED_ISSUER);
    h.expireToken();

    await expect(h.auth.ensure(ORIGIN, { interactive: false })).resolves.toBe(false);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(false);
    expect(h.authorizeUrls.map((url) => url.origin)).toEqual([new URL(OLD_ISSUER).origin]);

    h.moveIssuer(INVALID_GRANT);
    await expectSignInAtNewIssuer(h);
    await h.auth.close();
  });

  it('rediscovers on the next attempt when rediscovery fails at the refusal', async () => {
    const h = await signedInAtOldIssuer();
    h.moveIssuer(INVALID_GRANT);
    h.expireToken();
    h.discoveryDown(true);

    await expect(h.auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'cloud-unreachable',
    });
    h.discoveryDown(false);

    await expectSignInAtNewIssuer(h);
    expect(h.refreshes).toHaveLength(1);
    await h.auth.close();
  });

  it('still fails on a pending revocation when the issuer did not move', async () => {
    const h = await signedInAtOldIssuer();
    h.moveIssuer(INVALID_GRANT, OLD_ISSUER);
    h.oldRevocation(503);
    h.expireToken();

    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toMatchObject({
      code: 'cloud-unreachable',
    });
    expect(h.records.get(`${OLD_ISSUER}|${ORIGIN}/v1/mcp`)?.pendingRevocation).toBeTruthy();
    expect(h.authorizeUrls).toHaveLength(1);
    await h.auth.close();
  });

  it('signs in at the new issuer while the old issuer still cannot take the revocation', async () => {
    const h = await signedInAtOldIssuer();
    h.moveIssuer(INVALID_GRANT);
    h.oldRevocation(503);
    h.expireToken();

    await expect(h.auth.ensure(ORIGIN, { interactive: false })).resolves.toBe(false);
    expect(h.records.get(`${OLD_ISSUER}|${ORIGIN}/v1/mcp`)?.pendingRevocation).toBeTruthy();

    await expectSignInAtNewIssuer(h);
    await h.auth.close();
  });
});

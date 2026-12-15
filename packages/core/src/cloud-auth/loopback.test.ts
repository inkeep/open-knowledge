import { describe, expect, it } from 'vitest';
import { DESKTOP_PRODUCTS } from '../constants/product.ts';
import { discoverIssuer } from './discovery.ts';
import { startLoopbackListener } from './loopback.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function issuerOptions(issParameterSupported = false) {
  return { issuer: ISSUER, issParameterSupported };
}

const ISSUER = 'https://cp.preview.inkeep.com/auth';
const OTHER_ISSUER = 'https://attacker.example.com/auth';

describe('startLoopbackListener issuer validation', () => {
  it('completes when the server advertises iss and the callback carries the matching issuer', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(true) });
    try {
      const response = await fetch(
        `${listener.redirectUri}?code=abc&state=st-1&iss=${encodeURIComponent(ISSUER)}`,
      );
      expect(response.status).toBe(200);
      await expect(listener.waitForCode()).resolves.toBe('abc');
    } finally {
      listener.close();
    }
  });

  it('completes when a slash-terminated issuer discovered from metadata returns its own iss', async () => {
    const declared = 'https://cp.preview.inkeep.com/auth/';
    const discovery = await discoverIssuer('https://worker.example.com/projects/p1', {
      env: { OK_CLOUD_ISSUER: declared },
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse({
            issuer: declared,
            authorization_endpoint: `${declared}oauth2/authorize`,
            token_endpoint: `${declared}oauth2/token`,
            code_challenge_methods_supported: ['S256'],
            authorization_response_iss_parameter_supported: true,
          }),
        ),
    });
    const listener = await startLoopbackListener({
      state: 'st-1',
      issuer: discovery.metadata.declaredIssuer,
      issParameterSupported: discovery.metadata.authorizationResponseIssParameterSupported,
    });
    try {
      const response = await fetch(
        `${listener.redirectUri}?code=abc&state=st-1&iss=${encodeURIComponent(declared)}`,
      );
      expect(response.status).toBe(200);
      await expect(listener.waitForCode()).resolves.toBe('abc');
    } finally {
      listener.close();
    }
  });

  it('rejects a callback whose iss differs from the flow issuer only by a trailing slash', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(true) });
    const pending = listener.waitForCode();
    try {
      const response = await fetch(
        `${listener.redirectUri}?code=abc&state=st-1&iss=${encodeURIComponent(`${ISSUER}/`)}`,
      );
      expect(response.status).toBe(400);
      await expect(pending).rejects.toMatchObject({
        name: 'CloudAuthError',
        code: 'sign-in-failed',
      });
    } finally {
      listener.close();
    }
  });

  it('rejects when the server advertises iss and the callback omits it', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(true) });
    const pending = listener.waitForCode();
    try {
      const response = await fetch(`${listener.redirectUri}?code=abc&state=st-1`);
      expect(response.status).toBe(400);
      await expect(pending).rejects.toMatchObject({
        name: 'CloudAuthError',
        code: 'sign-in-failed',
      });
    } finally {
      listener.close();
    }
  });

  it.each([true, false])(
    'rejects a callback whose iss differs from the flow issuer (advertised: %s)',
    async (issParameterSupported) => {
      const listener = await startLoopbackListener({
        state: 'st-1',
        ...issuerOptions(issParameterSupported),
      });
      const pending = listener.waitForCode();
      try {
        const response = await fetch(
          `${listener.redirectUri}?code=abc&state=st-1&iss=${encodeURIComponent(OTHER_ISSUER)}`,
        );
        expect(response.status).toBe(400);
        await expect(pending).rejects.toMatchObject({
          name: 'CloudAuthError',
          code: 'sign-in-failed',
        });
      } finally {
        listener.close();
      }
    },
  );

  it('completes when the server does not advertise iss and the callback omits it', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(false) });
    try {
      const response = await fetch(`${listener.redirectUri}?code=abc&state=st-1`);
      expect(response.status).toBe(200);
      await expect(listener.waitForCode()).resolves.toBe('abc');
    } finally {
      listener.close();
    }
  });

  it('does not act on an error carried by a mismatched-issuer callback', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(true) });
    const pending = listener.waitForCode();
    try {
      const response = await fetch(
        `${listener.redirectUri}?error=access_denied&error_description=user+said+no` +
          `&state=st-1&iss=${encodeURIComponent(OTHER_ISSUER)}`,
      );
      expect(response.status).toBe(400);
      const err = await pending.catch((thrown: unknown) => thrown as Error);
      expect(err.message).not.toContain('user said no');
      expect(err.message).toContain(OTHER_ISSUER);
    } finally {
      listener.close();
    }
  });
});

describe('startLoopbackListener', () => {
  it('binds an ephemeral loopback port and resolves the code on a matching state', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    try {
      expect(listener.redirectUri).toBe(`http://127.0.0.1:${listener.port}/callback`);
      expect(listener.port).toBeGreaterThan(0);

      const response = await fetch(`${listener.redirectUri}?code=abc123&state=st-1`);
      expect(response.status).toBe(200);
      await expect(listener.waitForCode()).resolves.toBe('abc123');
    } finally {
      listener.close();
    }
  });

  it('refuses a callback whose state does not match and keeps waiting', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    const pending = listener.waitForCode();
    pending.catch(() => {});
    try {
      const forged = await fetch(`${listener.redirectUri}?code=abc123&state=wrong`);
      expect(forged.status).toBe(400);

      const good = await fetch(`${listener.redirectUri}?code=real-code&state=st-1`);
      expect(good.status).toBe(200);
      await expect(pending).resolves.toBe('real-code');
    } finally {
      listener.close();
    }
  });

  it('refuses an error callback whose state does not match and keeps waiting', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    const pending = listener.waitForCode();
    pending.catch(() => {});
    try {
      const forged = await fetch(`${listener.redirectUri}?error=access_denied`);
      expect(forged.status).toBe(400);

      const alsoForged = await fetch(`${listener.redirectUri}?error=access_denied&state=wrong`);
      expect(alsoForged.status).toBe(400);

      const good = await fetch(`${listener.redirectUri}?code=real-code&state=st-1`);
      expect(good.status).toBe(200);
      await expect(pending).resolves.toBe('real-code');
    } finally {
      listener.close();
    }
  });

  it('404s any path other than /callback', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    try {
      const response = await fetch(`http://127.0.0.1:${listener.port}/elsewhere?state=st-1`);
      expect(response.status).toBe(404);
    } finally {
      listener.close();
    }
  });

  it('surfaces an authorization-server error response', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    const pending = listener.waitForCode();
    await fetch(`${listener.redirectUri}?error=access_denied&error_description=nope&state=st-1`);
    await expect(pending).rejects.toMatchObject({ code: 'sign-in-failed', message: 'nope' });
  });

  it('ends at once with the deleted-account refusal when the server marks its access_denied callback', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(true) });
    const pending = listener.waitForCode();
    pending.catch(() => {});
    const response = await fetch(
      `${listener.redirectUri}?error=access_denied&error_description=This+account+was+deleted.` +
        `&ok_auth_error=account-deactivated&state=st-1&iss=${encodeURIComponent(ISSUER)}`,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('<p>This account was deleted.</p>');
    await expect(pending).rejects.toMatchObject({
      code: 'account-deactivated',
      message: 'This account was deleted.',
    });
  });

  it('keeps an access_denied callback with any other marker a plain sign-in failure that shows its reason as text', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    const pending = listener.waitForCode();
    pending.catch(() => {});
    const response = await fetch(
      `${listener.redirectUri}?error=access_denied&error_description=${encodeURIComponent('<b>nope</b>')}&ok_auth_error=principal-mismatch&state=st-1`,
    );
    expect(await response.text()).toContain('<p>&lt;b&gt;nope&lt;/b&gt;</p>');
    await expect(pending).rejects.toMatchObject({ code: 'sign-in-failed', message: '<b>nope</b>' });
  });

  it('rejects with sign-in-cancelled when closed', async () => {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions() });
    const pending = listener.waitForCode();
    listener.close();
    await expect(pending).rejects.toMatchObject({ code: 'sign-in-cancelled' });
  });

  it('times out the browser leg', async () => {
    const listener = await startLoopbackListener({
      state: 'st-1',
      timeoutMs: 5,
      ...issuerOptions(),
    });
    await expect(listener.waitForCode()).rejects.toMatchObject({ code: 'sign-in-timeout' });
  });
});

describe('the page the browser is left on', () => {
  async function pageAfter(
    query: string,
    app?: Parameters<typeof startLoopbackListener>[0]['app'],
  ): Promise<string> {
    const listener = await startLoopbackListener({ state: 'st-1', ...issuerOptions(), app });
    listener.waitForCode().catch(() => {});
    try {
      return await (await fetch(`${listener.redirectUri}?${query}&state=st-1`)).text();
    } finally {
      listener.close();
    }
  }
  const heading = (page: string) => /<h1>(.*?)<\/h1>/.exec(page)?.[1];
  const links = (page: string) =>
    [...page.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(([, href, label]) => ({
      href,
      label,
    }));

  it.each([DESKTOP_PRODUCTS.stable, DESKTOP_PRODUCTS.beta, DESKTOP_PRODUCTS.cloud])(
    'sends a $productName sign-in back to that app',
    async (app) => {
      const page = await pageAfter('code=abc123', app);
      expect(heading(page)).toBe(`Continue in ${app.productName}`);
      expect(links(page)).toEqual([{ href: `${app.protocolScheme}://reveal`, label: 'Open app' }]);
    },
  );

  it('sends a terminal sign-in back to the terminal, with no app to open', async () => {
    const page = await pageAfter('code=abc123');
    expect(heading(page)).toBe('Return to your terminal');
    expect(links(page)).toEqual([]);
  });

  it('offers the way back to the app when the sign-in failed', async () => {
    const page = await pageAfter('error=access_denied', DESKTOP_PRODUCTS.cloud);
    expect(heading(page)).toBe('Sign-in failed');
    expect(links(page)).toEqual([{ href: 'openknowledge-cloud://reveal', label: 'Open app' }]);
  });

  it.each([
    ['app', DESKTOP_PRODUCTS.cloud],
    ['terminal', undefined],
  ])('does not claim the %s is signed in before the code is exchanged', async (_, app) => {
    expect(await pageAfter('code=abc123', app)).not.toMatch(/signed in/i);
  });

  it('arrives whole and needs nothing more from the listener, which closes as it is sent', async () => {
    const page = await pageAfter('code=abc123', DESKTOP_PRODUCTS.cloud);
    expect(page.trimEnd()).toMatch(/<\/html>$/);
    expect(page).not.toMatch(/(?:src|href)="(?!data:|openknowledge-cloud:)/);
  });
});

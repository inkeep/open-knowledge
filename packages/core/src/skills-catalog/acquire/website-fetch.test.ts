import type { LookupFunction } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  agents: [] as { readonly options: { connect?: { lookup: LookupFunction } } }[],
}));

vi.mock('node:dns', () => ({ lookup: mocks.lookup }));
vi.mock('undici', () => ({
  Agent: class {
    readonly options: { connect?: { lookup: LookupFunction } };
    constructor(options: { connect?: { lookup: LookupFunction } }) {
      this.options = options;
      mocks.agents.push(this);
    }
  },
}));

import { WebsiteSkillPolicyError } from './errors.ts';
import { fetchWebsiteSkill } from './website-fetch.ts';
import { discoverWellKnownSkills, readWellKnownIndex } from './well-known.ts';

beforeEach(() => {
  for (const name of [
    'NODE_USE_ENV_PROXY',
    'NODE_OPTIONS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
    'OK_LOOPBACK_VIA_SANDBOX_PROXY',
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function publicDispatcher() {
  expect(mocks.agents).toHaveLength(1);
  return mocks.agents[0];
}

function publicLookup(): LookupFunction {
  const lookup = publicDispatcher()?.options.connect?.lookup;
  if (lookup === undefined) throw new Error('The website dispatcher has no lookup');
  return lookup;
}

describe('website skill destination admission', () => {
  test('an empty HTTPS proxy retains native HTTP proxy fallback', async () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('http_proxy', 'http://proxy.invalid:8080');
    vi.stubEnv('no_proxy', '');
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    await expect(fetchWebsiteSkill('https://skills.example.com/file')).rejects.toThrow(
      /environment proxy/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('refuses to silently bypass an enabled environment proxy and names only NO_PROXY', async () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('https_proxy', 'http://synthetic-user:synthetic-pass@proxy.invalid:8080');
    vi.stubEnv('no_proxy', '');
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const refusal = await fetchWebsiteSkill('https://skills.example.com/file').catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(WebsiteSkillPolicyError);
    expect(refusal).toMatchObject({
      message:
        'Website skill imports need direct public-address access, so they cannot use the environment proxy configured where OpenKnowledge runs. Where network policy permits, NO_PROXY in that environment can exclude skills.example.com.',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('in an agent sandbox whose wrapper cleared NO_PROXY, the refusal points outside the sandbox instead of at NO_PROXY', async () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('OK_LOOPBACK_VIA_SANDBOX_PROXY', 'codex');
    vi.stubEnv('http_proxy', 'http://127.0.0.1:3128');
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const refusal = await fetchWebsiteSkill('https://skills.example.com/file').catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(WebsiteSkillPolicyError);
    expect((refusal as Error).message).not.toMatch(/NO_PROXY/);
    expect((refusal as Error).message).toMatch(/outside the agent's sandbox/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each(['*', 'skills.example.com', '.example.com', '*.example.com', 'skills.example.com:443'])(
    'explicit no-proxy routing still connects through public-address admission: %s',
    async (noProxy) => {
      vi.stubEnv('NODE_USE_ENV_PROXY', '1');
      vi.stubEnv('https_proxy', 'http://proxy.invalid:8080');
      vi.stubEnv('no_proxy', noProxy);
      const fetchImpl = vi.fn().mockResolvedValue(new Response('body'));
      vi.stubGlobal('fetch', fetchImpl);
      await fetchWebsiteSkill('https://skills.example.com/file');
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0]?.[1]?.dispatcher).toBe(publicDispatcher());
    },
  );

  test('a no-proxy port mismatch does not permit silently bypassing the proxy', async () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('https_proxy', 'http://proxy.invalid:8080');
    vi.stubEnv('no_proxy', 'skills.example.com:8443');
    vi.stubGlobal('fetch', vi.fn());
    await expect(fetchWebsiteSkill('https://skills.example.com/file')).rejects.toThrow(/proxy/);
  });

  test.each([
    ['https://127.0.0.1', '127.0.0.1'],
    ['https://127.0.0.1:4443', '127.0.0.1'],
    ['https://[::1]', '[::1]'],
    ['https://169.254.169.254', '169.254.169.254'],
    ['https://10.0.0.1', '10.0.0.1'],
  ])(
    'refuses private literals without invoking fetch and names the host: %s',
    async (origin, host) => {
      const fetchImpl = vi.fn();
      vi.stubGlobal('fetch', fetchImpl);
      await expect(
        fetchWebsiteSkill(`${origin}/.well-known/agent-skills/index.json`),
      ).rejects.toMatchObject({ message: `Website skills require public addresses: ${host}` });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  test('a private literal is refused even when every proxy setting points away from the guard', async () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('https_proxy', 'http://proxy.invalid:8080');
    vi.stubEnv('no_proxy', '*');
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    await expect(fetchWebsiteSkill('https://10.0.0.1/file')).rejects.toBeInstanceOf(
      WebsiteSkillPolicyError,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('preserves the streaming response, signal and manual redirect contract', async () => {
    const response = new Response('body');
    const fetchImpl = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchImpl);
    const signal = new AbortController().signal;
    expect(
      await fetchWebsiteSkill('https://skills.example.com/file', { signal, redirect: 'manual' }),
    ).toBe(response);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://skills.example.com/file',
      expect.objectContaining({ signal, redirect: 'manual', dispatcher: publicDispatcher() }),
    );
  });

  test('a request cannot replace the public-address dispatcher', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('body'));
    vi.stubGlobal('fetch', fetchImpl);
    const own = { dispatcher: {} } as RequestInit;
    await fetchWebsiteSkill('https://skills.example.com/file', own);
    expect(fetchImpl.mock.calls[0]?.[1]?.dispatcher).toBe(publicDispatcher());
  });

  test('Node read and discovery defaults cannot fall back to unrestricted fetch', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    await expect(readWellKnownIndex('https://127.0.0.1')).rejects.toThrow(/public addresses/);
    await expect(discoverWellKnownSkills('https://127.0.0.1')).rejects.toThrow(/public addresses/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('DNS admission refusal reaches the caller once as a policy refusal', async () => {
    mocks.lookup.mockImplementation((_hostname, _options, callback) =>
      callback(null, [{ address: '127.0.0.1', family: 4 }]),
    );
    const callback = vi.fn();
    publicLookup()('skills.example.com', { all: true }, callback);
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new TypeError('fetch failed', { cause: callback.mock.calls[0]?.[0] }));
    vi.stubGlobal('fetch', fetchImpl);
    const refusal = await readWellKnownIndex('https://skills.example.com').catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(WebsiteSkillPolicyError);
    expect(refusal).toMatchObject({
      message: 'Website skill host must resolve only to public addresses: skills.example.com',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  test.each([
    { addresses: [{ address: '127.0.0.1', family: 4 }] },
    {
      addresses: [
        { address: '8.8.8.8', family: 4 },
        { address: '::1', family: 6 },
      ],
    },
    { addresses: [{ address: '::ffff:10.0.0.1', family: 6 }] },
    { addresses: [{ address: '169.254.169.254', family: 4 }] },
    { addresses: [] },
  ])('refuses every DNS answer set containing private addresses: %j', ({ addresses }) => {
    mocks.lookup.mockImplementation((_hostname, _options, callback) => callback(null, addresses));
    const callback = vi.fn();
    publicLookup()('skills.example.com', { all: true }, callback);
    expect(callback.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
  });

  test('returns the admitted DNS answers to the connector without a second lookup', () => {
    const addresses = [
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ];
    mocks.lookup.mockImplementation((_hostname, _options, callback) => callback(null, addresses));
    const callback = vi.fn();
    publicLookup()('skills.example.com', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, addresses);
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
  });
});

import {
  parseAgentIdentityHeaderValues,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import type { ResolvedClient, ResolvedPrincipal } from '../../../identity/principal-resolver.ts';
import { memberAgentAttribution } from '../../../public-api/agent-run.ts';
import { unnamedConnection } from '../../../public-api/operations.ts';
import { inProcessBinding } from '../generated/binding/in-process.ts';
import type { ForwardedAgentIdentity } from '../generated/binding/types.ts';
import {
  brainCaller,
  callerAgentIdentity,
  callerWithClientName,
  forwardedApiSession,
  scopedConnectionSession,
} from './caller.ts';

describe('brainCaller attribution', () => {
  test.each(['usr_7km2xp9qa4ls', 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'principal-alice'])(
    'preserves the verified principal %s without rewriting it',
    (principalId) => {
      expect(brainCaller(principalId, undefined).onBehalfOf).toBe(principalId);
    },
  );
});

test('client fallback preserves explicit labels, principal and caller session without inventing a connection', () => {
  const nameless = brainCaller('verified-user', undefined);
  expect(callerWithClientName(nameless, 'claude-ai')).toEqual({
    ...nameless,
    actor: 'agent-claude-ai',
  });
  expect(callerWithClientName(nameless, 'Anthropic/ClaudeAI')).toEqual({
    ...nameless,
    actor: 'agent-Anthropic-ClaudeAI',
  });
  expect(callerWithClientName(nameless, '-lead')).toEqual({ ...nameless, actor: 'agent--lead' });
  expect(callerWithClientName(nameless, '///')).toBe(nameless);
  expect(callerWithClientName(nameless, 'a'.repeat(65))).toBe(nameless);
  const explicit = brainCaller('verified-user', {
    'openknowledge-session-name': 'mcp',
    'openknowledge-session-id': 'thread',
  });
  expect(callerWithClientName(explicit, 'claude-ai')).toBe(explicit);
  const custom = { ...nameless, actor: 'agent-custom' };
  expect(callerWithClientName(custom, 'claude-ai')).toBe(custom);
});

describe('brainCaller session for a signed-in client', () => {
  const signIn = { sessionId: 'sign-in-1', resource: 'https://ok.example/v1' };
  const signedIn = { id: 'claude-code-client', signIn };

  test('a client that sends no connection id keeps one session for its sign-in', () => {
    const first = brainCaller('principal-alice', {}, undefined, signedIn);
    const second = brainCaller('principal-alice', {}, undefined, signedIn);
    expect(first.connectionId).toBeDefined();
    expect(first.session).toMatch(/^mcp-[A-Za-z0-9_-]{1,64}$/);
    expect(second.session).toBe(first.session);
  });

  test('one account sign-in keeps separate sessions for different brains', () => {
    const session = (brainId: string) =>
      brainCaller('principal-alice', {}, undefined, signedIn, 'mcp', brainId).session;
    expect(session('a')).not.toBe(session('b'));
  });

  test('another sign-in, client, member or OAuth resource gets its own session', () => {
    const session = brainCaller('principal-alice', {}, undefined, signedIn).session;
    const others = [
      brainCaller('principal-alice', {}, undefined, {
        ...signedIn,
        signIn: { ...signIn, sessionId: 'sign-in-2' },
      }),
      brainCaller('principal-alice', {}, undefined, { ...signedIn, id: 'codex-client' }),
      brainCaller('principal-bob', {}, undefined, signedIn),
      brainCaller('principal-alice', {}, undefined, {
        ...signedIn,
        signIn: { ...signIn, resource: 'https://ok.example/mcp' },
      }),
    ];
    for (const other of others) expect(other.session).not.toBe(session);
  });

  test('a connection id the caller sends names one run per person and client', () => {
    const sent = { 'openknowledge-session-id': 'bridge-1' };
    const session = brainCaller('principal-alice', sent, undefined, signedIn).session;
    expect(session).toMatch(/^mcp-caller-[A-Za-z0-9_-]{43}$/);
    expect(brainCaller('principal-alice', sent, undefined, signedIn).session).toBe(session);
    for (const other of [
      brainCaller('principal-bob', sent, undefined, signedIn),
      brainCaller('principal-alice', sent, undefined, { ...signedIn, id: 'codex-client' }),
    ])
      expect(other.session).not.toBe(session);
  });

  test('a headerless sign-in in another brain gets another run', () => {
    expect(
      brainCaller('principal-alice', {}, undefined, signedIn, 'mcp', 'brain-a').session,
    ).not.toBe(brainCaller('principal-alice', {}, undefined, signedIn, 'mcp', 'brain-b').session);
  });

  test('the same session in another brain gets another run', () => {
    const sent = { 'openknowledge-session-id': 'bridge-1' };
    expect(
      brainCaller('principal-alice', sent, undefined, signedIn, 'mcp', 'brain-a').session,
    ).not.toBe(brainCaller('principal-alice', sent, undefined, signedIn, 'mcp', 'brain-b').session);
  });

  test('on the local server the sent connection id is the run', () => {
    expect(brainCaller('principal-alice', { 'openknowledge-session-id': 'bridge-1' }).session).toBe(
      'mcp-bridge-1',
    );
  });

  test('a client without a sign-in session gets a new session for every request', () => {
    const unsigned = { id: 'claude-code-client' };
    const first = brainCaller('principal-alice', {}, undefined, unsigned);
    const second = brainCaller('principal-alice', {}, undefined, unsigned);
    expect(first.connectionId).toBeUndefined();
    expect(second.session).not.toBe(first.session);
  });
});

test('a caller- connection id is reserved on the api door only', () => {
  const headers = {
    'openknowledge-session-name': 'scribe',
    'openknowledge-session-id': 'caller-bot',
  };
  expect(brainCaller('principal-alice', headers).session).toBe('mcp-caller-bot');
  const api = brainCaller('principal-alice', headers, undefined, undefined, 'api');
  expect(api.connectionId).toBeUndefined();
  expect(api.session).not.toBe('api-caller-bot');
});

describe('a brain MCP upload records the writer the documents API gives the same connection', () => {
  const principal: ResolvedPrincipal = { id: 'principal-alice', source: 'test' };
  const signedIn: ResolvedClient = {
    id: 'claude-code-client',
    signIn: { sessionId: 'sign-in-1', resource: 'https://ok.example/v1' },
  };
  const unsigned: ResolvedClient = { id: 'claude-code-client' };

  function mcpHeaders(sent: string | undefined, name = 'scribe'): Record<string, string> {
    return {
      [SESSION_NAME_HEADER]: name,
      ...(sent === undefined ? {} : { [SESSION_ID_HEADER]: sent }),
    };
  }

  function forwardedIdentity(headers: Record<string, string>): ForwardedAgentIdentity {
    return {
      ...(headers[SESSION_ID_HEADER] === undefined
        ? {}
        : { connectionId: headers[SESSION_ID_HEADER] }),
      ...(headers[SESSION_NAME_HEADER] === undefined
        ? {}
        : { agentName: headers[SESSION_NAME_HEADER] }),
    };
  }

  function uploadWriter(
    sent: string | undefined,
    client: ResolvedClient,
    name?: string,
  ): string | undefined {
    const headers = mcpHeaders(sent, name);
    const caller = brainCaller(principal.id, headers, undefined, client);
    return forwardedApiSession(forwardedIdentity(headers), caller, principal, client);
  }

  async function forwardedHeaders(
    headers: Record<string, string>,
    client: ResolvedClient,
  ): Promise<Headers> {
    const requests: Request[] = [];
    await inProcessBinding({
      host: async (request) => {
        requests.push(request);
        return Response.json({ items: [], nextCursor: null });
      },
      served: new Set(['workspaces.list']),
      identity: forwardedIdentity(headers),
    }).call({
      path: ['workspaces', 'list'],
      input: { limit: 5 },
      identity: callerAgentIdentity(brainCaller(principal.id, headers, undefined, client)),
      signal: new AbortController().signal,
    });
    const [request] = requests;
    if (request === undefined) throw new Error('the binding sent no request');
    return request.headers;
  }

  async function documentsApiWriter(
    sent: string | undefined,
    client: ResolvedClient,
    name?: string,
  ): Promise<string | undefined> {
    const forwarded = await forwardedHeaders(mcpHeaders(sent, name), client);
    const identity = parseAgentIdentityHeaderValues(
      forwarded.get(SESSION_ID_HEADER),
      forwarded.get(SESSION_NAME_HEADER),
    );
    if (identity.kind !== 'identified') return undefined;
    if (identity.agentName === undefined)
      return scopedConnectionSession(
        'unnamed',
        Object.fromEntries(forwarded),
        'api',
        principal,
        client,
      );
    return memberAgentAttribution({ principal, client }, Object.fromEntries(forwarded), {
      connectionId: identity.connectionId,
      agentName: identity.agentName,
    }).session;
  }

  test.each([['thread-1'], ['caller-thread-1'], ['sign-in-thread-1'], [undefined]])(
    'a signed-in client sending session id %s',
    async (sent) => {
      const writer = await documentsApiWriter(sent, signedIn);
      expect(writer).toBeDefined();
      expect(await documentsApiWriter(sent, signedIn)).toBe(writer);
      expect(uploadWriter(sent, signedIn)).toBe(writer);
    },
  );

  test('a reserved session id from a client without a sign-in records no writer, since its documents API writes carry none that lasts', async () => {
    expect(await documentsApiWriter('caller-thread-1', unsigned)).not.toBe(
      await documentsApiWriter('caller-thread-1', unsigned),
    );
    expect(uploadWriter('caller-thread-1', unsigned)).toBeUndefined();
  });

  test('a client without a sign-in that sends no session id records no writer, since its documents API writes carry a new one each request', async () => {
    expect(await documentsApiWriter(undefined, unsigned)).not.toBe(
      await documentsApiWriter(undefined, unsigned),
    );
    expect(uploadWriter(undefined, unsigned)).toBeUndefined();
  });

  test.each([['bad.id'], ['conn 1']])(
    'a session id the forwarding drops, %s, records no writer, since its documents API writes carry none',
    async (sent) => {
      expect(await documentsApiWriter(sent, signedIn)).toBeUndefined();
      expect(uploadWriter(sent, signedIn)).toBeUndefined();
    },
  );

  test.each([
    ['a signed-in client', signedIn],
    ['a client without a sign-in', unsigned],
  ])(
    '%s that sends a session id without a name records the writer its own documents API request with that header carries',
    (_label, client) => {
      const sent = { [SESSION_ID_HEADER]: 'thread-1' };
      const direct = unnamedConnection({
        request: new Request('https://ok.example/v1/brains/a/documents/content', {
          headers: sent,
        }),
        actor: { actor: { id: principal.id } },
        principal,
        client,
      });
      expect(direct).toBeDefined();
      const caller = brainCaller(principal.id, sent, undefined, client);
      expect(forwardedApiSession(forwardedIdentity(sent), caller, principal, client)).toBe(direct);
    },
  );

  test('a session name the forwarding drops records the writer the documents API gives the unnamed connection', async () => {
    const writer = await documentsApiWriter('thread-1', signedIn, '<>');
    expect(writer).toBeDefined();
    expect(writer).not.toBe(await documentsApiWriter('thread-1', signedIn));
    expect(uploadWriter('thread-1', signedIn, '<>')).toBe(writer);
  });
});

describe('memberAgentAttribution session for a shared /v1 connection ID', () => {
  const member: ResolvedPrincipal = { id: 'principal-member', source: 'test' };
  const otherMember: ResolvedPrincipal = { id: 'principal-other', source: 'test' };
  const signedIn: ResolvedClient = {
    id: 'client-cli',
    signIn: { sessionId: 'sign-in-1', resource: 'https://ok.example/v1' },
  };
  const headers = {
    [SESSION_NAME_HEADER]: 'claude-code',
    [SESSION_ID_HEADER]: 'shell-1',
  };
  const agent = { connectionId: 'shell-1', agentName: 'claude-code' };

  test('keeps two members separate when neither client is identified', () => {
    const first = memberAgentAttribution({ principal: member }, headers, agent);
    const second = memberAgentAttribution({ principal: otherMember }, headers, agent);
    expect(second.session).not.toBe(first.session);
  });

  test.each([
    { case: 'another member', principal: otherMember, client: signedIn },
    { case: 'another client', principal: member, client: { ...signedIn, id: 'client-other' } },
    { case: 'an unidentified client', principal: member },
  ] satisfies { case: string; principal: ResolvedPrincipal; client?: ResolvedClient }[])(
    'gives $case its own session, and the same identity the same session again',
    (other) => {
      const first = memberAgentAttribution({ principal: member, client: signedIn }, headers, agent);
      const second = memberAgentAttribution(other, headers, agent);
      expect(first.session).toMatch(/^api-caller-[\w-]{43}$/);
      expect(second.session).not.toBe(first.session);
      expect(
        memberAgentAttribution({ principal: member, client: signedIn }, headers, agent).session,
      ).toBe(first.session);
      expect(first).toMatchObject({ actor: 'agent-claude-code', onBehalfOf: member.id });
    },
  );
});

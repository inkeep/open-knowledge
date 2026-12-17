import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import {
  CLOUD_DESKTOP,
  clientRuntimeHeaders,
  NATIVE_SIGN_IN_RESOURCE_PATH,
} from '@inkeep/openknowledge-core';
import {
  readFederatedMcpPointer,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import { cloudMcpUrl } from '@inkeep/openknowledge-core/cloud-constants';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { agentIdentityHeaders, toolError } from '@inkeep/openknowledge-server/brain-forwarding';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createAppCloudBrains } from '../../brain/cloud.ts';
import { type AgentEnvironment, resolveAgentIdentity } from '../../brain/identity.ts';
import { DEVICE_ADVICE } from '../../brain/running-product.ts';
import { appSignInAdvice, cliLoginAdvice } from '../../brain/sign-in-advice.ts';
import type { createCliCloudAuth } from '../../commands/cli-auth.ts';
import { readCliCloudPointer } from '../../commands/pointer.ts';
import { createCappedStdioTransport } from '../shared/stdin-message-cap.ts';
import { bridgeStdioToHttpMcp } from './stdio-http-bridge.ts';

type BridgeOptions = NonNullable<Parameters<typeof bridgeStdioToHttpMcp>[1]>;

const LOCAL_PATH_UNAVAILABLE = `This connection passes calls straight to ${CLOUD_DESKTOP.productName} and reads no files from this computer, so a \`path\` upload ran nothing. The local OpenKnowledge MCP that ${CLOUD_DESKTOP.productName} sets up for agents reads \`path\`. Otherwise run \`${DESKTOP_PRODUCTS.cloud.cliCommandName} upload FILE --brain SCOPE/NAME\` from a shell on this computer, send the file with \`op.kind: "create"\` from any shell for a file up to ${formatFileSize(CLOUD_UPLOAD_LIMITS.singlePartMaxSize)}, or use \`op.kind: "request"\` for a page where the user adds it.`;

function localPathRefusal(message: JSONRPCMessage): JSONRPCMessage | undefined {
  if (!('method' in message) || message.method !== 'tools/call' || !('id' in message))
    return undefined;
  const params = message.params as { name?: unknown; arguments?: unknown } | undefined;
  const args = params?.arguments;
  if (params?.name !== 'upload' || typeof args !== 'object' || args === null || !('path' in args))
    return undefined;
  return {
    jsonrpc: '2.0',
    id: message.id,
    result: toolError('local-path-unavailable', LOCAL_PATH_UNAVAILABLE),
  };
}
type HttpTransport = ReturnType<NonNullable<BridgeOptions['createHttpTransport']>>;
type StdioTransport = ReturnType<NonNullable<BridgeOptions['createStdioTransport']>>;

function answeringLocally(
  inner: StdioServerTransport,
  answer: (message: JSONRPCMessage) => JSONRPCMessage | undefined,
): StdioTransport {
  const outer: StdioTransport = {
    onerror: undefined,
    onclose: undefined,
    onmessage: undefined,
    start: () => inner.start(),
    close: () => inner.close(),
    send: (message) => inner.send(message),
  };
  inner.onerror = (error) => outer.onerror?.(error);
  inner.onclose = () => outer.onclose?.();
  inner.onmessage = (message) => {
    const local = answer(message);
    if (local === undefined) outer.onmessage?.(message);
    else void inner.send(local).catch((error: Error) => outer.onerror?.(error));
  };
  return outer;
}

export function authenticatedCloudFetch(
  endpoint: string,
  resource: string,
  credential: () => Promise<{ readonly resource: string; readonly token: string }>,
  send: typeof fetch = fetch,
): typeof fetch {
  const url = new URL(endpoint);
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin !== url.origin || target.pathname !== url.pathname)
      throw new Error('Cloud MCP redirected to an unexpected resource.');
    const signedIn = await credential();
    if (signedIn.resource !== resource)
      throw new Error('Cloud sign-in changed. Restart this agent session.');
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => {
      headers.set(name, value);
    });
    headers.set('authorization', `Bearer ${signedIn.token}`);
    return send(input, { ...init, headers, redirect: 'error' });
  };
}

export async function runCloudMcpBridge(
  resource: string,
  options: {
    home?: string;
    fetch?: typeof fetch;
    stdin?: Readable;
    stdout?: Writable;
    env?: AgentEnvironment;
    cliAuth?: Pick<ReturnType<typeof createCliCloudAuth>, 'token'>;
  } = {},
): Promise<void> {
  const selected = selectedCloudServer();
  if (selected === null) throw new Error(DEVICE_ADVICE);
  if (selected !== undefined && URL.parse(resource)?.origin !== selected)
    throw new Error('Use the server selected by OK_CLOUD_ORIGIN.');
  const home = options.home ?? homedir();
  const signedIn = readFederatedMcpPointer(home) ?? readCliCloudPointer(home);
  if (signedIn?.resource !== resource)
    throw new Error(
      `Cloud sign-in changed. ${appSignInAdvice()} ${cliLoginAdvice()} Restart this agent session afterward.`,
    );
  const url = new URL(resource);
  if (
    url.protocol !== 'https:' ||
    url.pathname !== NATIVE_SIGN_IN_RESOURCE_PATH ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new Error(
      `The saved Cloud MCP resource is invalid. ${appSignInAdvice()} ${cliLoginAdvice()}`,
    );
  const credential = createAppCloudBrains({
    home,
    ...(options.cliAuth === undefined ? {} : { cliAuth: options.cliAuth }),
  }).credential;
  const send = options.fetch ?? fetch;
  const identity = resolveAgentIdentity(options.env ?? process.env, 'mcp');
  const identityHeaders = agentIdentityHeaders({
    ...identity,
    connectionId: identity.connectionId ?? randomUUID(),
  });
  const endpoint = cloudMcpUrl(url.origin);
  const bridge = await bridgeStdioToHttpMcp(endpoint, {
    createStdioTransport: () =>
      answeringLocally(
        createCappedStdioTransport(options.stdin ?? process.stdin, options.stdout, (line) =>
          process.stderr.write(`[mcp-cloud] ${line}\n`),
        ),
        localPathRefusal,
      ),
    createHttpTransport: (url) =>
      new StreamableHTTPClientTransport(url, {
        fetch: authenticatedCloudFetch(endpoint, resource, credential, send),
        requestInit: {
          headers: {
            ...clientRuntimeHeaders(RUNTIME_VERSION),
            ...identityHeaders,
          },
        },
      }) as unknown as HttpTransport,
  });
  const close = (): void => {
    void bridge.close();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

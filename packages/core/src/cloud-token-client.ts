import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { cloudTokenSocketPath } from './cloud-state-paths.ts';
import {
  type CheckedTokenEndpoint,
  CloudTokenEndpointError,
  checkTokenEndpointTrust,
  endpointErrorCode,
} from './cloud-token-endpoint.ts';
import {
  type AgentUploadFoldersResult,
  type AppAccountResult,
  type AppCloudToken,
  type AppUpdateResult,
  CLOUD_TOKEN_CLIENT_TIMEOUT_MS,
  CLOUD_TOKEN_ENDING_ERROR,
  CLOUD_TOKEN_LEGACY_TIMEOUT_MS,
  CLOUD_TOKEN_MAX_FRAME_BYTES,
  type CloudTokenResult,
  isAgentUploadFoldersTooLong,
  isAppTokenError,
  projectAgentUploadFolders,
  projectAppAccount,
  projectAppToken,
  projectAppUpdate,
  readTokenFrame,
  recordOf,
  timeoutBudget,
} from './cloud-token-protocol.ts';
import { AGENT_ASKS_USER } from './constants/agent-advice.ts';

export type {
  AgentUploadFolders,
  AgentUploadFoldersResult,
  AppAccountResult,
  AppCloudToken,
  AppTokenResult,
  AppUpdateReport,
  AppUpdateResult,
  CloudTokenResult,
} from './cloud-token-protocol.ts';
export { CLOUD_TOKEN_PROVIDER_TIMEOUT_MS } from './cloud-token-protocol.ts';

type Exchange =
  | { readonly kind: 'reply'; readonly reply: unknown }
  | { readonly kind: Exclude<CloudTokenResult['kind'], 'token'> | 'ending' };

function exchange(home: string, frame: object, timeoutMs: number | undefined): Promise<Exchange> {
  const budgetMs = timeoutBudget(timeoutMs ?? CLOUD_TOKEN_CLIENT_TIMEOUT_MS);
  const path = cloudTokenSocketPath(home);
  let endpoint: CheckedTokenEndpoint;
  try {
    endpoint = checkTokenEndpointTrust(home, path);
  } catch (error) {
    const code = endpointErrorCode(error);
    if (code === 'ENOENT') return Promise.resolve({ kind: 'no-app' });
    if (error instanceof CloudTokenEndpointError)
      return Promise.resolve({ kind: code === 'EACCES' ? 'permission-denied' : 'unavailable' });
    return Promise.resolve({
      kind: code === 'EACCES' || code === 'EPERM' ? 'blocked' : 'unavailable',
    });
  }
  const request = `${JSON.stringify(endpoint.ask(frame))}\n`;
  if (Buffer.byteLength(request) > CLOUD_TOKEN_MAX_FRAME_BYTES)
    return Promise.resolve({ kind: 'bad-request' });
  return new Promise((resolve) => {
    const socket = connect(path);
    let settled = false;
    let connected = false;
    const timer = setTimeout(() => done({ kind: 'timeout' }), budgetMs);
    let cleanupFrame = () => {};
    const done = (result: Exchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupFrame();
      socket.off('connect', onConnect);
      socket.destroy();
      resolve(result);
    };
    const onConnect = () => {
      connected = true;
      socket.write(request);
    };
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EACCES' || error.code === 'EPERM') done({ kind: 'blocked' });
      else if (!connected && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))
        done({ kind: 'no-app' });
      else done({ kind: 'unavailable' });
    });
    socket.once('connect', onConnect);
    cleanupFrame = readTokenFrame(socket, (frame) => {
      if (frame.kind === 'ended') return done({ kind: 'unavailable' });
      if (frame.kind === 'malformed') return done({ kind: 'invalid-response' });
      let reply: unknown;
      try {
        reply = JSON.parse(frame.text);
      } catch {
        return done({ kind: 'invalid-response' });
      }
      const verdict = endpoint.judge(reply);
      if (verdict !== 'trusted') return done({ kind: verdict });
      if (recordOf(reply) && reply.error === CLOUD_TOKEN_ENDING_ERROR)
        return done({ kind: 'ending' });
      if (recordOf(reply) && isAppTokenError(reply.error)) return done({ kind: reply.error });
      done({ kind: 'reply', reply });
    });
  });
}

export const CLOUD_SIGN_IN_FILE_ENV = 'OK_CLOUD_SIGN_IN_FILE';
export const CLOUD_SIGN_IN_FILE_RETRY_MS = 30_000;
export const LOOPBACK_VIA_SANDBOX_PROXY_ENV = 'OK_LOOPBACK_VIA_SANDBOX_PROXY';
export const LOOPBACK_VIA_SANDBOX_PROXY_MODES = { claude: '1', codex: 'codex' } as const;

export function someErrorCause(error: unknown, matches: (cause: Error) => boolean): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (matches(current)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isSandboxBlockedError(error: unknown): boolean {
  return someErrorCause(error, (cause) => {
    const code = (cause as NodeJS.ErrnoException).code;
    return (
      code === 'EPERM' || code === 'EACCES' || cause.message.startsWith('Proxy response (403) ')
    );
  });
}

export function readCloudSignInFile(
  path: string,
  resource: string,
  now: number = Date.now(),
): AppCloudToken | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return undefined;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!recordOf(parsed) || parsed.resource !== resource) return undefined;
    const token = projectAppToken(parsed);
    return token && token.expiresAt > now ? token : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function requestCloudTokenResult(
  home: string,
  resource: string,
  options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<CloudTokenResult> {
  const signInFile = (options.env ?? process.env)[CLOUD_SIGN_IN_FILE_ENV];
  const fromFile = signInFile ? readCloudSignInFile(signInFile, resource) : undefined;
  if (fromFile) return { kind: 'token', ...fromFile };
  const result = await exchange(home, { resource }, options.timeoutMs);
  if (result.kind !== 'reply') return { kind: result.kind === 'ending' ? 'no-app' : result.kind };
  const token = projectAppToken(result.reply);
  return token ? { kind: 'token', ...token } : { kind: 'invalid-response' };
}

export async function requestAppAccount(
  home: string,
  resource: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<AppAccountResult> {
  const result = await exchange(home, { account: { resource } }, options.timeoutMs);
  if (result.kind !== 'reply') return { kind: result.kind === 'ending' ? 'no-app' : result.kind };
  const account = projectAppAccount(recordOf(result.reply) ? result.reply.account : undefined);
  return account ? { kind: 'account', ...account } : { kind: 'invalid-response' };
}

export async function requestAppUpdate(
  home: string,
  install: boolean,
  options: { readonly timeoutMs?: number } = {},
): Promise<AppUpdateResult> {
  const result = await exchange(home, { update: { install } }, options.timeoutMs);
  if (result.kind !== 'reply') return result;
  const report = projectAppUpdate(recordOf(result.reply) ? result.reply.update : undefined);
  return report ? { kind: 'update', report } : { kind: 'invalid-response' };
}

export async function requestAgentUploadFolders(
  home: string,
  resource: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<AgentUploadFoldersResult> {
  const result = await exchange(home, { agentUploadFolders: { resource } }, options.timeoutMs);
  if (result.kind !== 'reply') return { kind: result.kind === 'ending' ? 'no-app' : result.kind };
  const answer = recordOf(result.reply) ? result.reply.agentUploadFolders : undefined;
  if (isAgentUploadFoldersTooLong(answer)) return { kind: 'too-long' };
  const folders = projectAgentUploadFolders(answer);
  return folders ? { kind: 'folders', ...folders } : { kind: 'invalid-response' };
}

export async function requestCloudToken(
  home: string,
  resource: string,
  timeoutMs = CLOUD_TOKEN_LEGACY_TIMEOUT_MS,
): Promise<AppCloudToken | undefined> {
  const result = await requestCloudTokenResult(home, resource, { timeoutMs });
  return result.kind === 'token' ? { token: result.token, expiresAt: result.expiresAt } : undefined;
}

export async function rejectCloudToken(
  home: string,
  resource: string,
  rejectedAccessToken: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<boolean> {
  const result = await exchange(
    home,
    { action: 'reject', resource, token: rejectedAccessToken },
    options.timeoutMs,
  );
  return result.kind === 'reply' && recordOf(result.reply) && result.reply.ok === true;
}

export function blockedAppConnectionMessage(outcome: 'ran' | 'sent'): string {
  const remedy =
    outcome === 'ran'
      ? "Allow this command to run outside the agent's sandbox, then retry."
      : 'If this process runs in a sandbox, allow it to reach the app.';
  return `The connection to the OpenKnowledge app was denied (permission denied), so nothing ${outcome === 'ran' ? 'ran' : 'was sent'}. An agent sandbox that blocks local connections is the usual cause; you are still signed in. ${remedy}`;
}

export function unsafeSignInSocketCause(): string {
  return process.platform === 'win32'
    ? 'failed its safety check: it did not prove that it runs under your Windows account, which an earlier version of the app cannot do'
    : 'failed its safety check: the socket or a folder above it is not private to you (wrong owner or permissions, or a link)';
}

function unsafeSignInSocketRefusal(fate: string): string {
  const remedy =
    process.platform === 'win32'
      ? `Use Check for Updates in the app to update it, then try again; if this still appears, report it to OpenKnowledge with the error code cloud-token-permission-denied. ${AGENT_ASKS_USER}`
      : 'Report this to OpenKnowledge with the error code cloud-token-permission-denied.';
  return `The OpenKnowledge app's sign-in socket ${unsafeSignInSocketCause()}. ${fate} ${remedy}`;
}

export function unsafeSignInSocketMessage(outcome: 'ran' | 'sent'): string {
  const unused =
    process.platform === 'win32' ? 'Its answer was not used, so' : 'It was not used and';
  return unsafeSignInSocketRefusal(`${unused} nothing ${outcome === 'ran' ? 'ran' : 'was sent'}.`);
}

export function unsafeSignInSocketUpdateMessage(): string {
  if (process.platform !== 'win32') return unsafeSignInSocketMessage('ran');
  return unsafeSignInSocketRefusal(
    'Its answer was not used, though an earlier version of the app may already have acted on the request.',
  );
}

import type { Socket } from 'node:net';
import { isAbsolute } from 'node:path';

export interface AppCloudToken {
  readonly token: string;
  readonly expiresAt: number;
  readonly accountId?: string;
}

export const CLOUD_TOKEN_PROVIDER_TIMEOUT_MS = 65_000;
export const CLOUD_TOKEN_SERVER_TIMEOUT_MS = 67_000;
export const CLOUD_TOKEN_CLIENT_TIMEOUT_MS = 70_000;
export const CLOUD_TOKEN_LEGACY_TIMEOUT_MS = 2_000;
export const CLOUD_TOKEN_MAX_FRAME_BYTES = 4096;
export const CLOUD_TOKEN_ENDING_ERROR = 'ending';

export type AppTokenError =
  | 'signed-out'
  | 'renewal-failed'
  | 'timeout'
  | 'unavailable'
  | 'bad-request';
export type AppTokenResult =
  | { readonly kind: 'token'; readonly token: AppCloudToken }
  | { readonly kind: AppTokenError };
export type CloudTokenResult =
  | ({ readonly kind: 'token' } & AppCloudToken)
  | {
      readonly kind:
        | AppTokenError
        | 'no-app'
        | 'permission-denied'
        | 'blocked'
        | 'invalid-response';
    };

type AppUpdateAction = 'up-to-date' | 'available' | 'ready' | 'installing' | 'failed';
export interface AppUpdateReport {
  readonly current: string;
  readonly available: string | null;
  readonly action: AppUpdateAction;
  readonly channel: string;
  readonly message?: string;
  readonly appClosed?: true;
}
export type AppUpdateResult =
  | { readonly kind: 'update'; readonly report: AppUpdateReport }
  | { readonly kind: Exclude<CloudTokenResult['kind'], 'token'> | 'ending' };

export interface AppAccount {
  readonly email: string | null;
}

export type AppAccountAnswer =
  | ({ readonly kind: 'account' } & AppAccount)
  | { readonly kind: AppTokenError };

export type AppAccountResult =
  | ({ readonly kind: 'account' } & AppAccount)
  | { readonly kind: Exclude<CloudTokenResult['kind'], 'token'> };

export function projectAppAccount(value: unknown): AppAccount | undefined {
  if (!recordOf(value) || (value.email !== null && typeof value.email !== 'string'))
    return undefined;
  return { email: value.email };
}

export interface AgentUploadFolders {
  readonly synced: readonly string[];
  readonly uploads: string;
}

export type AgentUploadFoldersResult =
  | ({ readonly kind: 'folders' } & AgentUploadFolders)
  | { readonly kind: 'too-long' }
  | { readonly kind: Exclude<CloudTokenResult['kind'], 'token'> };

export function agentUploadFoldersReply(folders: AgentUploadFolders) {
  return { agentUploadFolders: { synced: folders.synced, uploads: folders.uploads } };
}

export const AGENT_UPLOAD_FOLDERS_TOO_LONG = { agentUploadFolders: { tooLong: true } } as const;

export function agentUploadFoldersFit(folders: AgentUploadFolders): boolean {
  const frame = `${JSON.stringify(agentUploadFoldersReply(folders))}\n`;
  return Buffer.byteLength(frame) <= CLOUD_TOKEN_MAX_FRAME_BYTES;
}

export function isAgentUploadFoldersTooLong(value: unknown): boolean {
  return recordOf(value) && value.tooLong === true;
}

export function projectAgentUploadFolders(value: unknown): AgentUploadFolders | undefined {
  if (!recordOf(value) || !Array.isArray(value.synced)) return undefined;
  const { uploads } = value;
  if (typeof uploads !== 'string' || !isAbsolute(uploads)) return undefined;
  const synced: string[] = [];
  for (const folder of value.synced) {
    if (typeof folder !== 'string' || !isAbsolute(folder)) return undefined;
    synced.push(folder);
  }
  return { synced, uploads };
}

const APP_UPDATE_ACTIONS: ReadonlySet<unknown> = new Set([
  'up-to-date',
  'available',
  'ready',
  'installing',
  'failed',
]);

export function projectAppUpdate(value: unknown): AppUpdateReport | undefined {
  if (
    !recordOf(value) ||
    typeof value.current !== 'string' ||
    (value.available !== null && typeof value.available !== 'string') ||
    !APP_UPDATE_ACTIONS.has(value.action) ||
    typeof value.channel !== 'string' ||
    (value.message !== undefined && typeof value.message !== 'string')
  )
    return undefined;
  return {
    current: value.current,
    available: value.available,
    action: value.action as AppUpdateAction,
    channel: value.channel,
    ...(value.message === undefined ? {} : { message: value.message }),
    ...(value.appClosed === true ? { appClosed: true } : {}),
  };
}

export function recordOf(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isAppTokenError(value: unknown): value is AppTokenError {
  return (
    value === 'signed-out' ||
    value === 'renewal-failed' ||
    value === 'timeout' ||
    value === 'unavailable' ||
    value === 'bad-request'
  );
}

export function projectAppToken(value: unknown): AppCloudToken | undefined {
  if (
    !recordOf(value) ||
    typeof value.token !== 'string' ||
    value.token.length === 0 ||
    typeof value.expiresAt !== 'number' ||
    !Number.isFinite(value.expiresAt)
  )
    return undefined;
  const { accountId } = value;
  return typeof accountId === 'string' && accountId.length > 0
    ? { token: value.token, expiresAt: value.expiresAt, accountId }
    : { token: value.token, expiresAt: value.expiresAt };
}

type TokenFrame =
  | { readonly kind: 'frame'; readonly text: string }
  | { readonly kind: 'ended' }
  | { readonly kind: 'malformed' };

const ENDED: TokenFrame = { kind: 'ended' };
const MALFORMED: TokenFrame = { kind: 'malformed' };

export function readTokenFrame(socket: Socket, onFrame: (frame: TokenFrame) => void): () => void {
  let bytes = 0;
  const chunks: Buffer[] = [];
  let finished = false;
  const cleanup = () => {
    socket.off('data', data);
    socket.off('end', ended);
    socket.off('close', ended);
  };
  const finish = (frame: TokenFrame) => {
    if (finished) return;
    finished = true;
    cleanup();
    onFrame(frame);
  };
  const ended = () => finish(bytes === 0 ? ENDED : MALFORMED);
  const data = (chunk: Buffer) => {
    const newline = chunk.indexOf(10);
    const consumed = newline < 0 ? chunk.length : newline + 1;
    bytes += consumed;
    if (bytes > CLOUD_TOKEN_MAX_FRAME_BYTES) return finish(MALFORMED);
    chunks.push(newline < 0 ? chunk : chunk.subarray(0, newline));
    if (newline < 0) return;
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      return finish(MALFORMED);
    }
    finish({ kind: 'frame', text });
  };
  socket.on('data', data);
  socket.once('end', ended);
  socket.once('close', ended);
  return cleanup;
}

export function timeoutBudget(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647)
    throw new Error('Invalid Cloud token timeout budget.');
  return value;
}

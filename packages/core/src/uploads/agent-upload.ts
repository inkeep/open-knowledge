import { cloudAssetContentType, emptyCloudAssetExt } from '../asset-type.ts';
import { hashedPlacement } from '../schemas/api/upload-state.ts';
import {
  type InProcessUploadRequest,
  type UploadPartDescriptor,
  UploadRequestIdSchema,
  type UploadState,
} from '../schemas/api/uploads.ts';
import { sha256Hex } from './digest.ts';

const UPLOAD_REQUEST_HASH_KEY = 'upload-request';
export const UPLOAD_REQUEST_HASH_PREFIX = `#${UPLOAD_REQUEST_HASH_KEY}=`;
const UPLOAD_REQUEST_CLIENT_MAX_LENGTH = 80;
const UPLOAD_REQUEST_FIELD_MAX_LENGTH = 1024;

export interface UploadRequestPage {
  readonly requestId: string;
  readonly name?: string;
  readonly folder?: string;
  readonly client?: string;
}

export function uploadRequestPageHash(page: UploadRequestPage): string {
  const params = new URLSearchParams({ [UPLOAD_REQUEST_HASH_KEY]: page.requestId });
  if (page.folder !== undefined) params.set('folder', page.folder);
  if (page.name !== undefined) params.set('name', page.name);
  if (page.client !== undefined) params.set('client', page.client);
  return `#${params.toString()}`;
}

export function isUploadRequestPageHash(hash: string): boolean {
  return hash.startsWith(UPLOAD_REQUEST_HASH_PREFIX);
}

function pageField(params: URLSearchParams, key: string, maxLength: number): string | undefined {
  const value = params.get(key)?.trim().slice(0, maxLength);
  return value ? value : undefined;
}

export function parseUploadRequestPageHash(hash: string): UploadRequestPage | undefined {
  if (!isUploadRequestPageHash(hash)) return undefined;
  const params = new URLSearchParams(hash.slice(1));
  const requestId = UploadRequestIdSchema.safeParse(params.get(UPLOAD_REQUEST_HASH_KEY));
  if (!requestId.success) return undefined;
  const folder = pageField(params, 'folder', UPLOAD_REQUEST_FIELD_MAX_LENGTH);
  const name = pageField(params, 'name', UPLOAD_REQUEST_FIELD_MAX_LENGTH);
  const client = pageField(params, 'client', UPLOAD_REQUEST_CLIENT_MAX_LENGTH);
  return {
    requestId: requestId.data,
    ...(folder === undefined ? {} : { folder }),
    ...(name === undefined ? {} : { name }),
    ...(client === undefined ? {} : { client }),
  };
}

const AGENT_UPLOAD_KEY_GENERATIONS = 8;

export function agentUploadKeyGenerations(key: string): readonly string[] {
  return Array.from({ length: AGENT_UPLOAD_KEY_GENERATIONS }, (_, index) =>
    index === 0 ? key : `${key}#${index + 1}`,
  );
}

export type AgentUploadReplayStep = 'next' | 'resume' | 'complete';

export function agentUploadReplayStep(
  state: UploadState | 'not-found' | (string & {}),
): AgentUploadReplayStep {
  switch (state) {
    case 'uploading':
      return 'resume';
    case 'complete':
      return 'complete';
    default:
      return 'next';
  }
}

type AgentUploadTarget = Pick<
  InProcessUploadRequest,
  'name' | 'sha256' | 'folder' | 'parentDocName' | 'placement'
>;

export async function agentUploadIdempotencyKey(target: AgentUploadTarget): Promise<string> {
  const identity = JSON.stringify([
    target.name,
    target.sha256 ?? null,
    target.folder ?? null,
    target.parentDocName ?? null,
    target.placement === undefined ? null : hashedPlacement(target.placement),
  ]);
  return `agent-${await sha256Hex(new TextEncoder().encode(identity))}`;
}

export function declaredUploadContentType(name: string): string {
  const ext = emptyCloudAssetExt(name);
  return ext === undefined ? 'application/octet-stream' : cloudAssetContentType(ext);
}

function shellQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function powershellQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function partFile(descriptors: readonly UploadPartDescriptor[], index: number): string {
  return descriptors.length === 1 ? 'FILE' : `FILE.part${index + 1}`;
}

export function uploadPartCommands(descriptors: readonly UploadPartDescriptor[]): {
  readonly curl: string[];
  readonly powershell: string[];
} {
  return {
    curl: descriptors.map((descriptor, index) =>
      [
        'curl --fail-with-body -sS',
        `-X ${descriptor.method}`,
        `-T ${shellQuoted(partFile(descriptors, index))}`,
        ...Object.entries(descriptor.headers).map(
          ([name, value]) => `-H ${shellQuoted(`${name}: ${value}`)}`,
        ),
        shellQuoted(descriptor.url),
      ].join(' '),
    ),
    powershell: descriptors.map((descriptor, index) => {
      const headers = Object.entries(descriptor.headers)
        .map(([name, value]) => `${powershellQuoted(name)} = ${powershellQuoted(value)}`)
        .join('; ');
      return [
        'Invoke-WebRequest -UseBasicParsing',
        `-Method ${descriptor.method}`,
        `-Uri ${powershellQuoted(descriptor.url)}`,
        `-Headers @{ ${headers} }`,
        `-InFile ${powershellQuoted(partFile(descriptors, index))}`,
      ].join(' ');
    }),
  };
}

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openKnowledgeUserHomeDir } from './constants/openknowledge-user-home.ts';

const SOCKET_PATH_MAX_BYTES = 103;
const SHARED_SOCKET_ROOT = '/tmp';

export function cloudStateRoot(home: string): string {
  return openKnowledgeUserHomeDir(home);
}

export function cloudAgentsRoot(home: string): string {
  return join(cloudStateRoot(home), 'agents');
}

export function cloudFederatedMcpPointerPath(home: string): string {
  return join(cloudStateRoot(home), 'federated-mcp.json');
}

export function cloudTokenKeyPath(home: string): string {
  return join(cloudStateRoot(home), 'run', 'cloud-token.key');
}

export function cloudTokenSocketPath(home: string, platform = process.platform): string {
  const id = createHash('sha256').update(cloudStateRoot(home)).digest('hex').slice(0, 16);
  if (platform === 'win32') return `\\\\.\\pipe\\openknowledge-cloud-token-${id}`;
  const preferred = join(cloudStateRoot(home), 'run', 'cloud-token.sock');
  if (Buffer.byteLength(preferred) <= SOCKET_PATH_MAX_BYTES) return preferred;
  return join(SHARED_SOCKET_ROOT, `openknowledge-${id}`, 'cloud-token.sock');
}

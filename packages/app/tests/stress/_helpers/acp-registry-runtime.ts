import { ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';

export const ACP_REGISTRY_RUNTIME_DIRECTORY = '.openknowledge/agents';

const CACHE_PATH = `${ACP_REGISTRY_RUNTIME_DIRECTORY}/acp-registry-cache.json`;

export function isAcpRegistryCachePath(path: string): boolean {
  return path.replace(ATOMIC_TEMP_PATH_RE, '') === CACHE_PATH;
}

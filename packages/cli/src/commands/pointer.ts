import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type FederatedMcpPointer,
  namesRetiredSignInService,
  openKnowledgeUserHomeDir,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  currentDesktopProduct,
  type DesktopProduct,
} from '@inkeep/openknowledge-core/constants/product';
import { z } from 'zod';

const pointerSchema = z.object({ resource: z.url(), issuer: z.url(), keyringService: z.string() });

export function cliCloudStateDirectory(home: string): string {
  return join(openKnowledgeUserHomeDir(home), 'cloud-cli');
}

const KEYRING_SERVICE = 'openknowledge-standalone-cli';

const RETIRED_KEYRING_SERVICE = 'open-knowledge-standalone-cli';

function stateDirectoryId(stateDirectory: string): string {
  return createHash('sha256').update(stateDirectory).digest('hex').slice(0, 16);
}

export function cliCloudKeyringService(home: string): string {
  return `${KEYRING_SERVICE}-${stateDirectoryId(cliCloudStateDirectory(home))}`;
}

export function retiredCliCloudKeyringServices(
  home: string,
  product: Pick<DesktopProduct, 'retiredUserHomeDirNames'> = currentDesktopProduct(),
): readonly string[] {
  return product.retiredUserHomeDirNames.map(
    (retiredHome) =>
      `${RETIRED_KEYRING_SERVICE}-${stateDirectoryId(join(home, retiredHome, 'cloud-cli'))}`,
  );
}

export function cliCloudPointerPath(home: string): string {
  return join(cliCloudStateDirectory(home), 'account.json');
}

export function readCliCloudPointer(
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): FederatedMcpPointer | undefined {
  const selected = selectedCloudServer(env);
  if (selected === null) return undefined;
  try {
    const pointer = pointerSchema.parse(
      JSON.parse(readFileSync(cliCloudPointerPath(home), 'utf8')),
    );
    if (selected !== undefined && new URL(pointer.resource).origin !== selected) return undefined;
    return namesRetiredSignInService(pointer) ? undefined : pointer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function peekCliCloudPointer(
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): FederatedMcpPointer | undefined {
  try {
    return readCliCloudPointer(home, env);
  } catch {
    return undefined;
  }
}

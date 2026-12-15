import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS } from '../constants/product.ts';

const SOCKET_PATH_MAX_BYTES = 103;

const RETIRED_HOME_NAMES: ReadonlySet<string> = new Set(
  Object.values(DESKTOP_PRODUCTS).flatMap(({ retiredUserHomeDirNames }) => retiredUserHomeDirNames),
);

export {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
} from '../constants/cloud.ts';

export interface BackgroundHostPaths {
  readonly home: string;
  readonly stateRoot: string;
  readonly runDir: string;
  readonly discoveryPath: string;
  readonly ownerLockPath: string;
  readonly tokenPath: string;
  readonly controlSocketPath: string;
  readonly clientInfoPath: string;
  readonly launchRequestPath: string;
  readonly dataDir: string;
  readonly logPath: string;
}

function linkedStateRoot(root: string): string | undefined {
  try {
    if (!lstatSync(root).isSymbolicLink()) return undefined;
    const target = realpathSync(root);
    return basename(target) === basename(root) ? target : undefined;
  } catch {
    return undefined;
  }
}

export function backgroundHostPaths(
  product: { readonly userHomeDirName: string },
  callerHome: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): BackgroundHostPaths {
  const linked = linkedStateRoot(join(callerHome, product.userHomeDirName));
  const home = linked === undefined ? callerHome : dirname(linked);
  const stateRoot = linked ?? join(home, product.userHomeDirName);
  const runDir = join(stateRoot, 'run');
  const id = createHash('sha256').update(stateRoot).digest('hex').slice(0, 16);
  const prefix = RETIRED_HOME_NAMES.has(basename(stateRoot)) ? 'open-knowledge' : 'openknowledge';
  const preferredSocket = join(runDir, 'host.sock');
  const controlSocketPath =
    platform === 'win32'
      ? `\\\\.\\pipe\\${prefix}-host-${id}`
      : Buffer.byteLength(preferredSocket) <= SOCKET_PATH_MAX_BYTES
        ? preferredSocket
        : join('/tmp', `${prefix}-${id}`, 'host.sock');
  return {
    home,
    stateRoot,
    runDir,
    discoveryPath: join(runDir, 'gateway.lock'),
    ownerLockPath: join(runDir, 'gateway.owner.lock'),
    tokenPath: join(runDir, 'gateway.token'),
    controlSocketPath,
    clientInfoPath: join(runDir, 'client-info.json'),
    launchRequestPath: join(runDir, 'launch-request.json'),
    dataDir: join(stateRoot, 'background'),
    logPath: join(stateRoot, 'logs', 'background-host.log'),
  };
}

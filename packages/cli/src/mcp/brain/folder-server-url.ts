import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { currentDesktopProduct, DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { folderServerLaunch } from '../../commands/server-process.ts';
import { type ResolveMcpHttpUrlOptions, resolveMcpHttpUrl } from '../shared/server-url.ts';

type StartServer = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export function resolveFolderServerUrl(
  options: Omit<ResolveMcpHttpUrlOptions, 'spawn'>,
  startServer: StartServer = spawn,
) {
  const launch = folderServerLaunch(options.projectDir);
  const start: StartServer = (command, args, spawnOptions) =>
    startServer(command, [...args, launch.argument], { ...spawnOptions, cwd: launch.cwd });
  return resolveMcpHttpUrl({ ...options, spawn: start as typeof spawn }).catch((error: unknown) => {
    const product = currentDesktopProduct();
    if (product !== DESKTOP_PRODUCTS.cloud || !(error instanceof Error)) throw error;
    throw new Error(
      error.message.replace(
        `Run \`${product.cliCommandName} start\` in the target brain`,
        `Open ${product.productName}`,
      ),
      { cause: error },
    );
  });
}

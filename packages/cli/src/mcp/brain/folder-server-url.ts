import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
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
  return resolveMcpHttpUrl({ ...options, spawn: start as typeof spawn });
}

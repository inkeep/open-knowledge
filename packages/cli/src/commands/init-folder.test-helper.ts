import { type SpawnSyncReturns, spawnSync } from 'node:child_process';

const BRAIN_FOLDER_SOURCE = new URL('./brain-folder-location.ts', import.meta.url).href;

const SET_UP_BRAIN_FOLDER_SCRIPT = `const { setUpBrainFolder } = await import(${JSON.stringify(BRAIN_FOLDER_SOURCE)});
const setup = await setUpBrainFolder(process.cwd());
if (setup.kind !== 'ready') {
  process.stderr.write(JSON.stringify(setup));
  process.exitCode = 1;
}`;

export function initFolderInChild(
  folder: string,
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): SpawnSyncReturns<string> {
  return spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', SET_UP_BRAIN_FOLDER_SCRIPT],
    {
      cwd: folder,
      encoding: 'utf8',
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    },
  );
}

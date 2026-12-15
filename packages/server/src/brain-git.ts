import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { gitExecutable } from './git-preflight.ts';

const execFileAsync = promisify(execFile);

const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

export async function readBrainGit(
  brainDir: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync(
    gitExecutable(),
    [...args],
    withHiddenWindowsConsole({
      cwd: brainDir,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
    }),
  );
  return stdout;
}

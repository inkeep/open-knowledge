import { randomUUID } from 'node:crypto';
import { mkdir, readlink, rename, symlink, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';

export async function ensureAgentCliBinDir(
  agentsDir: string,
  command: string,
  commandName: string,
): Promise<string> {
  if (process.platform === 'win32') return dirname(command);
  const binDir = join(agentsDir, 'bin');
  const link = join(binDir, commandName);
  if ((await readlink(link).catch(() => null)) === command) return binDir;
  await mkdir(binDir, { recursive: true, mode: cloudStateDirectoryMode(binDir) });
  const staged = `${link}.${randomUUID()}.tmp`;
  await symlink(command, staged);
  await rename(staged, link).catch(async (error: unknown) => {
    await unlink(staged).catch(() => {});
    throw error;
  });
  return binDir;
}

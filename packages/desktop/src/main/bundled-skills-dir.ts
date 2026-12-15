import { join } from 'node:path';

export function pinBundledSkillsDir(
  resourcesPath: string,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isPackaged) return;
  env.OK_BUNDLED_SKILLS_DIR = join(resourcesPath, 'cli', 'dist', 'assets', 'skills');
}

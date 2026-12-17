import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function replaceBundleDir(
  sourceDir: string,
  skillPath: string,
  renderSkillMd: (text: string) => string = (text) => text,
): 'written' | 'overwritten' {
  const targetDir = dirname(skillPath);
  const action = existsSync(skillPath) ? 'overwritten' : 'written';
  if (action === 'written' && existsSync(targetDir)) {
    throw new Error(
      `Refusing to replace ${targetDir}: it exists but holds no SKILL.md, so it is not a bundle OpenKnowledge wrote. Move it aside and try again.`,
    );
  }
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(dirname(targetDir), { recursive: true });
  try {
    copyBundleContents(sourceDir, targetDir);
    const skillMd = join(targetDir, basename(skillPath));
    writeFileSync(
      skillMd,
      renderSkillMd(readFileSync(join(sourceDir, basename(skillPath)), 'utf8')),
    );
  } catch (error) {
    rmSync(targetDir, { recursive: true, force: true });
    throw error;
  }
  return action;
}

function copyBundleContents(sourceDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyBundleContents(source, target);
    } else {
      copyFileSync(source, target);
    }
  }
}

import { join, mkdirSync, writeFileSync } from './path-install.test-helper.ts';

export interface MacAppBundle {
  executablePath: string;
  launcher(name: string): string;
}

export function macAppBundle(
  parent: string,
  appName: string,
  launchers: readonly string[],
): MacAppBundle {
  const contents = join(parent, `${appName}.app`, 'Contents');
  const launcherDir = join(contents, 'Resources', 'cli', 'bin');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(launcherDir, { recursive: true });
  for (const name of launchers) writeFileSync(join(launcherDir, name), '#!/bin/sh\nexit 0\n');
  return {
    executablePath: join(contents, 'MacOS', appName),
    launcher: (name) => join(launcherDir, name),
  };
}

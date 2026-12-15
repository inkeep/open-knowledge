import { describe, expect, test } from 'vitest';
import { resolveDetachedSpawnArgs } from '../../src/main/resolve-detached-spawn-args.ts';

function innermostAppContainer(pathLike: string): string | null {
  const segments = pathLike.split('/');
  for (let i = segments.length - 1; i >= 0; i--) {
    if (
      segments[i]?.endsWith('.app') &&
      segments[i + 1] === 'Contents' &&
      segments[i + 2] === 'MacOS'
    ) {
      return segments.slice(0, i + 1).join('/');
    }
  }
  return null;
}

describe('detached-server spawn: macOS Dock visibility regression guard', () => {
  test('runtime pin — resolveDetachedSpawnArgs() returns a structurally safe shape on darwin packaged', () => {
    const parentAppPath = '/Applications/OpenKnowledge.app';
    const parentExecPath = `${parentAppPath}/Contents/MacOS/OpenKnowledge`;
    const bundleCliMjsPath = `${parentAppPath}/Contents/Resources/app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs`;
    const reactShellDistDir = `${parentAppPath}/Contents/Resources/app`;

    const result = resolveDetachedSpawnArgs({
      platform: 'darwin',
      isPackaged: true,
      parentExecPath,
      bundleCliMjsPath,
      reactShellDistDir,
      contentDir: '/tmp/some-project',
      spawnErrorLogFd: 5,
      env: { PATH: '/usr/bin' },
    });

    const fileApp = innermostAppContainer(result.file);
    const fileTriggersParentAppLaunch = fileApp === parentAppPath;

    const argv0 = (result.opts as { argv0?: string }).argv0;
    const argv0HasSafeOverride =
      typeof argv0 === 'string' && innermostAppContainer(argv0) !== parentAppPath;

    const ok = !fileTriggersParentAppLaunch || argv0HasSafeOverride;

    expect(
      ok,
      `\n[dock-visibility] resolveDetachedSpawnArgs returned a spawn shape that triggers\n` +
        `LaunchServices on darwin packaged builds:\n` +
        `  file:        ${result.file}\n` +
        `  opts.argv0:  ${argv0 ?? '(unset)'}\n` +
        `  innermost .app of file:   ${fileApp ?? '(none — file is outside any .app)'}\n` +
        `  innermost .app of argv0:  ${typeof argv0 === 'string' ? innermostAppContainer(argv0) : '(no argv0)'}\n\n` +
        `Either the file MUST resolve to a binary outside ${parentAppPath}/Contents/MacOS/\n` +
        `(non-.app Node host or a separate helper .app bundle), or opts.argv0 MUST override\n` +
        `to a path outside the parent .app's MacOS directory.\n`,
    ).toBe(true);
  });
});

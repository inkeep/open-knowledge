import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import { getLogger } from '../logger.ts';
import { createLoginShellPathProvider } from './login-shell-path.ts';

for (const shell of ['/bin/csh', '/bin/tcsh']) {
  test.skipIf(process.platform === 'win32' || !existsSync(shell))(
    `ACP captures the rc and login PATH entries from ${shell}`,
    async ({ onTestFinished }) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-acp-csh-startup-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const env = { HOME: home, SHELL: shell, PATH: '/usr/bin:/bin', TERM: 'dumb' };
      const original = { ...process.env };
      const replaceEnvironment = (next: NodeJS.ProcessEnv): void => {
        for (const key of Object.keys(process.env)) delete process.env[key];
        Object.assign(process.env, next);
      };
      onTestFinished(() => replaceEnvironment(original));
      replaceEnvironment(env);
      mkdirSync(join(home, 'rc-bin'));
      mkdirSync(join(home, 'login-bin'));
      writeFileSync(join(home, '.cshrc'), 'set path = ( "$HOME/rc-bin" $path )\n');
      writeFileSync(join(home, '.login'), 'set path = ( "$HOME/login-bin" $path )\n');
      const path = await createLoginShellPathProvider({
        shell,
        log: getLogger('acp-csh-startup'),
      })();
      expect(path?.split(delimiter)).toEqual(
        expect.arrayContaining([join(home, 'rc-bin'), join(home, 'login-bin')]),
      );
    },
  );
}

import { join } from 'node:path';
import { testHomeEnvironment } from '../../../../../test-support/test-home-environment.test-helper.ts';
import { initFolderInChild } from '../../../../cli/src/commands/init-folder.test-helper.ts';
import { APP_PACKAGE_ROOT } from './seed-key.ts';
import { workerServerHome } from './worker-server-command.ts';

export const PRODUCTION_SHELL_ENV = 'OK_TEST_PRODUCTION_SHELL';

const CLI_ENTRY = join(APP_PACKAGE_ROOT, '../cli/dist/cli.mjs');

export interface ProductionShellLaunch {
  mode: 'production';
  command: string;
  args: readonly string[];
}

export function productionShellLaunch(port: number): ProductionShellLaunch {
  return {
    mode: 'production',
    command: process.execPath,
    args: [
      CLI_ENTRY,
      'start',
      '--port',
      String(port),
      '--no-open-browser',
      '--mode',
      'browser',
      '--react-shell-dist-dir',
      join(APP_PACKAGE_ROOT, 'dist'),
      '--idle-shutdown',
      'off',
    ],
  };
}

export function initProductionShellContent(contentDir: string): void {
  const initialized = initFolderInChild(contentDir, {
    env: testHomeEnvironment({ home: workerServerHome(contentDir), environment: process.env }),
  });
  if (initialized.status !== 0) {
    throw new Error(`production-shell brain setup failed: ${initialized.stderr}`);
  }
}

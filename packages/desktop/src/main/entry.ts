import { existsSync, readFileSync } from 'node:fs';
import { readDesktopBuild, readOssServeBuild } from '@inkeep/openknowledge-core/server';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { app, protocol } from 'electron';
import { DESKTOP_VARIANT, UPDATE_ELIGIBILITY } from '../shared/desktop-variant.ts';
import { startWithCloudServer } from './cloud-server-at-start.ts';
import {
  parseDesktopUninstallResultArgs,
  UNINSTALL_PROGRESS_ARG,
  UNINSTALL_RESULT_ARG,
} from './desktop-uninstall-result.ts';
import { applyUnpackagedDevChannel } from './dev-channel.ts';
import { restrictDiagnosticDestinations } from './diagnostic-destinations.ts';
import { isExecutableFileSync } from './executable-file.ts';
import { clearAmbientCapsBeforeBoot } from './linux-ambient-caps.ts';
import { initializeLocalDesktopDev, initializeOssCheckout } from './local-dev.ts';
import { registerPrivilegedSchemes } from './privileged-schemes.ts';

restrictDiagnosticDestinations(process.env, app.isPackaged, DESKTOP_VARIANT.name);

const localDevRefusal =
  (!app.isPackaged && DESKTOP_VARIANT.name === 'oss'
    ? initializeOssCheckout(app, __dirname)
    : undefined) ?? initializeLocalDesktopDev(app, DESKTOP_VARIANT.name);

excludeWorkingDirectoryFromProgramLookup();
clearAmbientCapsBeforeBoot({
  platform: process.platform,
  uid: process.getuid?.() ?? -1,
  env: process.env,
  readProcStatus: () => readFileSync('/proc/self/status', 'utf8'),
  exists: existsSync,
  isExecutable: (path) => isExecutableFileSync(path),
  execPath: process.execPath,
  argv: process.argv,
  execve: process.execve?.bind(process),
});

registerPrivilegedSchemes(protocol);

if (localDevRefusal !== undefined) {
  process.stderr.write(`${localDevRefusal}\n`);
  app.exit(1);
} else if (
  process.argv.includes(UNINSTALL_RESULT_ARG) ||
  process.argv.includes(UNINSTALL_PROGRESS_ARG)
) {
  const options = parseDesktopUninstallResultArgs(process.argv);
  if (options === null) {
    process.stderr.write(
      'Invalid uninstall handoff arguments: expected an absolute profile, a supported locale, and one progress or result mode.\n',
    );
    app.exit(1);
  } else {
    for (const path of ['appData', 'userData', 'sessionData', 'logs', 'crashDumps'] as const) {
      app.setPath(path, options.profile);
    }
    const { runDesktopUninstallResultWindow } = await import(
      './desktop-uninstall-result-window.ts'
    );
    void runDesktopUninstallResultWindow(options);
  }
} else {
  applyUnpackagedDevChannel(process.env, app.isPackaged, DESKTOP_VARIANT.name);
  await startApp();
}

async function startApp(): Promise<void> {
  const { configuredCloudOrigin } = await import('./cloud/agent-sign-in.ts');
  const { flushDesktopLogger, getLogger } = await import('./desktop-logger.ts');
  if (DESKTOP_VARIANT.name === 'oss') {
    const build = app.isPackaged
      ? readDesktopBuild(process.resourcesPath, 'oss')
      : readOssServeBuild(__dirname);
    if (
      build.updates !== UPDATE_ELIGIBILITY ||
      (build.embeddedOrigin ?? undefined) !== configuredCloudOrigin({})
    )
      throw new Error(
        'The desktop build does not match this installation. Rebuild OpenKnowledge-OSS.',
      );
  }
  await startWithCloudServer({
    variant: DESKTOP_VARIANT.name,
    configuredOrigin: () => process.env.OK_CLOUD_ORIGIN?.trim() || configuredCloudOrigin(),
    refuse: (message) => {
      getLogger('startup').error({ event: 'startup.no-cloud-server' }, message);
      flushDesktopLogger();
      process.stderr.write(`${message}\n`);
      app.exit(1);
    },
    start: async () => {
      const { settleRetiredHomesBeforeStart } = await import('./retired-homes-at-start.ts');
      if (await settleRetiredHomesBeforeStart()) await import('./index.ts');
    },
  });
}

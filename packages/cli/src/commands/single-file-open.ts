import { DEFAULT_SERVER_HOST, documentLinkHash } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainFileAdmission,
  type BrainFileExclusion,
  judgeBrainFile,
} from '@inkeep/openknowledge-local-brain/brain-file-admission';
import {
  type PrepareSingleFileOpenOptions,
  prepareSingleFileOpen,
  SingleFileBrainOverrideError,
  SingleFileNotAFileError,
  SingleFileNotFoundError,
  SingleFileNotMarkdownError,
  type SingleFileOpenPlan,
} from '@inkeep/openknowledge-server';
import { folderDiagnosticsAtStart } from '../settings-at-start.ts';
import {
  type OpenTargetOptions,
  type OpenTargetOutcome,
  openTargetFailureMessage,
  openTarget as openTargetReal,
} from '../utils/open-target.ts';
import { printableCause } from './command-error.ts';
import {
  createRealDetectDeps,
  type DesktopAppTarget,
  type DetectResult,
  desktopAppTarget,
  detectDesktop,
} from './desktop-dispatch.ts';
import { createRealOpenDeps, runOpen } from './open.ts';
import { removeUnusedSessionDir } from './start.ts';

const EPHEMERAL_IDLE_SHUTDOWN_MS = 10 * 60 * 1000;

export interface SingleFileOpenDeps {
  prepare: (filePath: string, options?: PrepareSingleFileOpenOptions) => SingleFileOpenPlan;
  judgeBrainFile: (brainFolder: string, file: string) => Promise<BrainFileAdmission>;
  detectDesktopApp: () => DesktopAppTarget | null;
  openTarget: (
    target: string,
    options?: Pick<OpenTargetOptions, 'desktopBundlePath'>,
  ) => Promise<OpenTargetOutcome>;
  runBrainOpen: (path: DocumentPath, brainRoot: string) => Promise<number>;
  runBrowserOpen: (plan: Extract<SingleFileOpenPlan, { mode: 'ephemeral' }>) => Promise<void>;
  log: (message: string) => void;
  error: (message: string) => void;
}

export function createRealSingleFileOpenDeps(
  detect: () => DetectResult = () => detectDesktop(createRealDetectDeps()),
): SingleFileOpenDeps {
  return {
    prepare: prepareSingleFileOpen,
    judgeBrainFile,
    detectDesktopApp: () => desktopAppTarget(detect()),
    openTarget: openTargetReal,
    runBrainOpen: (path, brainRoot) => runOpen(path, { brain: brainRoot }, createRealOpenDeps()),
    runBrowserOpen: (plan) => runSingleFileBrowserOpen(plan),
    log: (message) => process.stdout.write(`${message}\n`),
    error: (message) => process.stderr.write(`${message}\n`),
  };
}

function leftOutMessage(brainFolder: string, by: BrainFileExclusion): string {
  const leftOut = `The brain in ${brainFolder} leaves this file out, so OpenKnowledge cannot open it.`;
  return by === 'built-in'
    ? `${leftOut} OpenKnowledge's own rules skip this file or a folder it is in, and no Git ignore rule can bring it back.`
    : `${leftOut} A Git ignore rule matches this file or a folder it is in.`;
}

export interface SingleFileOpenOptions {
  brainRoot?: string;
}

export async function runSingleFileOpen(
  filePath: string,
  deps: SingleFileOpenDeps,
  options: SingleFileOpenOptions = {},
): Promise<number> {
  let plan: SingleFileOpenPlan;
  try {
    plan = deps.prepare(filePath, { projectRoot: options.brainRoot });
  } catch (err) {
    if (
      err instanceof SingleFileNotFoundError ||
      err instanceof SingleFileNotAFileError ||
      err instanceof SingleFileNotMarkdownError ||
      err instanceof SingleFileBrainOverrideError
    ) {
      deps.error(err.message);
      return 1;
    }
    throw err;
  }

  if (plan.mode === 'project') {
    const admission = await deps.judgeBrainFile(plan.projectRoot, plan.canonicalFilePath);
    if (admission.kind === 'ignored') {
      deps.error(leftOutMessage(plan.projectRoot, admission.by));
      return 1;
    }
    if (admission.kind === 'undecided') {
      deps.error(
        `Could not check whether the brain in ${plan.projectRoot} leaves ${plan.canonicalFilePath} out (${printableCause(admission.cause)}), so OpenKnowledge is opening it anyway.`,
      );
    }
    return await deps.runBrainOpen(plan.path, plan.projectRoot);
  }

  const desktopApp = deps.detectDesktopApp();
  if (desktopApp) {
    const deepLink = `${desktopApp.protocolScheme}://open?file=${encodeURIComponent(plan.canonicalFilePath)}`;
    const outcome = await deps.openTarget(deepLink, { desktopBundlePath: desktopApp.bundlePath });
    if (!outcome.ok) {
      deps.error(
        `Could not open the OpenKnowledge desktop app: ${openTargetFailureMessage(outcome)}.`,
      );
      return 1;
    }
    deps.log(`Opening ${plan.singleDocRelPath} in the OpenKnowledge desktop app.`);
    return 0;
  }

  await deps.runBrowserOpen(plan);
  return 0;
}

async function runSingleFileBrowserOpen(
  plan: Extract<SingleFileOpenPlan, { mode: 'ephemeral' }>,
): Promise<void> {
  const { createEphemeralBrainDir } = await import('@inkeep/openknowledge-server');
  const { bootStartServer, resolveBundledReactShellDir } = await import('./start.ts');
  const { openBrowser } = await import('../utils/open-browser.ts');

  const reactShellDistDir = resolveBundledReactShellDir();
  if (!reactShellDistDir) {
    process.stderr.write(
      'OpenKnowledge UI assets were not found. Reinstall @inkeep/openknowledge, or run `pnpm run build` at the OpenKnowledge repository root.\n',
    );
    process.exit(1);
  }

  const brainDir = createEphemeralBrainDir(plan.contentDir);

  let tornDown = false;
  let booted: Awaited<ReturnType<typeof bootStartServer>> | undefined;
  const stderrLog = {
    warn: (_fields: Record<string, unknown>, message: string): void => {
      process.stderr.write(`${message}\n`);
    },
  };
  const teardown = async (signal?: NodeJS.Signals): Promise<void> => {
    if (tornDown) return;
    tornDown = true;
    if (booted === undefined) {
      await removeUnusedSessionDir(brainDir, { log: stderrLog });
      return;
    }
    try {
      await booted.destroy('external-signal', { signal });
    } catch (err) {
      process.stderr.write(
        `[single-file] closing the session failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    void teardown(signal).then(() => process.exit(0));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    booted = await bootStartServer({
      ...folderDiagnosticsAtStart(),
      cwd: brainDir,
      host: DEFAULT_SERVER_HOST,
      port: 0,
      brainDir,
      ownsBrainDir: true,
      singleFile: plan.canonicalFilePath,
      reactShellDistDir,
      idleThresholdMs: EPHEMERAL_IDLE_SHUTDOWN_MS,
    });
  } catch (err) {
    await teardown();
    process.stderr.write(
      `Failed to open ${plan.singleDocRelPath}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  const url = `http://${DEFAULT_SERVER_HOST}:${booted.port}/${documentLinkHash(plan.path)}`;
  const headless = process.env.OK_SINGLE_FILE_NO_OPEN === '1';
  if (headless) {
    process.stdout.write(`Serving ${plan.singleDocRelPath} (headless) at: ${url}\n`);
  } else {
    process.stdout.write(`Opening ${plan.singleDocRelPath} in your browser: ${url}\n`);
    process.stdout.write('Press Ctrl-C to close the session.\n');
    openBrowser(url);
  }

  await new Promise<never>(() => {});
}

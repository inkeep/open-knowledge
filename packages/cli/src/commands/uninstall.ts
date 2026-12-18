import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  currentDesktopProduct,
  currentSetUpCommand,
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  desktopWindowsExecutableName,
  desktopWindowsInstallDirNames,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core';
import {
  EARLIER_LOCAL_PROJECTS_FOLDER,
  LOCAL_BRAIN_BACKUPS_FOLDER,
  LOCAL_BRAINS_FOLDER,
} from '@inkeep/openknowledge-core/brain-discovery';
import { type DesktopOwner, desktopOwner } from '@inkeep/openknowledge-core/constants/product';
import {
  brainDirOfLockDir,
  findEnclosingBrainRoot,
  inspectBrainForCleanup,
  withHiddenWindowsConsole,
} from '@inkeep/openknowledge-server';
import {
  isValidLockPid,
  lockFilePath,
  toProcessLockMetadata,
} from '@inkeep/openknowledge-server/cli-support';
import checkbox from '@inquirer/checkbox';
import { Command, Option } from 'commander';
import { removalAppName } from '../brain/running-product.ts';
import { PACKAGE_VERSION } from '../constants.ts';
import { desktopUserDataDir, readDesktopRecentBrains } from '../integrations/desktop-state.ts';
import { readPathInstallMarker } from '../integrations/path-shim.ts';
import { NPM_PACKAGE, NPM_PACKAGES } from '../npm-package.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { accent, dim, error as errorColor, info, success, warning } from '../ui/colors.ts';
import { confirmDestructive } from '../ui/confirm.ts';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { type DiscoverLockDirsOptions, discoverLockDirs } from '../utils/process-scan.ts';
import { desktopProductsVisibleTo, runningDesktopProduct } from './desktop-dispatch.ts';
import { addRetiredOption } from './previous-option-names.ts';
import {
  buildUninstallPlan,
  describeAttachedClients,
  folderCleanupOps,
  type RemovalOp,
  type RunRemovalDeps,
  runRemoval,
  sharedHomeEntriesList,
} from './removal-plan.ts';
import {
  formatRemovalOutcome,
  formatRemovalPlan,
  removalOutcomeToJson,
  removalPlanToJson,
} from './removal-render.ts';
import { promptUninstallFeedback, type UninstallFeedbackPromptDeps } from './uninstall-feedback.ts';

export interface InstallMethod {
  method: 'app' | 'npm-global' | 'npx';
  label: string;
  instruction: string;
}

export function detectInstallMethods(
  home: string,
  argv1: string | undefined,
  runNpmLs: (args: string[]) => string | null = defaultNpmLs,
  exists: (path: string) => boolean = existsSync,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    execPath?: string;
    queryPackageDatabase?: (command: string, args: string[]) => string | null;
    npxCleanup?: boolean;
  } = {},
): InstallMethod[] {
  const methods: InstallMethod[] = [];
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const channel = runningDesktopProduct(env, opts.execPath ?? process.execPath);
  const desktopProducts = desktopProductsVisibleTo(channel).map((name) => DESKTOP_PRODUCTS[name]);

  if (platform === 'darwin') {
    for (const product of desktopProducts) {
      for (const applicationsDir of ['/Applications', join(home, 'Applications')]) {
        const app = join(applicationsDir, `${product.productName}.app`);
        if (exists(app)) {
          methods.push({
            method: 'app',
            label: `${product.productName} (${app})`,
            instruction: `Move ${app} to the Trash (or: rm -rf "${app}")`,
          });
        }
      }
    }
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      for (const product of desktopProducts) {
        for (const dirName of desktopWindowsInstallDirNames(product)) {
          const exe = join(
            localAppData,
            'Programs',
            dirName,
            desktopWindowsExecutableName(product),
          );
          if (exists(exe)) {
            methods.push({
              method: 'app',
              label: `${product.productName} (${exe})`,
              instruction: `Uninstall from Windows Settings → Apps → Installed apps → ${product.productName}`,
            });
            break;
          }
        }
      }
    }
  } else if (platform === 'linux') {
    const query = opts.queryPackageDatabase ?? defaultRunCommand;
    for (const product of desktopProducts) {
      const installDir = `/opt/${product.productName}`;
      const executable = join(installDir, product.linuxExecutableName);
      if (exists(executable)) {
        const { deb: debPackageName, rpm: rpmPackageName } = product.linuxPackageNames;
        const owner = linuxPackageOwner(executable, query);
        methods.push({
          method: 'app',
          label: `${product.productName} (${installDir})`,
          instruction: `Remove with your package manager: ${
            owner === null
              ? `sudo apt remove ${debPackageName} (Debian/Ubuntu), ${rpmRemoveCommands(rpmPackageName)}`
              : owner.format === 'deb'
                ? `sudo apt remove ${owner.name}`
                : rpmRemoveCommands(owner.name)
          }`,
        });
      }
    }
  }

  if (channel === 'oss') return methods;
  const npmOut = runNpmLs(['ls', '-g', '--depth=0', ...NPM_PACKAGES]);
  for (const name of NPM_PACKAGES) {
    if (!npmOut?.includes(`${name}@`)) continue;
    methods.push({
      method: 'npm-global',
      label: 'npm global install',
      instruction: `npm uninstall -g ${name}`,
    });
  }

  if (argv1 && /[/\\]_npx[/\\][0-9a-f]{16}[/\\]node_modules[/\\]/.test(argv1)) {
    methods.push({
      method: 'npx',
      label: 'npx (ephemeral)',
      instruction:
        opts.npxCleanup === false
          ? 'Nothing to uninstall: npx runs it from its cache.'
          : `Nothing to uninstall: npx runs it from its cache. To delete that copy with npm 11.2.0 or later, run \`npm cache npx ls\` with the same \`--cache\` setting you ran npx with, then \`npm cache npx rm <key>\` for the key that lists ${NPM_PACKAGE}.`,
    });
  }

  return methods;
}

function defaultRunCommand(command: string, args: string[]): string | null {
  try {
    return execFileSync(
      command,
      args,
      withHiddenWindowsConsole({
        encoding: 'utf-8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return null;
  }
}

function rpmRemoveCommands(name: string): string {
  return `sudo dnf remove ${name} (Fedora/RHEL) or sudo zypper remove ${name} (openSUSE)`;
}

function linuxPackageOwner(
  path: string,
  query: (command: string, args: string[]) => string | null,
): { format: 'deb' | 'rpm'; name: string } | null {
  const debName = query('dpkg-query', ['-S', path])
    ?.split('\n')[0]
    ?.split(':')[0]
    ?.split(',')[0]
    ?.trim();
  if (debName && /^[a-z0-9][a-z0-9.+-]*$/.test(debName)) return { format: 'deb', name: debName };
  const rpmName = query('rpm', ['-qf', '--queryformat', '%{NAME}\n', path])?.split('\n')[0]?.trim();
  if (rpmName && /^[A-Za-z0-9._+-]+$/.test(rpmName)) return { format: 'rpm', name: rpmName };
  return null;
}

function defaultNpmLs(args: string[]): string | null {
  return defaultRunCommand('npm', args);
}

const CALLOUT_RULE = '━'.repeat(64);

type CleanupState = 'finished' | 'failed' | 'background-process-may-run';

function formatInstallInstructions(
  methods: InstallMethod[],
  product: DesktopProduct,
  platform: NodeJS.Platform,
  cleanup: CleanupState,
): string {
  const appName = removalAppName(product);
  const heading = {
    finished: `  One more step — remove the ${appName} app itself`,
    failed: `  Cleanup isn't finished. Keep ${appName} installed until \`${product.cliCommandName} uninstall\` succeeds, then remove the app:`,
    'background-process-may-run': `  Keep ${appName} installed until its background process has ended and \`${product.cliCommandName} uninstall\` has run again, then remove the app:`,
  } satisfies Record<CleanupState, string>;
  const lines: string[] = [
    warning(CALLOUT_RULE),
    accent(heading[cleanup]),
    dim(`  (${appName} can't delete its own running binary — do this by hand.)`),
    '',
  ];
  if (methods.length === 0 && product === DESKTOP_PRODUCTS.oss) {
    const instruction =
      platform === 'win32'
        ? `uninstall ${appName} from Settings → Apps → Installed apps, or delete your unpacked build`
        : platform === 'linux'
          ? `remove the ${product.linuxPackageNames.deb} package with your package manager (apt / dnf), or delete your unpacked build`
          : `Move /Applications/${appName}.app (or your unpacked ${appName} build) to the Trash`;
    lines.push(`    ${info(appName)} — ${instruction}`);
  } else if (methods.length === 0) {
    const appFallback =
      platform === 'win32'
        ? 'uninstall from Settings → Apps → Installed apps → OpenKnowledge'
        : platform === 'linux'
          ? 'remove the openknowledge package with your package manager (apt / dnf)'
          : 'move /Applications/OpenKnowledge.app to the Trash';
    lines.push(dim('  Install method not detected. If you installed it, remove it via:'));
    lines.push(`    ${info('OpenKnowledge Desktop')} — ${appFallback}`);
    lines.push(`    ${info('npm global')} — npm uninstall -g ${NPM_PACKAGES.join(' ')}`);
    lines.push(`    ${info('npx')} — nothing to remove (runs from a temporary cache)`);
  } else {
    for (const m of methods) {
      lines.push(`  ${info(m.label)}`);
      lines.push(`    ${m.instruction}`);
    }
  }
  lines.push(warning(CALLOUT_RULE));
  return lines.join('\n');
}

interface BrainCandidate {
  path: string;
  running: boolean;
  current: boolean;
}

function inspectionFailure(inspection: { path: string; code: string }): string {
  return `Could not inspect ${escapeDisplayPath(inspection.path)} (${inspection.code}). Check the folder path and permissions, then try again.`;
}

function isCleanupCandidate(dir: string, home: string): boolean {
  const inspection = inspectBrainForCleanup(dir, home);
  if (inspection.kind === 'unreadable') {
    process.stderr.write(`${warning(inspectionFailure(inspection))}\n`);
  }
  return inspection.kind === 'eligible';
}

export interface ResolveRecentBrainsInput {
  home: string;
  platform: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  cwd: string;
  lockDirs: string[];
  yes?: boolean;
  allBrains?: boolean;
  dryRun?: boolean;
  isTTY?: boolean;
  promptFn?: (candidates: BrainCandidate[]) => Promise<string[]>;
  readRecents?: (userDataDir: string) => Array<{ path: string }>;
  findRoot?: typeof findEnclosingBrainRoot;
}

export async function resolveRecentBrains(input: ResolveRecentBrainsInput): Promise<string[]> {
  const findRoot = input.findRoot ?? findEnclosingBrainRoot;
  const readRecents = input.readRecents ?? readDesktopRecentBrains;

  const currentRoot = findRoot(input.cwd)?.rootPath ?? null;
  const userDataDir = desktopUserDataDir({
    home: input.home,
    platformName: input.platform,
    env: input.env,
  });

  const recentPaths = new Set<string>();
  for (const p of readRecents(userDataDir)) recentPaths.add(resolve(p.path));
  const runningRoots = new Set(input.lockDirs.map(brainDirOfLockDir));
  for (const r of runningRoots) recentPaths.add(r);
  if (currentRoot) recentPaths.delete(currentRoot);

  const candidates: BrainCandidate[] = [];
  if (currentRoot && isCleanupCandidate(currentRoot, input.home)) {
    candidates.push({ path: currentRoot, running: runningRoots.has(currentRoot), current: true });
  }
  for (const p of recentPaths) {
    if (!isCleanupCandidate(p, input.home)) continue;
    candidates.push({ path: p, running: runningRoots.has(p), current: false });
  }
  if (candidates.length === 0) return [];

  if (input.allBrains) return candidates.map((c) => c.path);
  if (input.yes) return [];
  if (input.dryRun) return [];
  const tty = input.isTTY ?? process.stdout.isTTY;
  if (!tty) return [];
  const prompt = input.promptFn ?? defaultBrainCheckbox;
  return prompt(candidates);
}

async function defaultBrainCheckbox(candidates: BrainCandidate[]): Promise<string[]> {
  return checkbox({
    message:
      `Also remove ${removalAppName(currentDesktopProduct())} from these brains? (Space to toggle, none selected by default)\n` +
      '  This stops the server and removes this edition’s brain ID for each selected folder. Other editions keep their IDs.\n' +
      `  Cleanup removes ${OPENKNOWLEDGE_DIR}/ unless it holds another edition’s ID. It also removes editor MCP entries and pre-upgrade history (.git/ok/).\n` +
      `  Your Markdown notes are kept. To set up a folder again, run \`${currentSetUpCommand()}\` there.\n`,
    required: false,
    theme: { icon: { checked: '[x]', unchecked: '[ ]' } },
    choices: candidates.map((c) => ({
      name: `${c.path}${c.current ? '  (current)' : ''}${c.running ? '  (running — will be stopped)' : ''}`,
      value: c.path,
      checked: false,
    })),
  });
}

interface UninstallDeps {
  discoverLockDirs?: (options?: DiscoverLockDirsOptions) => Promise<string[]>;
  resolveRecentBrains?: typeof resolveRecentBrains;
  detectInstallMethods?: typeof detectInstallMethods;
  runRemovalDeps?: RunRemovalDeps;
  feedback?: Pick<UninstallFeedbackPromptDeps, 'collect' | 'submit'>;
  probeClients?: (lockDir: string) => Promise<number | null>;
}

export interface UninstallOptions {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  host?: string;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
  purgeContent?: boolean;
  brainPaths?: readonly string[];
  allBrains?: boolean;
  isTTY?: boolean;
  isStdinTTY?: boolean;
  argv1?: string;
  execPath?: string;
  confirmStream?: NodeJS.ReadableStream;
  deps?: UninstallDeps;
}

export interface UninstallResult {
  status: 'dry-run' | 'cancelled' | 'done' | 'failed';
  message: string;
  exitCode: number;
  runFeedbackAfterReport?: () => Promise<void>;
}

function urlSchemeNote({ protocolScheme }: DesktopProduct): string {
  return dim(
    `The ${protocolScheme}:// URL scheme deregisters itself once the app is removed — no action needed.`,
  );
}

function lockOwnedByOtherChannel(lockDir: string, selfOwner: DesktopOwner): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockFilePath(lockDir, 'server'), 'utf-8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || !isValidLockPid((parsed as { pid?: unknown }).pid))
    return false;
  const holder = toProcessLockMetadata(parsed as { pid: number }).channel;
  return typeof holder === 'string' && holder.length > 0 && holder !== selfOwner;
}

export async function runUninstall(opts: UninstallOptions = {}): Promise<UninstallResult> {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execPath = opts.execPath ?? process.execPath;
  const selfChannel = runningDesktopProduct(env, execPath);
  const selfOwner = desktopOwner(selfChannel);
  const product = DESKTOP_PRODUCTS[selfChannel];
  const appName = removalAppName(product);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const host = opts.host ?? 'github.com';
  const purgeContent = opts.purgeContent ?? false;

  const discoverLocks = opts.deps?.discoverLockDirs ?? discoverLockDirs;
  const resolveRecents = opts.deps?.resolveRecentBrains ?? resolveRecentBrains;
  const detectInstall = opts.deps?.detectInstallMethods ?? detectInstallMethods;

  const explicitRoots = new Set<string>();
  const refusals: RemovalOp[] = [];
  for (const path of opts.brainPaths ?? []) {
    const root = resolve(cwd, path);
    const inspection = path.trim()
      ? inspectBrainForCleanup(root, home)
      : { kind: 'invalid' as const };
    if (inspection.kind === 'eligible') {
      explicitRoots.add(root);
      continue;
    }
    const folderPath = path.trim() ? root : '(empty path)';
    refusals.push({
      kind: 'refuse-folder',
      group: 'Invalid folder selection',
      folderPath,
      requiresStoppedServers: [],
      label:
        inspection.kind === 'unreadable'
          ? inspectionFailure(inspection)
          : inspection.kind === 'home'
            ? 'Refusing to clean your home directory.'
            : `No ${appName} brain found at ${escapeDisplayPath(folderPath)}.`,
    });
  }
  const partial = refusals.length > 0;
  if (partial && !explicitRoots.size) {
    const message = `${refusals.map((op) => op.label).join(' ')} Global cleanup skipped.`;
    return {
      status: 'failed',
      exitCode: 64,
      message: opts.json ? JSON.stringify({ type: 'error', message }) : errorColor(message),
    };
  }
  const discoveredLocks = partial ? [] : await discoverLocks({ home });
  const lockDirs = discoveredLocks.filter(
    (lockDir) => !lockOwnedByOtherChannel(lockDir, selfOwner),
  );
  const marker = readPathInstallMarker(home, undefined, platform, env);
  const selectedBrainRoots = explicitRoots.size
    ? [...explicitRoots]
    : await resolveRecents({
        home,
        platform,
        env,
        cwd,
        lockDirs,
        yes: opts.yes,
        allBrains: opts.allBrains,
        dryRun: opts.dryRun,
        isTTY: opts.isTTY,
      });

  const plan = partial
    ? { ops: [...refusals, ...selectedBrainRoots.flatMap((root) => folderCleanupOps(root, home))] }
    : buildUninstallPlan({
        home,
        platform,
        channel: selfChannel,
        env,
        host,
        lockDirs,
        markers: marker === null ? [] : [marker],
        selectedBrainRoots,
        purgeContent,
      });

  const attached = await describeAttachedClients(plan, opts.deps?.probeClients);
  const attachedBlock =
    attached.length > 0 ? `\n\n${attached.map((l) => warning(l)).join('\n')}` : '';

  const fallbackNote = dim(
    'Folder cleanup only applies to folders you select, name with --brain-path or include with --all-brains.',
  );
  const binaryBlock = (cleanup: CleanupState = 'finished'): string =>
    formatInstallInstructions(
      detectInstall(home, opts.argv1 ?? process.argv[1], undefined, undefined, {
        platform,
        env,
        execPath,
        npxCleanup: cleanup === 'finished',
      }),
      product,
      platform,
      cleanup,
    );

  if (opts.dryRun) {
    const body = opts.json
      ? JSON.stringify(removalPlanToJson(plan, attached), null, 2)
      : [
          accent('Would remove (dry-run — no changes made):'),
          '',
          `${formatRemovalPlan(plan)}${attachedBlock}`,
          '',
          fallbackNote,
          '',
          partial
            ? warning('Global cleanup skipped because a selected folder is invalid.')
            : binaryBlock(),
        ].join('\n');
    return { status: 'dry-run', message: body, exitCode: partial ? 64 : 0 };
  }

  if (opts.json && !opts.yes) {
    return {
      status: 'failed',
      message: `${errorColor('Error:')} --json requires --yes (or --dry-run) so there is no interactive prompt.`,
      exitCode: 1,
    };
  }

  if (!opts.yes) {
    const tty = opts.isTTY ?? process.stdout.isTTY;
    if (!tty) {
      return {
        status: 'cancelled',
        message: `${errorColor('Aborted:')} refusing to uninstall non-interactively without --yes.`,
        exitCode: 1,
      };
    }
    const heading = partial
      ? 'Only valid folders will be cleaned. Global cleanup will be skipped.'
      : `This will remove ${appName} from your machine:`;
    process.stderr.write(
      `${accent(heading)}\n\n${formatRemovalPlan(plan)}${attachedBlock}\n\n${warning('This cannot be undone.')}\n\n`,
    );
    const confirmed = await confirmDestructive(
      `${accent('Remove all of the above?')} ${dim('[y/N] ')}`,
      opts.confirmStream,
    );
    if (!confirmed) {
      return { status: 'cancelled', message: dim('Cancelled. Nothing was removed.'), exitCode: 0 };
    }
  }

  if (!opts.json)
    process.stderr.write(
      dim(
        `Removing ${appName}. If its background process is running, stopping it first can take up to a minute.\n`,
      ),
    );
  const outcome = await runRemoval(plan, {
    env: opts.env ?? (opts.home === undefined ? process.env : {}),
    selfChannel,
    ...opts.deps?.runRemovalDeps,
  });

  const cleanup: CleanupState =
    outcome.failed.length > 0
      ? 'failed'
      : outcome.results.some(
            (result) => result.op.kind === 'stop-background-host' && result.status === 'skipped',
          )
        ? 'background-process-may-run'
        : 'finished';
  const runFeedbackAfterReport =
    cleanup === 'finished'
      ? async (): Promise<void> => {
          await promptUninstallFeedback({
            stdinIsTTY: opts.isStdinTTY,
            stdoutIsTTY: opts.isTTY,
            yes: opts.yes,
            json: opts.json,
            appVersion: PACKAGE_VERSION,
            platform,
            ...opts.deps?.feedback,
          });
        }
      : undefined;

  const parts = [
    opts.json
      ? JSON.stringify(removalOutcomeToJson(outcome, attached), null, 2)
      : formatRemovalOutcome(outcome),
  ];
  if (!opts.json) {
    parts.push('', fallbackNote, urlSchemeNote(product));
    if (cleanup === 'finished') {
      parts.push('', success(`${appName}'s files have been removed from this machine.`));
    }
    parts.push('', binaryBlock(cleanup));
  }

  return {
    status: outcome.failed.length > 0 ? 'failed' : 'done',
    message: parts.join('\n'),
    exitCode: outcome.failed.length > 0 ? 1 : 0,
    runFeedbackAfterReport,
  };
}

export function uninstallCommand(product: DesktopProduct = DESKTOP_PRODUCTS.stable): Command {
  const command = addOutputFormatOptions(
    new Command('uninstall'),
    'Emit a machine-readable plan/outcome (requires --yes or --dry-run)',
  )
    .description(
      product === DESKTOP_PRODUCTS.oss
        ? `Remove ${product.productName} from your machine. This clears credentials, PATH entries, editor MCP configs, skill bundles and app data. Keeps your Markdown files. By default, keeps SQLite brains in ~/${product.userHomeDirName}/${LOCAL_BRAINS_FOLDER}, backups in ~/${product.userHomeDirName}/${LOCAL_BRAIN_BACKUPS_FOLDER}, authored skills and pending folder sync data. Prints instructions to remove the app or unpacked build.`
        : `Remove OpenKnowledge from your machine. This clears credentials, PATH entries, editor MCP configs, skill bundles and app data. Clears app state in ~/${DESKTOP_PRODUCTS.stable.userHomeDirName} (~/${DESKTOP_PRODUCTS.beta.userHomeDirName} on Beta, ~/${DESKTOP_PRODUCTS.cloud.userHomeDirName} on Cloud). Keeps your markdown files. By default, keeps SQLite brains in ~/${OPENKNOWLEDGE_DIR}/${LOCAL_BRAINS_FOLDER} (or ~/${OPENKNOWLEDGE_DIR}/${EARLIER_LOCAL_PROJECTS_FOLDER} from earlier versions), backups in ~/${OPENKNOWLEDGE_DIR}/${LOCAL_BRAIN_BACKUPS_FOLDER} and your authored skills in ~/${OPENKNOWLEDGE_DIR}/skills. Beta and Cloud remove their own brain databases but keep ~/${DESKTOP_PRODUCTS.beta.userHomeDirName}/${LOCAL_BRAIN_BACKUPS_FOLDER} or ~/${DESKTOP_PRODUCTS.cloud.userHomeDirName}/${LOCAL_BRAIN_BACKUPS_FOLDER} unless you pass --purge-content. Uninstall always keeps ${sharedHomeEntriesList(true)}, shared by every channel. Prints instructions to remove the app. The CLI stays installed.`,
    )
    .option(
      '-y, --yes',
      'Skip confirmation. Without --brain-path or --all-brains, only clean up the global installation.',
    )
    .option('--dry-run', 'Print the removal plan and exit without changing anything')
    .option(
      '--purge-content',
      `Also remove this channel's own SQLite brains and backups and the user-authored skills in ~/${OPENKNOWLEDGE_DIR}/skills (shared by every channel). Stable's SQLite brains and backups in ~/${OPENKNOWLEDGE_DIR} are removed only when purging Stable. Still keeps ${sharedHomeEntriesList(true)}, shared by every channel`,
    )
    .addOption(
      new Option(
        '--brain-path <path>',
        'Also clean up this folder, keeping other editions’ brain IDs. Repeat for each folder.',
      )
        .argParser((path: string, paths: string[] = []) => [...paths, path])
        .conflicts('allBrains'),
    )
    .option(
      '--all-brains',
      'Also clean up the current folder and each recent or running brain folder',
    )
    .action(
      async (
        options: OutputFormatOptions & {
          yes?: boolean;
          dryRun?: boolean;
          purgeContent?: boolean;
          allBrains?: boolean;
          brainPath?: string[];
        },
      ) => {
        const result = await runUninstall({
          yes: options.yes,
          dryRun: options.dryRun,
          json: outputFormat(options) === 'json',
          purgeContent: options.purgeContent,
          allBrains: options.allBrains === true,
          brainPaths: options.brainPath,
        });
        process.stdout.write(`${result.message}\n`);
        await result.runFeedbackAfterReport?.();
        if (result.exitCode !== 0) process.exitCode = result.exitCode;
      },
    );
  return addRetiredOption(command, 'all-projects', 'all-brains');
}

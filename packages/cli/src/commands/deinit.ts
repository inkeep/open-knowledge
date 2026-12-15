import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  CLI_NAME,
  currentCliCommandName,
  currentSetUpCommand,
  OK_USER_HOME_AUTH_FILE,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { isHomeDir } from '@inkeep/openknowledge-server';
import { Command } from 'commander';
import { getInvocationCwd } from '../brain-anchor.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { accent, dim, error as errorColor, warning } from '../ui/colors.ts';
import { confirmDestructive } from '../ui/confirm.ts';
import {
  buildDeinitPlan,
  describeAttachedClients,
  type RunRemovalDeps,
  runRemoval,
} from './removal-plan.ts';
import {
  type FolderDatabasesJson,
  formatRemovalOutcome,
  formatRemovalPlan,
  removalOutcomeToJson,
  removalPlanToJson,
  type UninspectableDatabaseJson,
} from './removal-render.ts';

export interface DeinitOptions {
  cwd?: string;
  home?: string;
  stateRoot?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
  confirmStream?: NodeJS.ReadableStream;
  probeClients?: (lockDir: string) => Promise<number | null>;
  runRemovalDeps?: RunRemovalDeps;
}

export interface DeinitResult {
  status: 'no-op' | 'dry-run' | 'cancelled' | 'done' | 'failed';
  message: string;
  exitCode: number;
}

const FAILED_DATABASE_LOOKUP: FolderDatabasesJson = {
  databaseLookup: 'failed',
  keptDatabases: [],
  uninspectableDatabases: [],
};

function warnDatabaseLookupFailed(where: string, err: unknown): FolderDatabasesJson {
  process.stderr.write(
    `${warning(`Could not look for this folder's OpenKnowledge databases ${where}: ${err instanceof Error ? err.message : String(err)}`)}\n` +
      `${dim('  Deinit leaves any it has in place; do not delete them.')}\n`,
  );
  return FAILED_DATABASE_LOOKUP;
}

async function folderDatabases(
  brainRoot: string,
  opts: DeinitOptions,
): Promise<FolderDatabasesJson> {
  let root: string;
  try {
    root = realpathSync(brainRoot);
  } catch (err) {
    return warnDatabaseLookupFailed(`for ${brainRoot}`, err);
  }
  const { findFolderDatabases, folderStateRoot } = await import(
    '@inkeep/openknowledge-local-brain'
  );
  const stateRoot =
    opts.stateRoot ??
    (opts.home === undefined ? folderStateRoot(root) : openKnowledgeUserHomeDir(opts.home));
  try {
    const { found, uninspectable } = findFolderDatabases({
      stateRoot,
      boundTo: (rootPath) => rootPath === root || rootPath.startsWith(`${root}${sep}`),
    });
    return {
      databaseLookup: 'complete',
      keptDatabases: found.map((database) => database.databasePath),
      uninspectableDatabases: uninspectable.map((database) => ({
        path: database.databasePath,
        reason: database.reason,
      })),
    };
  } catch (err) {
    return warnDatabaseLookupFailed(`in ${stateRoot}`, err);
  }
}

function formatKeptDatabases(databases: readonly string[]): string {
  if (databases.length === 0) return '';
  return (
    `\n\n${accent("Kept: this folder's OpenKnowledge databases")}\n` +
    `${dim('  They hold the brains for this folder. Deinit leaves them in place; do not delete them.')}\n` +
    databases.map((path) => `  ${path}`).join('\n')
  );
}

function formatUninspectableDatabases(databases: readonly UninspectableDatabaseJson[]): string {
  if (databases.length === 0) return '';
  return (
    `\n\n${warning('Could not check these OpenKnowledge databases; they may belong to this folder, so do not delete them:')}\n` +
    databases.map((database) => `  ${database.path} ${dim(`(${database.reason})`)}`).join('\n')
  );
}

export async function runDeinit(opts: DeinitOptions = {}): Promise<DeinitResult> {
  const brainRoot = resolve(opts.cwd ?? process.cwd());
  const home = opts.home ?? homedir();

  if (isHomeDir(brainRoot, home)) {
    return {
      status: 'failed',
      message:
        `${errorColor('Refusing to deinit your home directory.')}\n` +
        `  ${brainRoot}/${OPENKNOWLEDGE_DIR} is OpenKnowledge's user-global directory (skills/,\n` +
        `  ${OK_USER_HOME_AUTH_FILE}), not a brain. Removing it would delete your skills.\n` +
        `  To remove OpenKnowledge everywhere, use '${currentCliCommandName()} uninstall'.`,
      exitCode: 64,
    };
  }

  if (!existsSync(join(brainStateRoot(brainRoot), OPENKNOWLEDGE_DIR))) {
    return {
      status: 'no-op',
      message: dim(`No OpenKnowledge brain found at ${brainRoot}. Nothing to remove.`),
      exitCode: 0,
    };
  }

  const plan = buildDeinitPlan(brainRoot, home);
  const attached = await describeAttachedClients(plan, opts.probeClients);
  const attachedBlock =
    attached.length > 0 ? `\n\n${attached.map((l) => warning(l)).join('\n')}` : '';
  const databases = await folderDatabases(brainRoot, opts);
  const databasesBlock =
    formatKeptDatabases(databases.keptDatabases) +
    formatUninspectableDatabases(databases.uninspectableDatabases);

  if (opts.dryRun) {
    return {
      status: 'dry-run',
      message: opts.json
        ? JSON.stringify(removalPlanToJson(plan, attached, databases), null, 2)
        : `${accent('Would remove (dry-run — no changes made):')}\n\n${formatRemovalPlan(plan)}${attachedBlock}${databasesBlock}`,
      exitCode: 0,
    };
  }

  if (opts.json && !opts.yes) {
    return {
      status: 'failed',
      message: `${errorColor('Error:')} --json requires --yes (or --dry-run) so there is no interactive prompt.`,
      exitCode: 1,
    };
  }

  if (!opts.yes) {
    process.stderr.write(
      `${accent(`Remove OpenKnowledge from ${brainRoot}:`)}\n\n${formatRemovalPlan(plan)}${attachedBlock}${databasesBlock}\n\n`,
    );
    const confirmed = await confirmDestructive(
      `${accent('Remove these?')} ${dim('[y/N] ')}`,
      opts.confirmStream,
    );
    if (!confirmed) {
      return { status: 'cancelled', message: dim('Cancelled.'), exitCode: 0 };
    }
  }

  const outcome = await runRemoval(plan, {
    env: opts.env ?? (opts.home === undefined ? process.env : {}),
    ...opts.runRemovalDeps,
  });
  return {
    status: outcome.failed.length > 0 ? 'failed' : 'done',
    message: opts.json
      ? JSON.stringify(removalOutcomeToJson('deinit', outcome, attached, databases), null, 2)
      : `${formatRemovalOutcome(outcome)}${databasesBlock}`,
    exitCode: outcome.failed.length > 0 ? 1 : 0,
  };
}

export function deinitCommand(): Command {
  return addOutputFormatOptions(
    new Command('deinit'),
    'Emit a machine-readable plan/outcome (requires --yes or --dry-run)',
  )
    .description(
      `Remove OpenKnowledge from this brain (its ${OPENKNOWLEDGE_DIR}/, editor MCP entries, git-exclude lines, shadow repo) while leaving your markdown content untouched. To set it up again, run \`${currentSetUpCommand()}\` in that folder.`,
    )
    .argument(
      '[path]',
      'Brain folder, relative to where you run the command (defaults to the enclosing brain)',
    )
    .option('-y, --yes', 'Skip the confirmation prompt')
    .option('--dry-run', 'Print the removal plan and exit without changing anything')
    .action(
      async (
        pathArg: string | undefined,
        options: OutputFormatOptions & { yes?: boolean; dryRun?: boolean },
      ) => {
        const cwd = pathArg === undefined ? process.cwd() : resolve(getInvocationCwd(), pathArg);
        if (pathArg !== undefined) {
          process.stderr.write(`[${CLI_NAME}] Deinit target: ${cwd}\n`);
        }
        const result = await runDeinit({
          cwd,
          yes: options.yes,
          dryRun: options.dryRun,
          json: outputFormat(options) === 'json',
        });
        process.stdout.write(`${result.message}\n`);
        if (result.exitCode !== 0) process.exitCode = result.exitCode;
      },
    );
}

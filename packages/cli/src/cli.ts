#!/usr/bin/env node

if (process.argv.includes('--no-color')) {
  process.env.NO_COLOR = '1';
  delete process.env.FORCE_COLOR;
} else if (process.argv.includes('--color')) {
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
}

logCliPhase('modules-loaded');
trustSystemCertificates();
logCliPhase('system-certificates-trusted');
registerWindowsProcessStartReader({
  warn: (data, message) => getCliLogger()?.warn(data, message),
});

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_NAME, currentCliCommandName, currentDesktopProduct } from '@inkeep/openknowledge-core';
import {
  exportReleaseVersion,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import { loggerFactory, trustSystemCertificates } from '@inkeep/openknowledge-server';
import { Command } from 'commander';
import { DEVICE_ADVICE } from './brain/running-product.ts';
import { resolveBrainAnchor } from './brain-anchor.ts';
import { getCliLogger, initCliLogger, logCliPhase } from './cli-logger.ts';
import { delegateToBrainCli, helpTopic, isRootHelpRequest } from './commands/brain-delegate.ts';
import { bugReportCommand } from './commands/bug-report.ts';
import {
  createRealDetectDeps,
  detectDesktopForBareCommand,
  launchDesktop,
} from './commands/desktop-dispatch.ts';
import { diagnoseCommand } from './commands/diagnose.ts';
import { hostCommand } from './commands/host-commands.ts';
import { mcpCommand } from './commands/mcp.ts';
import { migrateCommand } from './commands/migrate.ts';
import { previewCommand } from './commands/preview.ts';
import {
  isRemovedCommand,
  REMOVED_TOP_LEVEL_COMMANDS,
  removedCommand,
} from './commands/removed-command.ts';
import { isFileishTarget, resolveRootDispatch } from './commands/single-file-dispatch.ts';
import { createRealSingleFileOpenDeps, runSingleFileOpen } from './commands/single-file-open.ts';
import { runStartCommand, startCommand } from './commands/start.ts';
import { uninstallCommand } from './commands/uninstall.ts';
import { registerWindowsProcessStartReader } from './commands/windows-process-start-reader.ts';
import {
  brainSettingsProblemLines,
  readBrainSettingsProblems,
} from './config/brain-settings-problems.ts';
import { PACKAGE_VERSION } from './constants.ts';
import { formatLaunchExamples } from './launch-examples.ts';
import { MAIN_ROOT_OPTIONS } from './main-root-options.ts';
import { buildVersionNotice } from './version-notice.ts';
import { earlyHandshakeAnswers, WorkingDirectoryError } from './working-directory.ts';

exportReleaseVersion(process.env, fileURLToPath(import.meta.url));

const product = currentDesktopProduct();
const program = new Command();

program
  .name(product.cliCommandName)
  .description('Local-first knowledge base with CRDT collaboration')
  .usage('[options] [file | command]')
  .version(buildVersionNotice(PACKAGE_VERSION));
for (const option of MAIN_ROOT_OPTIONS)
  program.option(option.flags, option.description, option.defaultValue);
program.hook('preAction', async (thisCommand, actionCommand) => {
  if (isRemovedCommand(actionCommand)) return;
  const opts = thisCommand.opts();
  const cwd = opts.cwd as string | undefined;
  if (cwd !== undefined) {
    try {
      process.chdir(cwd);
    } catch (error) {
      const failure = new WorkingDirectoryError(cwd, error);
      if (actionCommand.name() === 'mcp' && earlyHandshakeAnswers()) throw failure;
      console.error(`error: ${failure.message}`);
      process.exit(1);
    }
  }

  if (program.getOptionValueSource('logLevel') === 'cli') {
    const level = String(program.opts().logLevel);
    process.env.LOG_LEVEL = level;
    process.env.OK_CONSOLE_LEVEL = level;
  }

  const actionName = actionCommand.name();
  if (
    (actionName === 'mcp-proxy' ||
      actionName === 'folder-sync' ||
      (actionName === 'mcp' && actionCommand.opts<{ port?: string }>().port !== undefined)) &&
    selectedCloudServer() === null
  ) {
    process.stderr.write(DEVICE_ADVICE + '\n');
    process.exit(69);
  }
  if (actionName === 'mcp' || actionName === 'mcp-proxy') {
    loggerFactory.configure({ pinoConfig: { consoleDestination: 2 } });
  }

  const subcommandName = thisCommand.args?.[0];
  const commandName = thisCommand.args?.[0] ?? thisCommand.name() ?? 'cli';
  const independentBrainConfig =
    actionName === 'mcp-proxy' ||
    (actionName === 'start' &&
      typeof actionCommand.opts<{ singleFile?: unknown }>().singleFile === 'string');
  const servedFolder =
    actionName === 'start'
      ? actionCommand.opts<{ servedFolder?: string }>().servedFolder
      : undefined;
  const anchorRoot =
    independentBrainConfig || servedFolder !== undefined
      ? null
      : resolveBrainAnchor(subcommandName, process.cwd());
  logCliPhase('project-anchor-resolved');
  if (anchorRoot !== null) {
    process.chdir(anchorRoot);
    console.error(`[${CLI_NAME}] Using OpenKnowledge brain at ${anchorRoot}`);
  }

  if (independentBrainConfig) {
    initCliLogger({
      command: commandName,
      cwd: process.cwd(),
    });
    return;
  }

  const problems = await readBrainSettingsProblems(servedFolder ?? anchorRoot ?? process.cwd());
  for (const line of brainSettingsProblemLines(problems)) {
    console.error(`[${CLI_NAME}] ${line}`);
  }
  if (actionName === 'uninstall' && actionCommand.opts<{ dryRun?: boolean }>().dryRun === true)
    return;
  initCliLogger({
    command: commandName,
    cwd: servedFolder ?? process.cwd(),
  });
});

program.action(async () => {
  const decision = detectDesktopForBareCommand(createRealDetectDeps());

  if (decision.available) {
    launchDesktop({ spawn }, decision);
    return;
  }

  await runStartCommand({});
});

const start = startCommand();
program.addCommand(start);

const mcp = mcpCommand();
program.addCommand(mcp);

program.addCommand(migrateCommand());

const preview = previewCommand();
program.addCommand(preview);

program.addCommand(
  removedCommand({
    name: 'ui',
    message: `\`${currentCliCommandName()} ui\` was removed — the editor UI is served by the brain server.`,
    detail: `Run \`${currentCliCommandName()} start\` instead.`,
  }),
  { hidden: true },
);

program.addCommand(uninstallCommand(product));

program.addCommand(diagnoseCommand());

program.addCommand(bugReportCommand());

for (const notice of REMOVED_TOP_LEVEL_COMMANDS) {
  program.addCommand(removedCommand(notice), { hidden: true });
}

program.addCommand(hostCommand(), { hidden: true });

program.addHelpText('after', formatLaunchExamples(program.name()));

const argv = process.argv.slice(2);
const delegated = await delegateToBrainCli(argv);
if (delegated !== null) process.exit(delegated);

if (isRootHelpRequest(argv)) {
  if (program.parseOptions(argv).unknown.length === 0) program.help();
} else {
  const topic = helpTopic(argv);
  if (topic !== undefined) {
    const command = program
      .createHelp()
      .visibleCommands(program)
      .find((cmd) => cmd.name() === topic);
    if (command) {
      const { operands, unknown } = program.parseOptions(argv);
      if (
        unknown.length === 0 &&
        operands.length === 2 &&
        operands[0] === 'help' &&
        operands[1] === topic
      ) {
        command.help();
      }
    }
  }
  const dispatch = resolveRootDispatch(argv, {
    knownSubcommands: new Set(program.commands.map((c) => c.name())),
    cwd: process.cwd(),
    isFileish: isFileishTarget,
    resolvePath: (base, token) => resolve(base, token),
  });
  if (dispatch !== null) {
    initCliLogger({ command: 'open-file', cwd: process.cwd() });
    getCliLogger()?.info(
      { file: dispatch.absPath, projectOverride: dispatch.brainRoot },
      'single-file open dispatch',
    );
    const code = await runSingleFileOpen(dispatch.absPath, createRealSingleFileOpenDeps(), {
      brainRoot: dispatch.brainRoot ?? undefined,
    });
    process.exit(code);
  }
}

await program.parseAsync(process.argv, { from: 'node' });

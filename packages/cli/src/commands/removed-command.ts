import {
  currentCliCommandName,
  currentDesktopProduct,
  currentSetUpRoutes,
  OPEN_KNOWLEDGE_V0_DOCS_URL,
} from '@inkeep/openknowledge-core';
import { Command } from 'commander';
import { type OutputFormatOptions, outputFormat } from '../output-format.ts';

interface RemovedCommandNotice {
  name: string;
  message: string;
  detail: string;
}

const GIT_SYNC_NOTICE = {
  message: 'Git sync was removed in v1.',
  detail: 'Use git pull and git push directly in your repository.',
};

const CONFIG_SHARING_DETAIL = `To keep OpenKnowledge files out of Git, list them in .git/info/exclude; to share them, delete those lines. The files are listed at ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/what-open-knowledge-writes#setting-up-a-project`;

const LINT_AUDIT_DETAIL = `Find broken links in the editor's Links tab or through the MCP links tool: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/local-host-upgrade#agents-and-the-cli`;

const cli = currentCliCommandName();

export const REMOVED_TOP_LEVEL_COMMANDS: readonly RemovedCommandNotice[] = [
  {
    name: 'deinit',
    message: 'deinit was removed. No files were changed.',
    detail: `Use \`${cli} uninstall\` only to remove OpenKnowledge from this computer. It affects the whole installation, even when you select a folder.`,
  },
  { name: 'sync', ...GIT_SYNC_NOTICE },
  { name: 'pull', ...GIT_SYNC_NOTICE },
  { name: 'push', ...GIT_SYNC_NOTICE },
  {
    name: 'init',
    message: 'init was removed in v1.',
    detail: `To make a folder a brain, ${currentSetUpRoutes()}.`,
  },
  {
    name: 'config-sharing',
    message: 'config-sharing was removed in v1.',
    detail: CONFIG_SHARING_DETAIL,
  },
  {
    name: 'config',
    message: 'config was removed in v1.',
    detail: `A setting that can't be used is reported in Settings, when a command runs in the brain's folder, and by \`${cli} diagnose health\`: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/configuration`,
  },
  {
    name: 'cowork',
    message: 'cowork was removed in v1.',
    detail: `Claude Desktop reaches OpenKnowledge through its MCP server: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/integrations/claude-code#claude-desktop-chat`,
  },
  {
    name: 'auth',
    message: 'auth was removed in v1.',
    detail: `Git authenticates with its own credential helper. To remove a GitHub token an earlier release saved, see ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/what-open-knowledge-writes#github-tokens-from-earlier-releases`,
  },
  {
    name: 'embeddings',
    message: 'embeddings was removed in v1.',
    detail: `Search matches page text and titles. An embeddings API key an earlier release saved stays on this computer until you delete it: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/what-open-knowledge-writes#embeddings-keys-from-earlier-releases`,
  },
  {
    name: 'clone',
    message: 'clone was removed in v1.',
    detail: `Clone with git or the GitHub CLI, then open the folder: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/local-host-upgrade#git-and-github`,
  },
  {
    name: 'sharing',
    message: 'sharing was removed in v1.',
    detail: CONFIG_SHARING_DETAIL,
  },
  {
    name: 'lint',
    message: 'lint was removed in v1.',
    detail: LINT_AUDIT_DETAIL,
  },
  {
    name: 'audit',
    message: 'audit was removed in v1.',
    detail: LINT_AUDIT_DETAIL,
  },
  {
    name: 'repair-skills',
    message: 'repair-skills was removed in v1.',
    detail: `Add or repair OpenKnowledge's skill in your AI tools from Settings > Agent connections in ${currentDesktopProduct().productName}.`,
  },
  {
    name: 'clean',
    message: 'clean was removed in v1.',
    detail:
      "The brain's server replaces a stale lock when it next starts, once the process that held it has fully exited.",
  },
  {
    name: 'history',
    message: 'history was removed in v1.',
    detail: `History from before the host upgrade stays in the shadow Git repository, readable with git: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/local-host-upgrade#history-from-before-the-upgrade`,
  },
  {
    name: 'seed',
    message: 'seed was removed in v1.',
    detail: `To make a folder a brain, ${currentSetUpRoutes()}. Run \`${cli} skills import <source>\` to import skills; \`seed --pack\` has no direct v1 replacement: ${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/local-host-upgrade#agents-and-the-cli`,
  },
];

const removedCommands = new WeakSet<Command>();

export function isRemovedCommand(command: Command): boolean {
  return removedCommands.has(command);
}

export function removedCommand({ name, message, detail }: RemovedCommandNotice): Command {
  const command = new Command(name)
    .description(message)
    .option('--json', 'Output a JSON error')
    .allowUnknownOption()
    .allowExcessArguments()
    .action((opts: OutputFormatOptions) => {
      if (outputFormat(opts) === 'json') {
        process.stdout.write(`${JSON.stringify({ type: 'error', message, detail })}\n`);
      } else {
        process.stderr.write(`${message} ${detail}\n`);
      }
      process.exitCode = 1;
    });
  if (name === 'deinit') command.helpOption(false);
  removedCommands.add(command);
  return command;
}

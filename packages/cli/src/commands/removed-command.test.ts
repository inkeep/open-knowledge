import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';

const directory = mkdtempSync(join(tmpdir(), 'ok-removed-command-'));
mkdirSync(join(directory, '.openknowledge'), { recursive: true });
mkdirSync(join(directory, '.git'));
writeFileSync(join(directory, '.openknowledge', 'config.yml'), '');
writeFileSync(join(directory, 'history'), '# A note named history\n');
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const entry = fileURLToPath(new URL('../cli.ts', import.meta.url));

const gitSync = {
  message: 'Git sync was removed in v1.',
  detail: 'Use git pull and git push directly in your repository.',
};

test.each([
  { command: 'sync', argv: ['sync'], ...gitSync },
  { command: 'pull', argv: ['pull'], ...gitSync },
  { command: 'push', argv: ['push'], ...gitSync },
  ...[['init'], ['init', '--no-mcp', '--no-skills'], ['init', '--dev-mcp', '--scope', 'user']].map(
    (argv) => ({
      command: argv.join(' '),
      argv,
      message: 'init was removed in v1.',
      detail:
        'To make a folder a brain, open it in OpenKnowledge, or run `openknowledge brains create_local --op.source existing --op.folder .` in it.',
    }),
  ),
  {
    command: 'config-sharing',
    argv: ['config-sharing', 'unshare', '--force'],
    message: 'config-sharing was removed in v1.',
    detail:
      'To keep OpenKnowledge files out of Git, list them in .git/info/exclude; to share them, delete those lines. The files are listed at https://openknowledge.com/docs/reference/what-open-knowledge-writes#setting-up-a-project',
  },
  {
    command: 'config',
    argv: ['config', 'validate'],
    message: 'config was removed in v1.',
    detail:
      "A setting that can't be used is reported in Settings, when a command runs in the brain's folder, and by `openknowledge diagnose health`: https://openknowledge.com/docs/reference/configuration",
  },
  {
    command: 'cowork',
    argv: ['cowork', '--no-open', '--force'],
    message: 'cowork was removed in v1.',
    detail:
      'Claude Desktop reaches OpenKnowledge through its MCP server: https://openknowledge.com/docs/integrations/claude-code#claude-desktop-chat',
  },
  {
    command: 'embeddings',
    argv: ['embeddings', 'status'],
    message: 'embeddings was removed in v1.',
    detail:
      'Search matches page text and titles. An embeddings API key an earlier release saved stays on this computer until you delete it: https://openknowledge.com/docs/reference/what-open-knowledge-writes#embeddings-keys-from-earlier-releases',
  },
  {
    command: 'clone',
    argv: ['clone', 'owner/repo'],
    message: 'clone was removed in v1.',
    detail:
      'Clone with git or the GitHub CLI, then open the folder: https://openknowledge.com/docs/reference/local-host-upgrade#git-and-github',
  },
  {
    command: 'sharing',
    argv: ['sharing', 'status'],
    message: 'sharing was removed in v1.',
    detail:
      'To keep OpenKnowledge files out of Git, list them in .git/info/exclude; to share them, delete those lines. The files are listed at https://openknowledge.com/docs/reference/what-open-knowledge-writes#setting-up-a-project',
  },
  ...[
    ['lint', '--fix'],
    ['lint', '--format', 'md'],
  ].map((argv) => ({
    command: argv.join(' '),
    argv,
    message: 'lint was removed in v1.',
    detail:
      "Find broken links in the editor's Links tab or through the MCP links tool: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli",
  })),
  {
    command: 'audit',
    argv: ['audit'],
    message: 'audit was removed in v1.',
    detail:
      "Find broken links in the editor's Links tab or through the MCP links tool: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli",
  },
  ...[['repair-skills'], ['repair-skills', '--yes']].map((argv) => ({
    command: argv.join(' '),
    argv,
    message: 'repair-skills was removed in v1.',
    detail:
      "Add or repair OpenKnowledge's skill in your AI tools from Settings > Agent connections in OpenKnowledge.",
  })),
  {
    command: 'clean',
    argv: ['clean'],
    message: 'clean was removed in v1.',
    detail:
      "The brain's server replaces a stale lock when it next starts, once the process that held it has fully exited.",
  },
  {
    command: 'history',
    argv: ['history', 'remove-shadow-repo', '--yes'],
    message: 'history was removed in v1.',
    detail:
      'History from before the host upgrade stays in the shadow Git repository, readable with git: https://openknowledge.com/docs/reference/local-host-upgrade#history-from-before-the-upgrade',
  },
  {
    command: 'seed',
    argv: ['seed', '--pack', 'default'],
    message: 'seed was removed in v1.',
    detail:
      'To make a folder a brain, open it in OpenKnowledge, or run `openknowledge brains create_local --op.source existing --op.folder .` in it. Run `openknowledge skills import <source>` to import skills; `seed --pack` has no direct v1 replacement: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli',
  },
  ...[
    ['auth', 'login'],
    ['auth', 'status', '--host', 'github.com'],
    ['auth', 'repos', '--host', 'github.com'],
  ].map((argv) => ({
    command: argv.slice(0, 2).join(' '),
    argv,
    message: 'auth was removed in v1.',
    detail:
      'Git authenticates with its own credential helper. To remove a GitHub token an earlier release saved, see https://openknowledge.com/docs/reference/what-open-knowledge-writes#github-tokens-from-earlier-releases',
  })),
  {
    command: 'ui',
    argv: ['ui'],
    message: '`openknowledge ui` was removed — the editor UI is served by the brain server.',
    detail: 'Run `openknowledge start` instead.',
  },
])('$command refuses legacy invocations', ({ argv, message, detail }) => {
  for (const json of [false, true]) {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--conditions=development',
        entry,
        ...argv,
        '--legacy-option',
        ...(json ? ['--json'] : []),
      ],
      {
        encoding: 'utf8',
        cwd: directory,
        env: {
          ...process.env,
          OPEN_KNOWLEDGE_CONTENT_DIR: '/nonexistent/removed-command',
          OPENKNOWLEDGE_CHANNEL: 'stable',
        },
      },
    );
    expect(result.status).toBe(1);
    if (json) {
      expect(JSON.parse(result.stdout)).toEqual({ type: 'error', message, detail });
    } else {
      expect(result.stderr).toContain(`${message} ${detail}`);
    }
  }
});

test('seed derives the CLI command name from the active channel', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), '--conditions=development', entry, 'seed', '--json'],
    {
      encoding: 'utf8',
      cwd: directory,
      env: {
        ...process.env,
        OPEN_KNOWLEDGE_CONTENT_DIR: '/nonexistent/removed-command',
        OPENKNOWLEDGE_CHANNEL: 'beta',
      },
    },
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    type: 'error',
    message: 'seed was removed in v1.',
    detail:
      'To make a folder a brain, open it in OpenKnowledge Beta, or run `openknowledge-beta brains create_local --op.source existing --op.folder .` in it. Run `openknowledge-beta skills import <source>` to import skills; `seed --pack` has no direct v1 replacement: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli',
  });
});

test('init names the Beta app and command on Beta', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), '--conditions=development', entry, 'init', '--json'],
    {
      encoding: 'utf8',
      cwd: directory,
      env: {
        ...process.env,
        OPEN_KNOWLEDGE_CONTENT_DIR: '/nonexistent/removed-command',
        OPENKNOWLEDGE_CHANNEL: 'beta',
      },
    },
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    type: 'error',
    message: 'init was removed in v1.',
    detail:
      'To make a folder a brain, open it in OpenKnowledge Beta, or run `openknowledge-beta brains create_local --op.source existing --op.folder .` in it.',
  });
});

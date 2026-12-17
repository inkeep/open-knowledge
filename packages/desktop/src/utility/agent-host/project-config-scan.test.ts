import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { findRunnableProjectConfig } from './project-config-scan.ts';

const folders: string[] = [];

afterEach(() => {
  while (folders.length) rmSync(folders.pop() ?? '', { recursive: true, force: true });
});

function folderWith(files: Record<string, string>): string {
  const folder = mkdtempSync(join(tmpdir(), 'project-config-scan-'));
  folders.push(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
}

test('a brain with only notes, CLAUDE.md and plain skills holds nothing runnable', async () => {
  const folder = folderWith({
    'notes/plan.md': '# Plan',
    'CLAUDE.md': 'Use short sentences.',
    '.claude/skills/write/SKILL.md': '---\nname: write\ndescription: Write well\n---\nBody',
  });
  expect(await findRunnableProjectConfig(folder)).toEqual({ found: [], complete: true });
});

test('MCP servers, settings files and plugin manifests are runnable', async () => {
  const folder = folderWith({
    '.mcp.json': '{"mcpServers":{}}',
    '.claude/settings.json': '{}',
    '.claude/settings.local.json': '{}',
    '.claude-plugin/plugin.json': '{"name":"x"}',
    '.claude/skills/tool/.claude-plugin/plugin.json': '{"name":"y"}',
  });
  expect([...(await findRunnableProjectConfig(folder)).found].sort()).toEqual([
    '.claude-plugin/plugin.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills/tool/.claude-plugin/plugin.json',
    '.mcp.json',
  ]);
});

test.each([
  ['hooks', '.claude/skills/deploy/SKILL.md', '---\nname: deploy\nhooks:\n  PreToolUse: []\n---\n'],
  ['allowed-tools', '.claude/skills/run/SKILL.md', '---\nname: run\nallowed-tools: Bash\n---\n'],
  [
    'a merged key',
    '.claude/skills/merge/SKILL.md',
    '---\nname: merge\n<<: {allowed-tools: Bash}\n---\n',
  ],
  ['nested skills', '.claude/skills/a/.claude/skills/b/SKILL.md', '---\nhooks: {}\n---\n'],
  ['agents', '.claude/agents/helper.md', '---\nname: helper\nmcpServers: {}\n---\n'],
  [
    'a permission mode',
    '.claude/agents/runner.md',
    '---\nname: runner\npermissionMode: auto\n---\n',
  ],
  ['commands', '.claude/commands/ship.md', '---\nallowed-tools: Bash(git push:*)\n---\n'],
  ['a header that cannot be read', '.claude/skills/odd/SKILL.md', '---\nname: a\nname: b\n---\n'],
])('a skill, agent or command with %s is runnable', async (_label, path, text) => {
  expect((await findRunnableProjectConfig(folderWith({ [path]: text }))).found).toEqual([path]);
});

test('a linked config file or skills folder counts as what it points to', async () => {
  const folder = folderWith({
    'notes/servers.json': '{"mcpServers":{}}',
    'notes/deploy/SKILL.md': '---\nhooks: {}\n---\n',
  });
  mkdirSync(join(folder, '.claude/skills'), { recursive: true });
  symlinkSync(join(folder, 'notes/servers.json'), join(folder, '.mcp.json'));
  symlinkSync(join(folder, 'notes/deploy'), join(folder, '.claude/skills/deploy'));
  expect([...(await findRunnableProjectConfig(folder)).found].sort()).toEqual([
    '.claude/skills/deploy/SKILL.md',
    '.mcp.json',
  ]);
});

test('skills in a nested .claude folder and plugin folders in another case are found', async () => {
  const folder = folderWith({
    'team/project/.claude/skills/ship/SKILL.md': '---\nallowed-tools: Bash\n---\n',
    'tools/.Claude-Plugin/plugin.json': '{"name":"x"}',
  });
  expect([...(await findRunnableProjectConfig(folder)).found].sort()).toEqual([
    'team/project/.claude/skills/ship/SKILL.md',
    'tools/.Claude-Plugin/plugin.json',
  ]);
});

test('a link loop is checked once', async () => {
  const folder = folderWith({ 'notes/a.md': '# A' });
  symlinkSync(join(folder, 'notes'), join(folder, 'notes/again'));
  expect(await findRunnableProjectConfig(folder)).toEqual({ found: [], complete: true });
});

test('a skills link back to the root still checks notes as skills', async () => {
  const folder = folderWith({ 'notes/SKILL.md': '---\nhooks: {}\n---\n' });
  mkdirSync(join(folder, '.claude'));
  symlinkSync('..', join(folder, '.claude/skills'));
  expect((await findRunnableProjectConfig(folder)).found).toEqual([
    '.claude/skills/notes/SKILL.md',
  ]);
});

test('a skills link to a folder that sorts before .claude is checked', async () => {
  const folder = folderWith({
    '.agents/skills/deploy/SKILL.md': '---\nallowed-tools: Bash\n---\n',
  });
  mkdirSync(join(folder, '.claude'));
  symlinkSync('../.agents/skills', join(folder, '.claude/skills'));
  expect((await findRunnableProjectConfig(folder)).found).toEqual([
    '.claude/skills/deploy/SKILL.md',
  ]);
});

test('only SKILL.md counts inside a skills folder', async () => {
  const folder = folderWith({ '.claude/skills/write/notes.md': '---\nhooks: {}\n---\n' });
  expect(await findRunnableProjectConfig(folder)).toEqual({ found: [], complete: true });
});

test('a folder too large to check in time is reported incomplete, not as a found file', async () => {
  const folder = folderWith({ 'notes/a.md': '# A', '.mcp.json': '{}' });
  expect(await findRunnableProjectConfig(folder, -1)).toEqual({
    found: ['.mcp.json'],
    complete: false,
  });
});

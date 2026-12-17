import type { Dirent } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core';
import { withYamlMerges } from './skill-mirror.ts';

const RUNNABLE_FILES = ['.mcp.json', '.claude/settings.json', '.claude/settings.local.json'];
const RUNNABLE_KEYS: ReadonlySet<string> = new Set([
  'hooks',
  'allowed-tools',
  'mcpServers',
  'permissionMode',
]);
const MARKDOWN_FOLDERS: ReadonlySet<string> = new Set(['skills', 'agents', 'commands']);
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(['.git', 'node_modules']);
const MAX_DEPTH = 16;
const MAX_ENTRIES = 50_000;
const MAX_FOUND = 20;
const MAX_MS = 5_000;

type Kind = 'file' | 'directory' | null;

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

async function kindOf(path: string, entry?: Dirent): Promise<Kind> {
  if (entry !== undefined && !entry.isSymbolicLink())
    return entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null;
  try {
    const target = await stat(path);
    return target.isDirectory() ? 'directory' : target.isFile() ? 'file' : null;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function declaresRunnable(text: string): boolean {
  if (!/^---(?!-)/.test(text.trimStart())) return false;
  const declared = parseFrontmatterRecord(text);
  if (declared === null) return true;
  return Object.keys(withYamlMerges(declared)).some((key) => RUNNABLE_KEYS.has(key));
}

type Mode = 'notes' | 'skills' | 'agents' | 'commands';

export interface ProjectConfigScan {
  readonly found: readonly string[];
  readonly complete: boolean;
}

class TooLargeToCheck extends Error {}

export async function findRunnableProjectConfig(
  folder: string,
  budgetMs = MAX_MS,
): Promise<ProjectConfigScan> {
  const found: string[] = [];
  const visited = new Set<string>();
  const deadline = Date.now() + budgetMs;
  let entries = 0;
  let complete = true;
  for (const file of RUNNABLE_FILES)
    if ((await kindOf(join(folder, file))) === 'file') found.push(file);

  async function walk(relative: string, depth: number, mode: Mode): Promise<void> {
    if (found.length >= MAX_FOUND) return;
    if (depth > MAX_DEPTH) throw new TooLargeToCheck();
    const absolute = join(folder, relative);
    let children: Dirent[];
    try {
      const key = `${mode}:${await realpath(absolute)}`;
      if (visited.has(key)) return;
      visited.add(key);
      children = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (!missing(error)) complete = false;
      return;
    }
    const insideClaude = relative.split('/').at(-1)?.toLowerCase() === '.claude';
    for (const child of children) {
      if (found.length >= MAX_FOUND) return;
      entries += 1;
      if (entries > MAX_ENTRIES || Date.now() > deadline) throw new TooLargeToCheck();
      const name = child.name.toLowerCase();
      const path = relative === '' ? child.name : `${relative}/${child.name}`;
      const kind = await kindOf(join(folder, path), child);
      if (kind === 'directory') {
        if (SKIPPED_FOLDERS.has(name)) continue;
        if (
          name === '.claude-plugin' &&
          (await kindOf(join(folder, path, 'plugin.json'))) === 'file'
        )
          found.push(`${path}/plugin.json`);
        const inner = insideClaude && MARKDOWN_FOLDERS.has(name) ? (name as Mode) : mode;
        await walk(path, depth + 1, inner);
      } else if (kind === 'file' && loads(mode, name)) {
        if (declaresRunnable(await readFile(join(folder, path), 'utf8'))) found.push(path);
      }
    }
  }

  try {
    await walk('', 0, 'notes');
  } catch (error) {
    if (!(error instanceof TooLargeToCheck)) throw error;
    complete = false;
  }
  return { found: [...new Set(found)].slice(0, MAX_FOUND), complete };
}

function loads(mode: Mode, name: string): boolean {
  if (mode === 'notes') return false;
  return mode === 'skills' ? name === 'skill.md' : name.endsWith('.md');
}

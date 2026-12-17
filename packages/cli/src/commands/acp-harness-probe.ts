import { type ChildProcess, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { isRunnableFile } from '@inkeep/openknowledge-core/git-repository';
import { isObject } from '../utils/is-object.ts';
import {
  EDITOR_TARGETS,
  type EditorId,
  entryRunsOwnManagedServer,
  openCodeEntryRunsOwnManagedServer,
  unixLauncherPaths,
} from './editors.ts';
import { retiredMcpServerNames } from './mcp-config-key-move.ts';
import { classifyExistingMcpEntry } from './mcp-entry-classification.ts';

export interface OwnManagedMcpEntryHit {
  editorId: EditorId;
  scope: 'project' | 'user';
  configPath: string;
}

interface ProbeOwnManagedEditorMcpEntryOptions {
  systemBundlePaths?: readonly string[];
}

const PATH_FALLBACK_LINE = /^CLI_ON_PATH="\$\(command -v ([\w.-]+) 2>\/dev\/null\)"/m;

const LOGIN_PATH_MARK = '__OK_LOGIN_PATH__';
const LOGIN_PATH_COMMAND = `printf '${LOGIN_PATH_MARK}%s${LOGIN_PATH_MARK}' "$PATH"`;
const LOGIN_PATH_TIMEOUT_MS = 2000;

function launcherScript(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  const script = Array.isArray(entry.command)
    ? entry.command[3]
    : Array.isArray(entry.args)
      ? entry.args[2]
      : undefined;
  return typeof script === 'string' ? script : undefined;
}

function commandOnPath(name: string, path: string): boolean {
  return path.split(delimiter).some((dir) => isAbsolute(dir) && isRunnableFile(join(dir, name)));
}

function spawnLoginShell(home: string): ChildProcess | undefined {
  try {
    return spawn('/bin/sh', ['-l', '-c', LOGIN_PATH_COMMAND], {
      cwd: home,
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}

function killLoginShellGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch {}
  child.kill('SIGKILL');
}

const liveLoginShells = new Set<ChildProcess>();
let killLiveLoginShellsOnExit = false;

function killLiveLoginShells(): void {
  for (const child of liveLoginShells) killLoginShellGroup(child);
}

function trackLiveLoginShell(child: ChildProcess): void {
  liveLoginShells.add(child);
  const forget = (): void => {
    liveLoginShells.delete(child);
  };
  child.once('exit', forget);
  child.once('error', forget);
  if (killLiveLoginShellsOnExit) return;
  killLiveLoginShellsOnExit = true;
  process.on('exit', killLiveLoginShells);
}

function readLoginShellPath(home: string): Promise<string | undefined> {
  const child = spawnLoginShell(home);
  if (child === undefined) return Promise.resolve(undefined);
  trackLiveLoginShell(child);
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const settle = (path: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      resolve(path);
    };
    child.on('error', () => settle(undefined));
    child.on('close', () => settle(undefined));
    const timer = setTimeout(() => {
      killLoginShellGroup(child);
      settle(undefined);
    }, LOGIN_PATH_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      const start = stdout.indexOf(LOGIN_PATH_MARK);
      if (start === -1) return;
      const end = stdout.indexOf(LOGIN_PATH_MARK, start + LOGIN_PATH_MARK.length);
      if (end !== -1) settle(stdout.slice(start + LOGIN_PATH_MARK.length, end));
    });
  });
}

async function retiredEntryFindsServer(
  entry: unknown,
  home: string | undefined,
  options: ProbeOwnManagedEditorMcpEntryOptions,
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const pathCommand = PATH_FALLBACK_LINE.exec(launcherScript(entry) ?? '')?.[1];
  if (pathCommand === undefined) return true;
  const launcherHome = home ?? homedir();
  const { user, system } = unixLauncherPaths(currentDesktopProduct(), launcherHome);
  if ([user, ...(options.systemBundlePaths ?? system)].some(isRunnableFile)) return true;
  const loginPath = await readLoginShellPath(launcherHome);
  return loginPath !== undefined && commandOnPath(pathCommand, loginPath);
}

export function ownServerMatcherFor(editorId: EditorId): (entry: unknown) => boolean {
  if (editorId === 'opencode') return openCodeEntryRunsOwnManagedServer;
  return entryRunsOwnManagedServer;
}

export async function probeOwnManagedEditorMcpEntry(
  editorId: EditorId,
  cwd: string,
  home?: string,
  options: ProbeOwnManagedEditorMcpEntryOptions = {},
): Promise<OwnManagedMcpEntryHit | null> {
  const target = EDITOR_TARGETS[editorId];
  const runsOwnServer = ownServerMatcherFor(editorId);
  const surfaces: Array<{ scope: 'project' | 'user'; configPath: string }> = [];
  const brainPath = target.projectConfigPath?.(cwd);
  if (brainPath !== undefined) surfaces.push({ scope: 'project', configPath: brainPath });
  try {
    surfaces.push({ scope: 'user', configPath: target.configPath(cwd, home) });
  } catch {}
  const current = target.serverName(cwd);
  const names = [current, ...retiredMcpServerNames()];
  for (const surface of surfaces) {
    for (const name of names) {
      const found = classifyExistingMcpEntry(target, cwd, home, surface.configPath, name);
      if (found.kind !== 'present' || !runsOwnServer(found.entry)) continue;
      if (name === current || (await retiredEntryFindsServer(found.entry, home, options))) {
        return { editorId, scope: surface.scope, configPath: surface.configPath };
      }
    }
  }
  return null;
}

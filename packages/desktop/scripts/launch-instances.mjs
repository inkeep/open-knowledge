#!/usr/bin/env node

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { readServerLock, resolveLockDir } from '@inkeep/openknowledge-server';

if (process.platform !== 'darwin') {
  console.error('launch-instances: this development helper is macOS-only because it uses `open`.');
  process.exit(1);
}

function parseArgs(argv) {
  const pairs = [];
  let appPath = process.env.OK_DESKTOP_APP ?? null;
  let userDataRoot = join(homedir(), '.openknowledge', 'instances');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app') {
      appPath = argv[++i];
    } else if (arg === '--user-data-root') {
      userDataRoot = expandHome(argv[++i]);
    } else if (arg.includes('=')) {
      const idx = arg.indexOf('=');
      const name = arg.slice(0, idx);
      const brain = arg.slice(idx + 1);
      if (!name || !brain)
        throw new Error(`Bad instance spec "${arg}" (expected <name>=<projectPath>)`);
      pairs.push({ name, project: resolve(expandHome(brain)) });
    } else {
      throw new Error(`Unrecognized argument "${arg}"`);
    }
  }
  return { pairs, appPath, userDataRoot };
}

function expandHome(p) {
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
}

function resolveAppPath(flagPath) {
  if (flagPath) {
    const abs = resolve(expandHome(flagPath));
    if (!existsSync(abs)) throw new Error(`--app path not found: ${abs}`);
    return abs;
  }
  const pkgRoot = resolve(import.meta.dirname, '..');
  const candidate = join(pkgRoot, 'dist-desktop', 'mac-arm64', 'OpenKnowledge.app');
  if (!existsSync(candidate)) {
    throw new Error(
      `No built app at ${candidate}.\n` +
        `Build it first:  pnpm run build:dir:official   (from packages/desktop)\n` +
        `or pass an explicit --app <path> / set OK_DESKTOP_APP, such as\n` +
        `--app dist-desktop/mac-arm64/OpenKnowledge-OSS.app after pnpm run build:dir.`,
    );
  }
  return candidate;
}

function ensureGitRepo(brain) {
  if (!existsSync(brain)) mkdirSync(brain, { recursive: true });
  if (existsSync(join(brain, '.git'))) return;
  execFileSync('git', ['-C', brain, 'init', '-q']);
}

function emptyState() {
  return {
    lastOpenedProject: null,
    versionPendingInstall: null,
    attemptedInstall: null,
    lastSeenVersion: null,
    lastSuccessfulCheckAt: null,
    stuckHintShown: false,
    dismissedRepairForBundle: null,
    projectSessions: {},
    schemaVersion: 1,
    lastUsedBrainParent: null,
    pendingWindowRestore: null,
    spellCheckEnabled: true,
  };
}

function seedState(userDataDir, brain, name) {
  mkdirSync(userDataDir, { recursive: true });
  const statePath = join(userDataDir, 'state.json');
  let state = emptyState();
  if (existsSync(statePath)) {
    try {
      state = { ...state, ...JSON.parse(readFileSync(statePath, 'utf-8')) };
    } catch {}
  }
  const now = new Date().toISOString();
  const recents = Array.isArray(state.recentBrains)
    ? state.recentBrains
    : Array.isArray(state.recentProjects)
      ? state.recentProjects
      : [];
  const withoutThis = recents.filter((r) => r && r.path !== brain);
  const seeded = [{ path: brain, name, lastOpenedAt: now }, ...withoutThis].slice(0, 20);
  state.recentBrains = seeded;
  delete state.recentProjects;
  state.lastOpenedProject = brain;
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return statePath;
}

function launch(appPath, userDataDir) {
  const child = spawn('open', ['-n', appPath, '--args', `--user-data-dir=${userDataDir}`], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

async function waitForServerLock(brain, timeoutMs = 30000) {
  const lockDir = resolveLockDir(brain);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readServerLock(lockDir) !== null) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  const { pairs, appPath, userDataRoot } = parseArgs(process.argv.slice(2));
  if (pairs.length === 0) {
    console.error(
      'Usage: node scripts/launch-instances.mjs <name>=<projectPath> [<name>=<projectPath> ...]',
    );
    process.exit(2);
  }
  const app = resolveAppPath(appPath);
  console.log(`app: ${app}`);
  for (const { name, project: brain } of pairs) {
    const userDataDir = isAbsolute(userDataRoot)
      ? join(userDataRoot, name)
      : resolve(userDataRoot, name);
    ensureGitRepo(brain);
    seedState(userDataDir, brain, name);
    launch(app, userDataDir);
    process.stdout.write(`launched "${name}" -> ${brain}  (userData: ${userDataDir}) … `);
    const ready = await waitForServerLock(brain);
    console.log(ready ? 'ready' : 'still booting (continuing)');
  }
  console.log(
    `\n${pairs.length} instance(s) launched. Each runs independently; quit a window to stop it.`,
  );
}

main().catch((err) => {
  console.error(`launch-instances: ${err.message}`);
  process.exit(1);
});

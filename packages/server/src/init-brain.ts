import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR, WORKTREES_DIRNAME } from '@inkeep/openknowledge-core';
import {
  brainStateIsExternal,
  brainStateRoot,
  recordBrainStateFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { brainSettingsFilePath } from '@inkeep/openknowledge-core/server';
import { tracedMkdirSync, tracedWriteFileSync } from './fs-traced.ts';
import { assertSafeBrainRoot } from './home-brain-root.ts';

export const CONFIG_FILENAME = 'config.yml';

class SymlinkRefusedError extends Error {
  constructor(filePath: string, label: string) {
    super(
      `Refusing to follow symlink at ${label} (${filePath}). ` +
        `An untrusted upstream may have committed this symlink to redirect writes outside the project. ` +
        `Remove the symlink and re-run.`,
    );
    this.name = 'SymlinkRefusedError';
  }
}

function assertNotSymlink(filePath: string, label: string): void {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new SymlinkRefusedError(filePath, label);
  }
}

export function buildConfigYmlContent(): string {
  return `# OpenKnowledge brain settings
#
# The settings in this file apply to everyone who opens this brain. A setting
# this file does not set uses its built-in default. Write each setting nested
# under the parts of its name, for example:
#
#   validation:
#     links: off


# --- Content ---------------------------------------------------------------
# Path exclusions come from .gitignore (at the brain root and in any folder),
# Git's info/exclude and core.excludesFile, plus built-in skips for tool caches
# and secrets.


# --- Suggested lifecycle (optional pattern) --------------------------------
# Brains that want an explicit knowledge-maturation flow can organize as
# three tiers within the brain folder — create the subfolders
# only when you need them:
#
#   1. external-sources/  — raw content fetched from URLs, PDFs. No analysis,
#                           just preservation.
#   2. research/          — analysis and synthesis. Provisional findings,
#                           trade-offs, open questions.
#   3. articles/          — canonical knowledge. Promote research -> articles
#                           once decisions are made.
#
# This is a pattern, not a requirement. Projects with existing layouts
# (\`specs/\`, \`reports/\`, \`docs/\`, etc.) should use those; the lifecycle
# exists as mental scaffolding, not as enforced filesystem structure.


# --- Server ----------------------------------------------------------------
# The server listens only on this machine (127.0.0.1). The port is chosen per
# run with the \`--port\` flag of \`openknowledge start\`; a free port is
# allocated when it is unset.
`;
}

function writeIfMissing(filePath: string, content: string, label: string): boolean {
  assertNotSymlink(filePath, label);
  if (existsSync(filePath)) return false;
  tracedWriteFileSync(filePath, content, 'utf-8');
  return true;
}

function ensureGitignoreEntries(
  filePath: string,
  scaffoldContent: string,
  label = `${OPENKNOWLEDGE_DIR}/.gitignore`,
): 'created' | 'updated' | 'unchanged' {
  assertNotSymlink(filePath, label);
  if (!existsSync(filePath)) {
    tracedWriteFileSync(filePath, scaffoldContent, 'utf-8');
    return 'created';
  }
  const required = scaffoldContent
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  const existing = readFileSync(filePath, 'utf-8');
  const present = new Set(existing.split('\n').map((l) => l.trim()));
  const missing = required.filter((l) => !present.has(l));
  if (missing.length === 0) return 'unchanged';
  const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  tracedWriteFileSync(filePath, `${existing}${sep}${missing.join('\n')}\n`, 'utf-8');
  return 'updated';
}

const OPENKNOWLEDGE_GITIGNORE_CONTENT = `# ${OPENKNOWLEDGE_DIR}/local/ holds per-machine runtime state. Anything inside is
# machine-local and never committed. New runtime files (caches, locks,
# manifests, telemetry, error logs) are auto-ignored — no edit needed here.
${LOCAL_DIR}/

# ${OPENKNOWLEDGE_DIR}/worktrees/ holds git worktrees created from the desktop worktree
# selector — per-machine checkouts, never committed (WORKTREES_PARENT_DIR in
# @inkeep/openknowledge-core). Worktree creation also appends this path to
# .git/info/exclude so projects whose committed rule predates it stay clean.
${WORKTREES_DIRNAME}/
`;

export interface InitContentResult {
  created: string[];
  updated: string[];
  skipped: string[];
}

export function initContent(brainDir: string): InitContentResult {
  assertSafeBrainRoot(brainDir);
  const configDir = resolve(brainStateRoot(brainDir), OPENKNOWLEDGE_DIR);
  if (brainStateIsExternal(brainDir)) {
    const existed = existsSync(configDir);
    tracedMkdirSync(configDir, { recursive: true, mode: cloudStateDirectoryMode(configDir) });
    recordBrainStateFolder(brainDir);
    return { created: existed ? [] : [`${OPENKNOWLEDGE_DIR}/`], updated: [], skipped: [] };
  }
  const created: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  assertNotSymlink(configDir, `${OPENKNOWLEDGE_DIR}/`);
  tracedMkdirSync(configDir, { recursive: true });

  const gitignoreAction = ensureGitignoreEntries(
    join(configDir, '.gitignore'),
    OPENKNOWLEDGE_GITIGNORE_CONTENT,
  );
  if (gitignoreAction === 'created') {
    created.push('.gitignore');
  } else if (gitignoreAction === 'updated') {
    updated.push('.gitignore');
  } else {
    skipped.push('.gitignore');
  }

  if (
    writeIfMissing(
      brainSettingsFilePath(brainDir),
      buildConfigYmlContent(),
      `${OPENKNOWLEDGE_DIR}/${CONFIG_FILENAME}`,
    )
  ) {
    created.push(CONFIG_FILENAME);
  } else {
    skipped.push(CONFIG_FILENAME);
  }

  return { created, updated, skipped };
}

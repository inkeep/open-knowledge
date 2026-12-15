import { dirname, join } from 'node:path';
import type { GitCoverageDiscovery, GitRefStorage } from './discovery.ts';
import type { GitBindingPolicy } from './policy.ts';

type GitWatchRole =
  | 'git-entry'
  | 'gitmodules'
  | 'head'
  | 'index'
  | 'worktree-link'
  | 'config'
  | 'packed-refs'
  | 'branch-ref'
  | 'reftable';

export interface GitWatchTarget {
  readonly path: string;
  readonly role: GitWatchRole;
}

const MAX_ANCESTOR_ENTRIES = 64;
const BRANCH_REF_PREFIX = 'refs/heads/';

interface WatchedRepository {
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly refStorage: GitRefStorage | null;
  readonly refs: readonly string[];
}

export function gitWatchTargets(
  rootPath: string,
  policy: GitBindingPolicy | null,
  discovery: GitCoverageDiscovery | null,
): GitWatchTarget[] {
  const targets = new Map<string, GitWatchRole>();
  const add = (path: string, role: GitWatchRole): void => {
    if (!targets.has(path)) targets.set(path, role);
  };

  let cursor = rootPath;
  for (let level = 0; level <= MAX_ANCESTOR_ENTRIES; level++) {
    add(join(cursor, '.git'), 'git-entry');
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  for (const repository of watchedRepositories(policy, discovery)) {
    add(join(repository.worktreeRoot, '.git'), 'git-entry');
    add(join(repository.worktreeRoot, '.gitmodules'), 'gitmodules');
    add(join(repository.gitDir, 'HEAD'), 'head');
    add(join(repository.gitDir, 'index'), 'index');
    add(join(repository.gitDir, 'commondir'), 'worktree-link');
    add(join(repository.gitDir, 'gitdir'), 'worktree-link');
    add(join(repository.commonDir, 'config'), 'config');
    add(join(repository.commonDir, 'packed-refs'), 'packed-refs');
    for (const ref of repository.refs) {
      add(join(repository.commonDir, ...ref.split('/')), 'branch-ref');
    }
    if (repository.refStorage !== 'files') {
      add(join(repository.commonDir, 'reftable'), 'reftable');
      add(join(repository.gitDir, 'reftable'), 'reftable');
    }
  }

  for (const finding of discovery?.submodules ?? []) {
    add(join(finding.parentWorktreeRoot, '.gitmodules'), 'gitmodules');
    add(join(finding.parentGitDir, 'index'), 'index');
    add(join(finding.parentGitDir, 'HEAD'), 'head');
    add(join(finding.parentWorktreeRoot, ...finding.pathInParent.split('/'), '.git'), 'git-entry');
  }

  return [...targets.entries()]
    .map(([path, role]) => ({ path, role }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function watchedRepositories(
  policy: GitBindingPolicy | null,
  discovery: GitCoverageDiscovery | null,
): WatchedRepository[] {
  const repositories: WatchedRepository[] = [];
  for (const association of discovery?.associations ?? []) {
    const approved = policy?.associations.find(
      (entry) => entry.coverageRoot === association.coverageRoot,
    );
    const refs = new Set<string>();
    if (association.head.kind === 'branch') refs.add(association.head.ref);
    if (approved !== undefined) refs.add(approved.branchRef);
    repositories.push({
      worktreeRoot: association.worktreeRoot,
      gitDir: association.gitDir,
      commonDir: association.commonDir,
      refStorage: association.refStorage,
      refs: [...refs].filter((ref) => ref.startsWith(BRANCH_REF_PREFIX)),
    });
  }
  for (const approved of policy?.associations ?? []) {
    repositories.push({
      worktreeRoot: approved.worktreeRoot,
      gitDir: approved.gitDir,
      commonDir: approved.commonDir,
      refStorage: null,
      refs: [approved.branchRef],
    });
  }
  return repositories;
}

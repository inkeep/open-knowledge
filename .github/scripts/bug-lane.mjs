import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  parseBumpVerdicts,
  realGit,
  recordBumpVerdicts,
  serializeBumpVerdicts,
  withBumpVerdicts,
} from '../../scripts/compute-stable-version.mjs';
import { gitCleanEnv } from '../../scripts/git-clean-env.mjs';
import { describeHold, evaluatePick, gitReader, SHALLOW_BOUNDARY } from './release-hold.mjs';
import { lineMajor, lineTagsNewestFirst } from './release-line.mjs';
import { makeResolveChangesetPrUrl, makeResolveIssuesForUrl } from './select-beta-to-promote.mjs';
import {
  createShippedFixCheck,
  refusalHeadline,
  unpublishedBaseReason,
} from './shipped-fix-containment.mjs';

const DEFAULT_LINK_REPO = 'inkeep/agents-private';
const BUG_LABEL = 'Bug';

export async function evaluateBugLane({
  pendingChangesets = [],
  isInStable,
  resolveChangesetPrUrl,
  resolveIssuesForUrl,
  bugLabel = BUG_LABEL,
}) {
  const warnings = [];
  if (pendingChangesets.length === 0) {
    return { fixRefs: [], perCommit: [], warnings, reason: 'no-pending-changesets' };
  }

  const byCommit = new Map();
  for (const cs of pendingChangesets) {
    if (!cs?.addingSha) {
      warnings.push(`no-adding-commit ${cs?.id ?? '?'}`);
      continue;
    }
    if (!byCommit.has(cs.addingSha)) {
      byCommit.set(cs.addingSha, {
        sha: cs.addingSha,
        subject: cs.addingSubject ?? '',
        changesets: [],
      });
    }
    byCommit.get(cs.addingSha).changesets.push(cs);
  }

  const wanted = String(bugLabel).toLowerCase();
  const perCommit = [];
  const fixRefs = [];

  for (const commit of byCommit.values()) {
    const entry = {
      sha: commit.sha,
      subject: commit.subject,
      changesets: commit.changesets.map((c) => c.id),
      qualifies: false,
      reason: null,
      linkedIssues: [],
    };
    perCommit.push(entry);

    let contained;
    try {
      contained = isInStable(commit.sha);
    } catch (err) {
      warnings.push(`containment-error ${commit.sha}: ${err.message}`);
      entry.reason = 'containment-error';
      continue;
    }
    if (contained) {
      entry.reason = 'already-in-stable';
      continue;
    }

    if (!commit.changesets.every((c) => c.bump === 'patch')) {
      entry.reason = 'not-patch-only';
      continue;
    }

    for (const cs of commit.changesets) {
      let url;
      try {
        url = resolveChangesetPrUrl(cs.id);
      } catch (err) {
        warnings.push(`changeset-pr-error ${cs.id}: ${err.message}`);
        continue;
      }
      if (!url) {
        warnings.push(`changeset-pr-unresolved ${cs.id}`);
        continue;
      }
      let resolved;
      try {
        resolved = await resolveIssuesForUrl(url);
      } catch (err) {
        warnings.push(`issues-error ${url}: ${err.message}`);
        continue;
      }
      if (resolved?.unresolvable) {
        warnings.push(`issues-unresolvable ${url}: ${resolved.unresolvable}`);
        continue;
      }
      for (const issue of resolved?.issues ?? []) {
        const labels = Array.isArray(issue?.labels) ? issue.labels : [];
        if (labels.some((name) => String(name).toLowerCase() === wanted)) {
          entry.linkedIssues.push(issue?.identifier || url);
        }
      }
    }

    if (entry.linkedIssues.length === 0) {
      entry.reason = 'not-bug-linked';
      continue;
    }

    entry.qualifies = true;
    entry.reason = 'patch-only-and-bug-linked';
    fixRefs.push(commit.sha);
  }

  return {
    fixRefs,
    perCommit,
    warnings,
    reason: fixRefs.length > 0 ? 'candidates' : 'no-qualifying-fixes',
  };
}

export function holdBugLaneBatch({ stable, check }) {
  const unpublished = unpublishedBaseReason({
    latestStableTag: stable,
    publishedTags: check.publishedStableTags(),
  });
  if (unpublished !== null) return unpublished;
  const verdict = check.evaluate(`refs/tags/${stable}`);
  if (verdict.ok) return null;
  return `${refusalHeadline(verdict, stable)} point-release.yml refuses a point release over ${stable} unless its batch also carries those fixes.`;
}

export function screenPicksForReleaseHold({ fixRefs, evaluate }) {
  const admitted = [];
  const log = [];
  for (const ref of fixRefs) {
    let verdict;
    try {
      verdict = evaluate(ref);
    } catch (err) {
      if (err?.code !== SHALLOW_BOUNDARY) {
        throw new Error(
          `the release-hold check failed on ${ref}, so this tick hands nothing to verify: ${err.message}`,
          {
            cause: err,
          },
        );
      }
      log.push(
        `::warning::bug-lane: holding ${ref} this tick, because the release-hold check could not decide: ${err.message}`,
      );
      continue;
    }
    if (verdict.held) {
      log.push(`::warning::bug-lane: holding ${ref}: ${describeHold(verdict)}`);
      continue;
    }
    log.push(`bug-lane: ${describeHold(verdict)}`);
    admitted.push(ref);
  }
  return { fixRefs: admitted, log };
}

export function ticketsByRef(result, refs = result.fixRefs) {
  const out = {};
  for (const c of result.perCommit) {
    if (c.qualifies && refs.includes(c.sha) && c.linkedIssues.length > 0)
      out[c.sha] = [...c.linkedIssues];
  }
  return out;
}

function runGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', env: gitCleanEnv() });
}

function realNewestStableTag() {
  return lineTagsNewestFirst({ major: lineMajor() }).stable[0] ?? null;
}

function describeSpawnFailure(result) {
  const outcome = result.signal
    ? `killed by ${result.signal}`
    : result.status === null
      ? 'no exit status'
      : `exit ${result.status}`;
  const detail = [result.error?.message, String(result.stderr ?? '').trim()]
    .filter(Boolean)
    .join('; ');
  return detail ? `${outcome} (${detail})` : outcome;
}

export function makeIsInStable(
  stable,
  git = (args) => spawnSync('git', args, { encoding: 'utf8', env: gitCleanEnv() }),
) {
  return (sha) => {
    const ancestry = git(['merge-base', '--is-ancestor', sha, stable]);
    if (ancestry.status === 0) return true;
    if (ancestry.status !== 1) {
      throw new Error(
        `git merge-base --is-ancestor ${sha} ${stable} failed: ${describeSpawnFailure(ancestry)}`,
      );
    }
    const equivalent = git(['cherry', stable, sha, `${sha}^`]);
    if (equivalent.status !== 0) return false;
    return String(equivalent.stdout || '')
      .trimStart()
      .startsWith('-');
  };
}

export function readPendingBumps(git) {
  const verdicts = new Map();
  const reading = recordBumpVerdicts(git, verdicts);
  for (const id of git.changesetIds('HEAD')) reading.bumpTypeOf('HEAD', id);
  return verdicts;
}

function realPendingChangesets(git) {
  const ids = git.changesetIds('HEAD');

  const entries = [];
  for (const id of ids) {
    const bump = git.bumpTypeOf('HEAD', id);
    const line = runGit([
      'log',
      '--diff-filter=A',
      '-1',
      '--format=%H%x1f%ct%x1f%s',
      '--',
      `.changeset/${id}.md`,
    ]).trim();
    const [sha, commitTime, subject] = line.split('\x1f');
    entries.push({
      id,
      bump,
      addingSha: sha || null,
      addingTime: Number(commitTime) || 0,
      addingSubject: subject ?? '',
    });
  }
  entries.sort((a, b) => a.addingTime - b.addingTime);
  return entries;
}

function readBumpsMain() {
  const verdicts = readPendingBumps(realGit);
  console.log(`bug-lane: read the bump of ${verdicts.size} pending changeset(s).`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `bump_verdicts=${serializeBumpVerdicts(verdicts)}\n`);
  }
}

async function main() {
  if (process.argv[2] === '--read-bumps') {
    readBumpsMain();
    return;
  }

  const git =
    process.env.BUMP_VERDICTS === undefined
      ? realGit
      : withBumpVerdicts(realGit, parseBumpVerdicts(process.env.BUMP_VERDICTS));
  const stable = realNewestStableTag();
  if (!stable) {
    console.log('::notice::bug-lane: no stable tag exists yet; nothing to point-release over.');
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, 'fix_refs=\nstable=\n');
    return;
  }

  const result = await evaluateBugLane({
    pendingChangesets: realPendingChangesets(git),
    isInStable: makeIsInStable(stable),
    resolveChangesetPrUrl: makeResolveChangesetPrUrl(process.env.LINK_REPO || DEFAULT_LINK_REPO),
    resolveIssuesForUrl: makeResolveIssuesForUrl(process.env.LINEAR_API_KEY),
  });

  for (const w of result.warnings) console.log(`::warning::bug-lane: ${w}`);
  for (const c of result.perCommit) {
    console.log(
      `::notice::bug-lane: ${c.sha.slice(0, 9)} "${c.subject.slice(0, 72)}" -> ${c.reason}` +
        `${c.linkedIssues.length > 0 ? ` [${c.linkedIssues.join(', ')}]` : ''}`,
    );
  }
  console.log(
    result.fixRefs.length > 0
      ? `::notice::bug-lane: ${result.fixRefs.length} qualifying fix(es) over ${stable}: ${result.fixRefs.join(', ')}`
      : `::notice::bug-lane: no qualifying fixes this tick (${result.reason}).`,
  );

  const holdGit = gitReader();
  const screened = screenPicksForReleaseHold({
    fixRefs: result.fixRefs,
    evaluate: (ref) => evaluatePick({ candidate: ref, git: holdGit }),
  });
  for (const line of screened.log) console.log(line);
  const fixRefs = screened.fixRefs;

  const held =
    fixRefs.length > 0 ? holdBugLaneBatch({ stable, check: createShippedFixCheck() }) : null;
  if (held !== null) {
    console.log(
      `::notice::bug-lane: holding ${fixRefs.length} qualifying fix(es) this tick, so no point release is attempted. ${held}`,
    );
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `fix_refs=${held === null ? fixRefs.join(',') : ''}`,
        `stable=${stable}`,
        `fix_tickets=${held === null ? JSON.stringify(ticketsByRef(result, fixRefs)) : '{}'}`,
        '',
      ].join('\n'),
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`::error::bug-lane: ${err.message}`);
    process.exit(1);
  });
}

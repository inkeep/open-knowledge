import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { computeStablePromotion, withBumpVerdicts } from '../../scripts/compute-stable-version.mjs';
import { gitCleanEnv } from '../../scripts/git-clean-env.mjs';
import { configureTestGitRepository } from '../../test-support/configure-git-fixture.test-helper.ts';
import { expectNoAutomaticGitMaintenance } from './git-fixture-maintenance.test-helper.mjs';
import { RELEASE_HOLD_SENTINEL } from './release-hold.mjs';
import {
  evaluateFastTier,
  makeResolveChangesetPrUrl,
  makeResolveIssuesForUrl,
  memoizeVerdicts,
  readUnshippedBumps,
  resolveTier,
  screenReleaseHold,
  screenShippedFixes,
  selectPromotion,
} from './select-beta-to-promote.mjs';

const NOW = Date.parse('2026-07-08T20:00:00Z');
const SOAK = 86400;
const SOAKED = '2026-07-07T14:00:00Z';
const FRESH = '2026-07-08T17:00:00Z';

function meta({ isDraft = false, publishedAt = SOAKED, dmg = true, manifest = true } = {}) {
  const assets = [];
  if (dmg) assets.push({ name: 'OpenKnowledge-universal.dmg' });
  if (manifest) assets.push({ name: 'beta-mac.yml' });
  return { isDraft, publishedAt, assets };
}

function fetcher(map) {
  return (tag) => {
    if (!(tag in map)) return null;
    if (map[tag] === 'THROW') throw new Error('simulated non-404 infra error');
    return map[tag];
  };
}

const shippedNone = () => false;
const shippedIn = (...tags) => {
  const set = new Set(tags);
  return (t) => set.has(t);
};

const select = (over) =>
  selectPromotion({ isAlreadyShipped: shippedNone, soakSeconds: SOAK, nowMs: NOW, ...over });

describe('selectPromotion', () => {
  test('a recovered old draft earns a full day from installer publication, not creation', () => {
    const tag = 'v0.78.0-beta.6';
    const createdAt = '2026-06-01T00:00:00Z';
    const fetchReleaseMeta = fetcher({
      [tag]: { ...meta({ publishedAt: new Date(NOW).toISOString() }), createdAt },
    });
    const options = { betaTags: [tag], fetchReleaseMeta };
    expect(select({ ...options, nowMs: NOW + SOAK * 1000 - 1 })).toEqual({ kind: 'none' });
    expect(select({ ...options, nowMs: NOW + SOAK * 1000 })).toEqual({
      kind: 'select',
      target: tag,
      tier: 'soak',
    });
  });

  test('reaches back to the latest soaked beta when the head is under-soaked', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.6': meta({ publishedAt: FRESH }),
        'v0.10.0-beta.5': meta({ publishedAt: SOAKED }),
      }),
    });
    expect(r).toEqual({ kind: 'select', target: 'v0.10.0-beta.5', tier: 'soak' });
  });

  test('selects the head when the head itself is soaked', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.6': meta({ publishedAt: SOAKED }),
        'v0.10.0-beta.5': meta({ publishedAt: SOAKED }),
      }),
    });
    expect(r).toEqual({ kind: 'select', target: 'v0.10.0-beta.6', tier: 'soak' });
  });

  test('selects the newest soaked UNSHIPPED beta, even across a version boundary', () => {
    const r = select({
      betaTags: ['v0.31.0-beta.1', 'v0.31.0-beta.0', 'v0.30.1-beta.8'],
      fetchReleaseMeta: fetcher({
        'v0.31.0-beta.1': meta({ publishedAt: FRESH }),
        'v0.31.0-beta.0': meta({ publishedAt: SOAKED }),
        'v0.30.1-beta.8': meta({ publishedAt: SOAKED }),
      }),
    });
    expect(r).toEqual({ kind: 'select', target: 'v0.31.0-beta.0', tier: 'soak' });
  });

  test('stops at the first already-shipped beta and never reaches an older cycle', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.9.0-beta.3'],
      isAlreadyShipped: shippedIn('v0.10.0-beta.6'),
      fetchReleaseMeta: fetcher({
        'v0.9.0-beta.3': meta({ publishedAt: SOAKED }),
      }),
    });
    expect(r).toEqual({ kind: 'none' });
  });

  test('skips a draft head and promotes the older soaked beta', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.6': meta({ isDraft: true, publishedAt: SOAKED }),
        'v0.10.0-beta.5': meta({ publishedAt: SOAKED }),
      }),
    });
    expect(r).toEqual({ kind: 'select', target: 'v0.10.0-beta.5', tier: 'soak' });
  });

  test('skips a head missing the DMG asset', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.6': meta({ dmg: false }),
        'v0.10.0-beta.5': meta(),
      }),
    });
    expect(r.target).toBe('v0.10.0-beta.5');
  });

  test('skips a head missing the mac.yml manifest', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.6': meta({ manifest: false }),
        'v0.10.0-beta.5': meta(),
      }),
    });
    expect(r.target).toBe('v0.10.0-beta.5');
  });

  test('treats a 404 (null) as no-release-yet and considers the next-older beta', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.5': meta(),
      }),
    });
    expect(r.target).toBe('v0.10.0-beta.5');
  });

  test('returns none when nothing is soaked', () => {
    const r = select({
      betaTags: ['v0.10.0-beta.2', 'v0.10.0-beta.1'],
      fetchReleaseMeta: fetcher({
        'v0.10.0-beta.2': meta({ publishedAt: FRESH }),
        'v0.10.0-beta.1': meta({ publishedAt: FRESH }),
      }),
    });
    expect(r).toEqual({ kind: 'none' });
  });

  test('propagates a non-404 infra error instead of skipping the candidate (fail loud)', () => {
    expect(() =>
      select({
        betaTags: ['v0.10.0-beta.6', 'v0.10.0-beta.5'],
        fetchReleaseMeta: fetcher({
          'v0.10.0-beta.6': 'THROW',
          'v0.10.0-beta.5': meta(),
        }),
      }),
    ).toThrow(/infra error/);
  });
});

describe('fast tier (FR5a) — DMG-smoke-gated early promotion', () => {
  const TAGS = ['v0.10.0-beta.6', 'v0.10.0-beta.5', 'v0.10.0-beta.4'];
  const metas = fetcher({
    'v0.10.0-beta.6': meta({ publishedAt: FRESH }),
    'v0.10.0-beta.5': meta({ publishedAt: FRESH }),
    'v0.10.0-beta.4': meta({ publishedAt: SOAKED }),
  });
  const fastTierOn = () => true;

  function run(over = {}) {
    const logs = [];
    const smokeCalls = [];
    const result = select({
      betaTags: TAGS,
      fetchReleaseMeta: metas,
      log: (m) => logs.push(m),
      ...over,
      smokeBeta: over.smokeBeta
        ? (tag) => {
            smokeCalls.push(tag);
            return over.smokeBeta(tag);
          }
        : undefined,
    });
    return { result, logs, smokeCalls };
  }

  test('is inert by default: same selection as today, and the smoke is never invoked', () => {
    const { result, smokeCalls } = run({ smokeBeta: () => 'pass' });
    expect(result).toEqual({ kind: 'select', target: 'v0.10.0-beta.4', tier: 'soak' });
    expect(smokeCalls).toEqual([]);
  });

  test('a passing DMG smoke promotes the under-soaked head on the fast tier', () => {
    const { result, smokeCalls } = run({
      qualifiesForFastTier: fastTierOn,
      smokeBeta: () => 'pass',
    });
    expect(result).toEqual({ kind: 'select', target: 'v0.10.0-beta.6', tier: 'fast' });
    expect(smokeCalls).toEqual(['v0.10.0-beta.6']);
  });

  test('a failing DMG smoke refuses the fast tier and leaves the 24h outcome untouched', () => {
    const { result, logs } = run({
      qualifiesForFastTier: fastTierOn,
      smokeBeta: () => 'fail',
    });
    const withoutFastTier = select({ betaTags: TAGS, fetchReleaseMeta: metas });
    expect(result).toEqual(withoutFastTier);
    expect(result).toEqual({ kind: 'select', target: 'v0.10.0-beta.4', tier: 'soak' });
    expect(logs.join('\n')).toContain('failed the smoke subset');
  });

  test('an infrastructure error refuses the fast tier and is distinguishable from a fail', () => {
    const failLogs = run({ qualifiesForFastTier: fastTierOn, smokeBeta: () => 'fail' }).logs;
    const errorLogs = run({ qualifiesForFastTier: fastTierOn, smokeBeta: () => 'error' }).logs;
    expect(errorLogs.join('\n')).toContain('infrastructure error');
    expect(errorLogs.join('\n')).not.toContain('failed the smoke subset');
    expect(failLogs.join('\n')).not.toContain('infrastructure error');
  });

  test('a thrown smoke never fails the job — it degrades to an error refusal', () => {
    const { result, logs } = run({
      qualifiesForFastTier: fastTierOn,
      smokeBeta: () => {
        throw new Error('runner exploded');
      },
    });
    expect(result).toEqual({ kind: 'select', target: 'v0.10.0-beta.4', tier: 'soak' });
    expect(logs.join('\n')).toContain('runner exploded');
  });

  test('an unrecognised verdict is treated as an error, never as a pass', () => {
    const { result } = run({ qualifiesForFastTier: fastTierOn, smokeBeta: () => 'probably fine' });
    expect(result.tier).toBe('soak');
  });

  test('the predicate can qualify one beta and not another', () => {
    const { result, smokeCalls } = run({
      qualifiesForFastTier: (tag) => tag === 'v0.10.0-beta.5',
      smokeBeta: () => 'pass',
    });
    expect(result).toEqual({ kind: 'select', target: 'v0.10.0-beta.5', tier: 'fast' });
    expect(smokeCalls).toEqual(['v0.10.0-beta.5']);
  });

  test('the fast tier never reaches back across an already-shipped boundary', () => {
    const { result, smokeCalls } = run({
      isAlreadyShipped: shippedIn('v0.10.0-beta.6'),
      qualifiesForFastTier: fastTierOn,
      smokeBeta: () => 'pass',
    });
    expect(result).toEqual({ kind: 'none' });
    expect(smokeCalls).toEqual([]);
  });
});

const FAST_CANDIDATE = 'v0.30.2-beta.3';
const STANDARD_TARGET = 'v0.30.1-beta.9';
const PR_URL = 'https://github.com/inkeep/agents-private/pull/2767';
const SHA_BETA = 'a'.repeat(40);
const SHA_STABLE = 'b'.repeat(40);

function deltaOf({ bump = 'patch', deltaIds = ['fix-a'] } = {}) {
  return {
    skip: false,
    stableVersion: '0.30.2',
    stableTag: 'v0.30.2',
    bump,
    deltaIds,
    deltaCount: deltaIds.length,
    betaSha: SHA_BETA,
    latestStableSha: SHA_STABLE,
  };
}

function prUrls(map) {
  return (id) => {
    if (map[id] === 'THROW') throw new Error('simulated git failure');
    return map[id] ?? null;
  };
}

function issueResolver(map) {
  return async (url) => {
    const entry = map[url];
    if (entry === 'THROW') {
      throw new Error('Linear GraphQL error (HTTP 400, RATELIMITED): too many requests');
    }
    if (entry === 'UNRESOLVABLE') return { unresolvable: 'no-linear-api-key' };
    return { issues: entry ?? [] };
  };
}

const BUG_ISSUE = [{ identifier: 'PRD-7490', labels: ['Bug', 'Performance'] }];

const soakTier = (over) =>
  evaluateFastTier({
    candidate: FAST_CANDIDATE,
    computeDelta: () => deltaOf(),
    resolveChangesetPrUrl: prUrls({ 'fix-a': PR_URL }),
    resolveIssuesForUrl: issueResolver({ [PR_URL]: BUG_ISSUE }),
    ...over,
  });

const armedTier = (verdict) =>
  resolveTier({ armed: true, verdict, standardTarget: STANDARD_TARGET, fastTarget: FAST_CANDIDATE })
    .tier;

describe('evaluateFastTier (soak tier)', () => {
  test('patch-only delta whose changeset resolves to a bug-labelled issue would take the fast tier', async () => {
    const r = await soakTier();
    expect(r.qualifies).toBe(true);
    expect(r.reason).toBe('patch-only-and-bug-linked');
    expect(r.bump).toBe('patch');
    expect(r.bugLinked).toBe(true);
    expect(r.linkedIssues).toEqual(['PRD-7490']);
    expect(r.warnings).toEqual([]);
    expect(armedTier(r)).toBe('fast');
  });

  test('a minor changeset in the delta stays on the standard tier even with a linked bug', async () => {
    const r = await soakTier({ computeDelta: () => deltaOf({ bump: 'minor' }) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('bump-not-patch');
    expect(r.bump).toBe('minor');
    expect(armedTier(r)).toBe('standard');
  });

  test('a patch-only delta with no changeset resolving to any issue stays on the standard tier', async () => {
    const r = await soakTier({ resolveIssuesForUrl: issueResolver({}) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('not-bug-linked');
    expect(r.bugLinked).toBe(false);
    expect(armedTier(r)).toBe('standard');
  });

  test('an issue without the bug label does not make the cut bug-linked', async () => {
    const r = await soakTier({
      resolveIssuesForUrl: issueResolver({
        [PR_URL]: [{ identifier: 'PRD-1', labels: ['Feature', 'Docs'] }],
      }),
    });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('not-bug-linked');
  });

  test('an unresolvable lookup degrades to standard with a warning naming the cause', async () => {
    const r = await soakTier({ resolveIssuesForUrl: issueResolver({ [PR_URL]: 'UNRESOLVABLE' }) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('not-bug-linked');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/issues-unresolvable/);
    expect(r.warnings[0]).toMatch(/no-linear-api-key/);
  });

  test('a throwing lookup degrades to standard with a warning and lets nothing escape', async () => {
    const r = await soakTier({ resolveIssuesForUrl: issueResolver({ [PR_URL]: 'THROW' }) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('not-bug-linked');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/issues-error/);
    expect(r.warnings[0]).toMatch(/RATELIMITED/);
  });

  test('a throwing changeset-to-PR resolution degrades rather than failing the tick', async () => {
    const r = await soakTier({ resolveChangesetPrUrl: prUrls({ 'fix-a': 'THROW' }) });
    expect(r.qualifies).toBe(false);
    expect(r.warnings[0]).toMatch(/changeset-pr-error fix-a/);
  });

  test('a major bump in the delta stays on the standard tier', async () => {
    const r = await soakTier({ computeDelta: () => deltaOf({ bump: 'major' }) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('bump-not-patch');
    expect(armedTier(r)).toBe('standard');
  });

  test('no fast candidate at all yields a distinguishable reason', async () => {
    const r = await soakTier({ candidate: '' });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('no-fast-candidate');
    expect(r.candidate).toBeNull();
    expect(r.bump).toBeNull();
  });

  test('one URL resolving to several issues is bug-linked when any one carries the label', async () => {
    const r = await soakTier({
      resolveIssuesForUrl: issueResolver({
        [PR_URL]: [
          { identifier: 'PRD-1', labels: ['Feature'] },
          { identifier: 'PRD-2', labels: ['Bug'] },
          { identifier: 'PRD-3', labels: [] },
        ],
      }),
    });
    expect(r.qualifies).toBe(true);
    expect(r.linkedIssues).toEqual(['PRD-2']);
  });

  test('a changeset whose adding commit carries no PR reference contributes no link and does not throw', async () => {
    const r = await soakTier({ resolveChangesetPrUrl: prUrls({}) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('not-bug-linked');
    expect(r.warnings).toEqual(['changeset-pr-unresolved fix-a']);
  });

  test('a skipped delta stays on the standard tier without crashing', async () => {
    const r = await soakTier({ computeDelta: () => ({ skip: true, reason: 'already shipped' }) });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('delta-skipped');
  });

  test('a bootstrap delta stays on the standard tier without crashing', async () => {
    const r = await soakTier({
      computeDelta: () => ({ skip: false, bootstrap: true, bump: null }),
    });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('delta-bootstrap');
  });

  test('a throwing delta computation degrades rather than failing the tick', async () => {
    const r = await soakTier({
      computeDelta: () => {
        throw new Error('git rev-parse failed');
      },
    });
    expect(r.qualifies).toBe(false);
    expect(r.reason).toBe('delta-error');
    expect(r.warnings[0]).toMatch(/delta-error/);
  });

  test('resolving several changesets collects links across all of them', async () => {
    const otherUrl = 'https://github.com/inkeep/agents-private/pull/2800';
    const r = await soakTier({
      computeDelta: () => deltaOf({ deltaIds: ['fix-a', 'fix-b'] }),
      resolveChangesetPrUrl: prUrls({ 'fix-a': PR_URL, 'fix-b': otherUrl }),
      resolveIssuesForUrl: issueResolver({
        [PR_URL]: [{ identifier: 'PRD-1', labels: ['Feature'] }],
        [otherUrl]: [{ identifier: 'PRD-2', labels: ['bug'] }],
      }),
    });
    expect(r.deltaCount).toBe(2);
    expect(r.qualifies).toBe(true);
    expect(r.linkedIssues).toEqual(['PRD-2']);
  });

  test('consumes computeStablePromotion output directly, so no second delta implementation exists', async () => {
    const fakeGit = {
      revParse: (ref) => (ref.startsWith('v0.30.2-beta') ? SHA_BETA : SHA_STABLE),
      newestStableTag: () => 'v0.30.1',
      changesetIds: (sha) =>
        sha === SHA_BETA ? ['already-shipped', 'fix-a'] : ['already-shipped'],
      isAncestor: () => false,
      bumpTypeOf: () => 'patch',
    };
    const r = await soakTier({ computeDelta: (tag) => computeStablePromotion(tag, fakeGit) });
    expect(r.bump).toBe('patch');
    expect(r.deltaCount).toBe(1);
    expect(r.qualifies).toBe(true);
    expect(armedTier(r)).toBe('fast');
  });
});

describe('resolveTier (soak tier)', () => {
  test('an unarmed workflow reports standard and the 24h target even when the predicate qualifies', async () => {
    const verdict = await soakTier();
    expect(verdict.qualifies).toBe(true);
    expect(
      resolveTier({
        armed: false,
        verdict,
        standardTarget: STANDARD_TARGET,
        fastTarget: FAST_CANDIDATE,
      }),
    ).toEqual({ tier: 'standard', target: STANDARD_TARGET, candidate: '' });
  });

  test('no verdict shape can reach the fast tier while unarmed', () => {
    const verdicts = [
      { qualifies: true },
      { qualifies: false },
      { qualifies: 'true' },
      { qualifies: 1 },
      {},
      null,
    ];
    for (const verdict of verdicts) {
      expect(
        resolveTier({
          armed: false,
          verdict,
          standardTarget: STANDARD_TARGET,
          fastTarget: FAST_CANDIDATE,
        }),
      ).toEqual({ tier: 'standard', target: STANDARD_TARGET, candidate: '' });
    }
  });

  test('an armed workflow nominates the fast candidate only on a strict qualifying verdict', () => {
    expect(
      resolveTier({
        armed: true,
        verdict: { qualifies: true },
        standardTarget: STANDARD_TARGET,
        fastTarget: FAST_CANDIDATE,
      }),
    ).toEqual({ tier: 'fast', target: STANDARD_TARGET, candidate: FAST_CANDIDATE });
    expect(
      resolveTier({
        armed: true,
        verdict: { qualifies: 'yes' },
        standardTarget: STANDARD_TARGET,
        fastTarget: FAST_CANDIDATE,
      }),
    ).toEqual({ tier: 'standard', target: STANDARD_TARGET, candidate: '' });
  });

  test('a qualifying verdict never moves the direct-dispatch target off the 24h selection', () => {
    const { target, candidate } = resolveTier({
      armed: true,
      verdict: { qualifies: true },
      standardTarget: '',
      fastTarget: FAST_CANDIDATE,
    });
    expect(target).toBe('');
    expect(candidate).toBe(FAST_CANDIDATE);
  });
});

const tempRepos = [];
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  while (tempRepos.length > 0) {
    rmSync(tempRepos.pop(), { recursive: true, force: true });
  }
});

function makeRepoWithChangesets(commits) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-fast-tier-'));
  tempRepos.push(dir);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...gitCleanEnv(),
          GIT_TRACE2_EVENT:
            args[0] === 'init' ? undefined : join(dir, '.git', 'fixture-maintenance.jsonl'),
        },
      },
    );
  git('init', '--quiet', '--initial-branch=main');
  configureTestGitRepository(dir, (args) => git(...args));
  execFileSync('mkdir', ['-p', join(dir, '.changeset')]);
  for (const { id, subject } of commits) {
    writeFileSync(
      join(dir, '.changeset', `${id}.md`),
      `---\n'@inkeep/openknowledge': patch\n---\n\n${id}\n`,
    );
    git('add', '--all');
    git('commit', '--quiet', '-m', subject);
  }
  return dir;
}

test('changeset fixture Git operations do not launch automatic maintenance', () => {
  const repository = makeRepoWithChangesets([{ id: 'fix', subject: 'fix: fixture' }]);
  expect(() => expectNoAutomaticGitMaintenance(repository)).not.toThrow();
});

describe('screenReleaseHold (no dispatch of a beta that carries the release hold)', () => {
  const verdict = (tag, held) => ({
    kind: 'tree',
    candidate: `refs/tags/${tag}`,
    sha: 'b'.repeat(40),
    path: RELEASE_HOLD_SENTINEL,
    held,
  });
  const screen = (verdicts, { target = 'v1.1.0-beta.0', fastTierCandidate = '' } = {}) => {
    const lines = [];
    const result = screenReleaseHold({
      target,
      fastTierCandidate,
      evaluate: (tag) => {
        const held = verdicts[tag];
        if (held instanceof Error) throw held;
        return verdict(tag, held);
      },
      log: (line) => lines.push(line),
    });
    return { result, lines };
  };

  test('a 24h selection without the sentinel is dispatched, and the log says the hold does not apply', () => {
    const { result, lines } = screen({ 'v1.1.0-beta.0': false });
    expect(result).toEqual({ target: 'v1.1.0-beta.0', fastTierCandidate: '' });
    expect(lines).toEqual([
      `v1.1.0-beta.0 (bbbbbbbbbbbb) does not carry ${RELEASE_HOLD_SENTINEL}, so the release hold does not apply.`,
    ]);
  });

  test('a 24h selection that carries the sentinel is not dispatched', () => {
    const { result, lines } = screen({ 'v1.1.0-beta.0': true });
    expect(result.target).toBe('');
    expect(lines[0]).toMatch(
      /^::warning::Not dispatching v1\.1\.0-beta\.0: v1\.1\.0-beta\.0 \(bbbbbbbbbbbb\) carries /,
    );
  });

  test('a 24h selection it cannot read fails the tick', () => {
    expect(() => screen({ 'v1.1.0-beta.0': new Error('git ls-tree failed') })).toThrow(
      'git ls-tree failed',
    );
  });

  test('a fast-tier candidate that carries the sentinel, or that it cannot read, is not smoked', () => {
    expect(
      screen({ 'v1.1.0-beta.1': true }, { target: '', fastTierCandidate: 'v1.1.0-beta.1' }).result,
    ).toEqual({
      target: '',
      fastTierCandidate: '',
    });
    const unreadable = screen(
      { 'v1.1.0-beta.1': new Error('boom') },
      { target: '', fastTierCandidate: 'v1.1.0-beta.1' },
    );
    expect(unreadable.result.fastTierCandidate).toBe('');
    expect(unreadable.lines[0]).toContain('the release-hold check could not decide (boom)');
    expect(
      screen({ 'v1.1.0-beta.1': false }, { target: '', fastTierCandidate: 'v1.1.0-beta.1' }).result
        .fastTierCandidate,
    ).toBe('v1.1.0-beta.1');
  });
});

describe('screenShippedFixes (no dispatch promote-stable would refuse)', () => {
  const refused = (candidate) => ({
    ok: false,
    candidate,
    uncovered: [
      {
        sha: 'a'.repeat(40),
        subject: 'fix: shipped on stable (#300)',
        pr: '300',
        stables: ['v1.0.1'],
      },
    ],
  });
  const admitted = (candidate) => ({ ok: true, candidate, uncovered: [] });
  const recorder = (verdicts) => {
    const asked = [];
    return {
      asked,
      evaluate: (tag) => {
        asked.push(tag);
        const verdict = verdicts[tag];
        if (verdict instanceof Error) throw verdict;
        return verdict(tag);
      },
    };
  };

  test('inside the window a refused 24h selection is not dispatched, and the warning names the fix', () => {
    const check = recorder({ 'v1.0.1-beta.0': refused });
    const lines = [];
    const result = screenShippedFixes({
      target: 'v1.0.1-beta.0',
      fastTierCandidate: '',
      dispatchWindowOpen: true,
      evaluate: check.evaluate,
      log: (line) => lines.push(line),
    });
    expect(result).toEqual({ target: '', fastTierCandidate: '' });
    expect(lines).toEqual([
      expect.stringMatching(
        /^::warning::Not dispatching v1\.0\.1-beta\.0: v1\.0\.1-beta\.0 lacks 1 fix that a published stable already shipped: #300 \(v1\.0\.1\)\. /,
      ),
    ]);
  });

  test('outside the window the 24h selection is left alone and costs no check', () => {
    const check = recorder({});
    const result = screenShippedFixes({
      target: 'v1.0.1-beta.0',
      fastTierCandidate: '',
      dispatchWindowOpen: false,
      evaluate: check.evaluate,
    });
    expect(result.target).toBe('v1.0.1-beta.0');
    expect(check.asked).toEqual([]);
  });

  test('an admitted selection and candidate pass through unchanged', () => {
    const check = recorder({ 'v1.0.1-beta.0': admitted, 'v1.1.0-beta.0': admitted });
    expect(
      screenShippedFixes({
        target: 'v1.0.1-beta.0',
        fastTierCandidate: 'v1.1.0-beta.0',
        dispatchWindowOpen: true,
        evaluate: check.evaluate,
      }),
    ).toEqual({ target: 'v1.0.1-beta.0', fastTierCandidate: 'v1.1.0-beta.0' });
  });

  test('a refused fast-tier candidate is not nominated for the smoke', () => {
    const check = recorder({ 'v1.1.0-beta.0': refused });
    const lines = [];
    const result = screenShippedFixes({
      target: '',
      fastTierCandidate: 'v1.1.0-beta.0',
      dispatchWindowOpen: false,
      evaluate: check.evaluate,
      log: (line) => lines.push(line),
    });
    expect(result.fastTierCandidate).toBe('');
    expect(lines[0]).toMatch(
      /^::warning::Fast tier REFUSED for v1\.1\.0-beta\.0: .*#300 \(v1\.0\.1\)/,
    );
  });

  test('a check that cannot decide fails the 24h selection loudly and declines the fast tier', () => {
    const broken = new Error('listing the releases of inkeep/openknowledge failed: HTTP 502');
    expect(() =>
      screenShippedFixes({
        target: 'v1.0.1-beta.0',
        fastTierCandidate: '',
        dispatchWindowOpen: true,
        evaluate: recorder({ 'v1.0.1-beta.0': broken }).evaluate,
      }),
    ).toThrow(/HTTP 502/);
    const lines = [];
    const result = screenShippedFixes({
      target: 'v1.0.1-beta.0',
      fastTierCandidate: 'v1.1.0-beta.0',
      dispatchWindowOpen: false,
      evaluate: recorder({ 'v1.1.0-beta.0': broken }).evaluate,
      log: (line) => lines.push(line),
    });
    expect(result).toEqual({ target: 'v1.0.1-beta.0', fastTierCandidate: '' });
    expect(lines[0]).toMatch(
      /could not decide \(listing the releases .*HTTP 502\)\. Falling back to the 24h tier\./,
    );
  });

  test('a beta that is both the selection and the candidate is checked once', () => {
    let calls = 0;
    const evaluate = memoizeVerdicts((tag) => {
      calls += 1;
      return admitted(tag);
    });
    screenShippedFixes({
      target: 'v1.0.1-beta.0',
      fastTierCandidate: 'v1.0.1-beta.0',
      dispatchWindowOpen: true,
      evaluate,
    });
    expect(calls).toBe(1);
  });
});

describe('makeResolveChangesetPrUrl (real git)', () => {
  test('resolves a changeset to the pull request named by its adding commit', () => {
    const dir = makeRepoWithChangesets([
      { id: 'older-change', subject: 'feat(ok): something earlier (#1000)' },
      { id: 'fix-the-thing', subject: 'fix(ok): stop the crash (#2767)' },
    ]);
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const resolve = makeResolveChangesetPrUrl('inkeep/agents-private');
      expect(resolve('fix-the-thing')).toBe('https://github.com/inkeep/agents-private/pull/2767');
      expect(resolve('older-change')).toBe('https://github.com/inkeep/agents-private/pull/1000');
    } finally {
      process.chdir(cwd);
    }
  });

  test('returns null rather than throwing when the subject carries no PR reference', () => {
    const dir = makeRepoWithChangesets([
      { id: 'hand-authored', subject: 'chore: hand-authored commit with no pull request' },
      { id: 'mid-subject', subject: 'fix: handle (#12) in prose but land without a reference' },
    ]);
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const resolve = makeResolveChangesetPrUrl('inkeep/agents-private');
      expect(resolve('hand-authored')).toBeNull();
      expect(resolve('mid-subject')).toBeNull();
      expect(resolve('never-existed')).toBeNull();
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('makeResolveIssuesForUrl (real HTTP handling)', () => {
  const URL_UNDER_TEST = 'https://github.com/inkeep/agents-private/pull/2767';

  function stubFetch(handler) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return handler(url, init);
    };
    return calls;
  }

  const jsonResponse = (status, body) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  test('reports unresolvable without touching the network when no key is configured', async () => {
    const calls = stubFetch(() => {
      throw new Error('the resolver must not make a request without a key');
    });
    await expect(makeResolveIssuesForUrl(undefined)(URL_UNDER_TEST)).resolves.toEqual({
      unresolvable: 'no-linear-api-key',
    });
    await expect(makeResolveIssuesForUrl('')(URL_UNDER_TEST)).resolves.toEqual({
      unresolvable: 'no-linear-api-key',
    });
    expect(calls).toHaveLength(0);
  });

  test('sends the raw key as Authorization, with no Bearer prefix', async () => {
    const calls = stubFetch(() =>
      jsonResponse(200, { data: { attachmentsForURL: { nodes: [] } } }),
    );
    await makeResolveIssuesForUrl('lin_api_secret')(URL_UNDER_TEST);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers.authorization).toBe('lin_api_secret');
    expect(JSON.parse(calls[0].init.body).variables).toEqual({ url: URL_UNDER_TEST });
  });

  test('parses issues and their labels out of a well-formed response', async () => {
    stubFetch(() =>
      jsonResponse(200, {
        data: {
          attachmentsForURL: {
            nodes: [
              {
                issue: {
                  identifier: 'PRD-7490',
                  labels: { nodes: [{ name: 'Bug' }, { name: 'Performance' }] },
                },
              },
              { issue: { identifier: 'PRD-7491', labels: { nodes: [] } } },
              { issue: null },
            ],
          },
        },
      }),
    );
    await expect(makeResolveIssuesForUrl('key')(URL_UNDER_TEST)).resolves.toEqual({
      issues: [
        { identifier: 'PRD-7490', labels: ['Bug', 'Performance'] },
        { identifier: 'PRD-7491', labels: [] },
      ],
    });
  });

  test('throws on a rate-limit, which arrives as HTTP 400 rather than 429', async () => {
    stubFetch(() =>
      jsonResponse(400, {
        errors: [{ message: 'rate limited', extensions: { code: 'RATELIMITED' } }],
      }),
    );
    await expect(makeResolveIssuesForUrl('key')(URL_UNDER_TEST)).rejects.toThrow(/RATELIMITED/);
  });

  test('throws on a non-JSON body', async () => {
    stubFetch(() => new Response('<html>gateway timeout</html>', { status: 504 }));
    await expect(makeResolveIssuesForUrl('key')(URL_UNDER_TEST)).rejects.toThrow(/non-JSON/);
  });

  test('throws on a plain HTTP failure that carries no GraphQL errors', async () => {
    stubFetch(() => jsonResponse(401, { data: null }));
    await expect(makeResolveIssuesForUrl('key')(URL_UNDER_TEST)).rejects.toThrow(/HTTP 401/);
  });

  test('reports unresolvable on a 200 whose shape is unrecognized', async () => {
    stubFetch(() => jsonResponse(200, { data: {} }));
    await expect(makeResolveIssuesForUrl('key')(URL_UNDER_TEST)).resolves.toEqual({
      unresolvable: 'malformed-response',
    });
  });

  test('a degrading real resolver still leaves the predicate on the standard tier', async () => {
    stubFetch(() =>
      jsonResponse(400, { errors: [{ message: 'nope', extensions: { code: 'RATELIMITED' } }] }),
    );
    const dir = makeRepoWithChangesets([{ id: 'fix-a', subject: 'fix(ok): a real fix (#2767)' }]);
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const r = await evaluateFastTier({
        candidate: FAST_CANDIDATE,
        computeDelta: () => deltaOf(),
        resolveChangesetPrUrl: makeResolveChangesetPrUrl('inkeep/agents-private'),
        resolveIssuesForUrl: makeResolveIssuesForUrl('key'),
      });
      expect(r.qualifies).toBe(false);
      expect(r.warnings[0]).toMatch(/issues-error .*RATELIMITED/);
      expect(armedTier(r)).toBe('standard');
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('readUnshippedBumps, run by the job that holds no credential', () => {
  const SHAS = {
    'v1.0.0': 'stable-sha',
    'v1.2.0-beta.1': 'newest-sha',
    'v1.1.1-beta.0': 'older-sha',
    'v1.0.0-beta.3': 'shipped-sha',
    'v0.9.9-beta.0': 'below-sha',
  };
  const BLOBS = {
    'stable-sha': { old: 'blob-old' },
    'newest-sha': { old: 'blob-old', fix: 'blob-fix', feat: 'blob-feat' },
    'older-sha': { old: 'blob-old', fix: 'blob-fix-first-draft' },
    'shipped-sha': { old: 'blob-old', ancient: 'blob-ancient' },
    'below-sha': { old: 'blob-old', below: 'blob-below' },
  };
  const BETAS = ['v1.2.0-beta.1', 'v1.1.1-beta.0', 'v1.0.0-beta.3', 'v0.9.9-beta.0'];
  const shipped = (tag) => tag === 'v1.0.0-beta.3';
  const blobGit = ({ broken = '' } = {}) => {
    const reads = [];
    return {
      reads,
      revParse: (ref) => SHAS[ref],
      newestStableTag: () => 'v1.0.0',
      isAncestor: () => false,
      changesetIds: (sha) => Object.keys(BLOBS[sha] ?? {}),
      changesetBlobs: (sha) => new Map(Object.entries(BLOBS[sha] ?? {})),
      bumpTypeOf: (sha, id) => {
        reads.push(`${sha}:${id}`);
        if (`${sha}:${id}` === broken) throw new Error('unparseable frontmatter');
        return id === 'feat' ? 'minor' : 'patch';
      },
    };
  };

  test('reads the delta of every beta above the first shipped one, keyed by blob, and none below it', () => {
    const git = blobGit();
    const verdicts = readUnshippedBumps({ betaTags: BETAS, isAlreadyShipped: shipped, git });
    expect(Object.fromEntries(verdicts)).toEqual({
      'blob-fix': 'patch',
      'blob-feat': 'minor',
      'blob-fix-first-draft': 'patch',
    });
    expect(git.reads).toEqual(['newest-sha:fix', 'newest-sha:feat', 'older-sha:fix']);
  });

  test('a beta it cannot read is reported and skipped, and the other betas are still read', () => {
    const git = blobGit({ broken: 'newest-sha:feat' });
    const logged = [];
    const verdicts = readUnshippedBumps({
      betaTags: BETAS,
      isAlreadyShipped: shipped,
      git,
      log: (m) => logged.push(m),
    });
    expect(logged).toEqual([
      expect.stringMatching(
        /^::warning::Could not read the changeset bumps of v1\.2\.0-beta\.1.*unparseable frontmatter/,
      ),
    ]);
    expect(verdicts.get('blob-fix-first-draft')).toBe('patch');
    expect(verdicts.has('blob-feat')).toBe(false);
  });

  test('the selector answers a candidate from the verdicts alone, and a beta the reader skipped degrades to delta-error', async () => {
    const reader = blobGit({ broken: 'newest-sha:feat' });
    const verdicts = readUnshippedBumps({
      betaTags: BETAS,
      isAlreadyShipped: shipped,
      git: reader,
    });
    const selector = withBumpVerdicts(
      {
        ...blobGit(),
        bumpTypeOf: () => {
          throw new Error('the Changesets reader is not installed in this job');
        },
      },
      verdicts,
    );
    const tier = (candidate) =>
      evaluateFastTier({
        candidate,
        computeDelta: (beta) => computeStablePromotion(beta, selector),
        resolveChangesetPrUrl: () => 'https://github.com/inkeep/agents-private/pull/1',
        resolveIssuesForUrl: async () => ({ issues: [{ identifier: 'PRD-1', labels: ['Bug'] }] }),
      });
    expect(await tier('v1.1.1-beta.0')).toMatchObject({
      qualifies: true,
      bump: 'patch',
      deltaCount: 1,
    });
    const degraded = await tier('v1.2.0-beta.1');
    expect(degraded).toMatchObject({ qualifies: false, reason: 'delta-error' });
    expect(degraded.warnings).toEqual([
      expect.stringMatching(/no bump verdict for \.changeset\/feat\.md/),
    ]);
  });
});

describe('the selector entry points the two jobs run', () => {
  const SCRIPT = realpathSync(
    fileURLToPath(new URL('./select-beta-to-promote.mjs', import.meta.url)),
  );
  const OK_ROOT = join(dirname(SCRIPT), '..', '..');
  const COPIED = [
    '.github/release-line.json',
    '.github/scripts/release-hold.mjs',
    '.github/scripts/release-line.mjs',
    '.github/scripts/select-beta-to-promote.mjs',
    '.github/scripts/shipped-fix-containment.mjs',
    'scripts/compute-stable-version.mjs',
    'scripts/changeset-versions.mjs',
    'scripts/git-clean-env.mjs',
  ];
  const dirs = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
  });
  const scratch = (prefix) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };
  const {
    BUMP_VERDICTS: _verdicts,
    LINEAR_API_KEY: _key,
    LINK_REPO: _repo,
    SOAK_SECONDS: _soak,
    FAST_TIER_ARMED: _armed,
    ...cleanEnv
  } = gitCleanEnv();
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...gitCleanEnv(),
          GIT_TRACE2_EVENT:
            args[0] === 'init' ? undefined : join(cwd, '.git', 'fixture-maintenance.jsonl'),
        },
      },
    ).trim();
  const betaRepo = () => {
    const root = scratch('select-beta-entry-');
    const commit = (id, type, subject, tag) => {
      mkdirSync(join(root, '.changeset'), { recursive: true });
      writeFileSync(
        join(root, '.changeset', `${id}.md`),
        `---\n"@inkeep/openknowledge": ${type}\n---\n\n${id}\n`,
      );
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', subject);
      git(root, 'tag', tag);
    };
    git(root, 'init', '-q', '-b', 'main');
    configureTestGitRepository(root, (args) => git(root, ...args));
    commit('keep', 'patch', 'chore: the shipped change (#100)', 'v1.10.0');
    commit('fix-crash', 'patch', 'fix: stop the crash (#201)', 'v1.10.1-beta.0');
    commit('new-thing', 'minor', 'feat: a new thing (#202)', 'v1.11.0-beta.0');
    return {
      root,
      blobs: {
        fix: git(root, 'rev-parse', 'HEAD:.changeset/fix-crash.md'),
        feat: git(root, 'rev-parse', 'HEAD:.changeset/new-thing.md'),
      },
    };
  };
  const ghBin = (script) => {
    const bin = scratch('select-beta-gh-');
    writeFileSync(join(bin, 'gh'), script, { mode: 0o755 });
    return bin;
  };
  const releaseGh = ({
    listing = [{ tag_name: 'v1.10.0', draft: false, body: '' }],
    ages = { 'v1.11.0-beta.0': 10, 'v1.10.1-beta.0': 120 },
  } = {}) => {
    const meta = (minutesAgo) =>
      JSON.stringify({
        isDraft: false,
        publishedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        assets: [{ name: 'OpenKnowledge-Beta-universal.dmg' }, { name: 'beta-mac.yml' }],
      });
    const listed = listing.map((release) => `'${JSON.stringify(release)}'`).join(' ');
    return ghBin(
      [
        '#!/bin/sh',
        `if [ "$1" = api ]; then printf '%s\\n' ${listed}; exit 0; fi`,
        'case "$3" in',
        ...Object.entries(ages).map(
          ([tag, minutes]) => `  ${tag}) printf '%s' '${meta(minutes)}' ;;`,
        ),
        '  *) echo "release not found" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
    );
  };
  const isolatedScript = () => {
    const dir = scratch('select-beta-no-node-modules-');
    for (const file of COPIED) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      copyFileSync(join(OK_ROOT, file), join(dir, file));
    }
    return join(dir, '.github', 'scripts', 'select-beta-to-promote.mjs');
  };
  const linearStub = () => {
    const dir = scratch('select-beta-linear-');
    const preload = join(dir, 'linear.mjs');
    const calls = join(dir, 'calls');
    writeFileSync(
      preload,
      [
        "import { appendFileSync } from 'node:fs';",
        'globalThis.fetch = async (url, init) => {',
        '  appendFileSync(process.env.LINEAR_CALLS, `${JSON.stringify({ url: String(url), authorization: init.headers.authorization, body: JSON.parse(init.body) })}\\n`);',
        "  return new Response(JSON.stringify({ data: { attachmentsForURL: { nodes: [{ issue: { identifier: 'PRD-1', labels: { nodes: [{ name: 'Bug' }] } } }] } } }), { status: 200 });",
        '};',
        '',
      ].join('\n'),
    );
    writeFileSync(calls, '');
    return {
      preload,
      calls,
      read: () =>
        readFileSync(calls, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
    };
  };
  const run = (script, cwd, { args = [], env = {}, bin, preload } = {}) => {
    const output = join(scratch('select-beta-output-'), 'github-output');
    writeFileSync(output, '');
    const res = spawnSync(
      process.execPath,
      [...(preload ? ['--import', preload] : []), script, ...args],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...cleanEnv,
          GITHUB_OUTPUT: output,
          ...(bin ? { PATH: `${bin}${delimiter}${cleanEnv.PATH}` } : {}),
          ...env,
        },
      },
    );
    return { ...res, output: readFileSync(output, 'utf8') };
  };
  const readBumps = (root) =>
    run(SCRIPT, root, {
      args: ['--read-bumps'],
      bin: ghBin('#!/bin/sh\necho "the reader job must not call gh" >&2\nexit 97\n'),
    });

  test('fixture Git operations do not launch automatic maintenance', () => {
    const { root } = betaRepo();
    expect(() => expectNoAutomaticGitMaintenance(root)).not.toThrow();
  });

  test('--read-bumps writes the bump of every changeset an unshipped beta adds, keyed by blob id, without gh', () => {
    const { root, blobs } = betaRepo();
    const res = readBumps(root);
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toBe(`bump_verdicts={"${blobs.fix}":"patch","${blobs.feat}":"minor"}\n`);
  });

  test('with the reader job verdicts and no node_modules it makes the same Linear queries and writes the same outputs', () => {
    const { root } = betaRepo();
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const env = {
      LINEAR_API_KEY: 'placeholder-linear-key',
      FAST_TIER_ARMED: 'true',
      SOAK_SECONDS: '86400',
    };
    const bin = releaseGh();

    const withReader = linearStub();
    const reader = run(SCRIPT, root, {
      env: { ...env, LINEAR_CALLS: withReader.calls },
      bin,
      preload: withReader.preload,
    });
    expect(reader.status, reader.stderr).toBe(0);

    const withoutReader = linearStub();
    const verdictMode = run(isolatedScript(), root, {
      env: { ...env, LINEAR_CALLS: withoutReader.calls, BUMP_VERDICTS: verdicts },
      bin,
      preload: withoutReader.preload,
    });
    expect(verdictMode.status, verdictMode.stderr).toBe(0);

    expect(verdictMode.output).toBe(
      [
        'target=',
        'tier=',
        'fast_tier_candidate=v1.10.1-beta.0',
        'soak_tier=fast',
        'fast_armed=true',
        'fast_candidate=v1.10.1-beta.0',
        'fast_qualifies=true',
        'fast_reason=patch-only-and-bug-linked',
        'fast_bump=patch',
        'fast_delta_count=1',
        'fast_bug_linked=true',
        '',
      ].join('\n'),
    );
    expect(verdictMode.output).toBe(reader.output);
    expect(withoutReader.read()).toEqual([
      {
        url: 'https://api.linear.app/graphql',
        authorization: 'placeholder-linear-key',
        body: expect.objectContaining({
          variables: { url: 'https://github.com/inkeep/agents-private/pull/201' },
        }),
      },
    ]);
    expect(withoutReader.read()).toEqual(withReader.read());
  });

  test('without verdicts the same isolated copy degrades the fast tier because it cannot load the reader', () => {
    const { root } = betaRepo();
    const res = run(isolatedScript(), root, { env: { FAST_TIER_ARMED: 'true' }, bin: releaseGh() });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toContain('fast_reason=delta-error\n');
    expect(res.stdout).toMatch(
      /Soak-tier predicate degraded: delta-error v1\.10\.1-beta\.0: .*@changesets\/cli/,
    );
  });

  test('an empty BUMP_VERDICTS stops the tick with an error naming the read-bumps output, and writes nothing', () => {
    const { root } = betaRepo();
    const res = run(isolatedScript(), root, { env: { BUMP_VERDICTS: '' }, bin: releaseGh() });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(
      /BUMP_VERDICTS is empty: the read-bumps job wrote no bump_verdicts output/,
    );
    expect(res.output).toBe('');
  });

  test('inside the window it dispatches a soaked beta without the release hold, and says the hold is not in force', () => {
    const { root } = betaRepo();
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const bin = releaseGh({ ages: { 'v1.11.0-beta.0': 10, 'v1.10.1-beta.0': 60 * 25 } });
    const res = run(isolatedScript(), root, {
      env: {
        BUMP_VERDICTS: verdicts,
        SOAK_SECONDS: '86400',
        FAST_TIER_ARMED: 'false',
        DISPATCH_WINDOW_OPEN: 'true',
      },
      bin,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toContain('target=v1.10.1-beta.0\ntier=soak\n');
    expect(res.stdout).toContain(
      `Release hold not in force: HEAD does not carry ${RELEASE_HOLD_SENTINEL}.`,
    );
    expect(res.stdout).toContain(
      `v1.10.1-beta.0 (${git(root, 'rev-parse', 'v1.10.1-beta.0^{commit}').slice(0, 12)}) does not carry ${RELEASE_HOLD_SENTINEL}, so the release hold does not apply.`,
    );
  });

  test('it does not dispatch a soaked beta that carries the release hold, and says the hold is in force', () => {
    const { root } = betaRepo();
    mkdirSync(join(root, '.github', 'release-holds'), { recursive: true });
    writeFileSync(join(root, RELEASE_HOLD_SENTINEL), 'held\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'feat: boot only the converged host (#203)');
    git(root, 'tag', 'v1.11.0-beta.1');
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const bin = releaseGh({
      ages: { 'v1.11.0-beta.1': 60 * 25, 'v1.11.0-beta.0': 60 * 26, 'v1.10.1-beta.0': 60 * 27 },
    });
    const res = run(isolatedScript(), root, {
      env: {
        BUMP_VERDICTS: verdicts,
        SOAK_SECONDS: '86400',
        FAST_TIER_ARMED: 'false',
        DISPATCH_WINDOW_OPEN: 'true',
      },
      bin,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toContain('target=\ntier=\n');
    expect(res.stdout).toContain(
      `::notice::Release hold in force: HEAD carries ${RELEASE_HOLD_SENTINEL}`,
    );
    expect(res.stdout).toMatch(
      /::warning::Not dispatching v1\.11\.0-beta\.1: v1\.11\.0-beta\.1 \([0-9a-f]{12}\) carries /,
    );
  });

  test('it does not nominate a fast-tier candidate that carries the release hold for the smoke', () => {
    const root = scratch('select-beta-entry-held-fast-');
    git(root, 'init', '-q', '-b', 'main');
    configureTestGitRepository(root, (args) => git(root, ...args));
    mkdirSync(join(root, '.changeset'), { recursive: true });
    writeFileSync(
      join(root, '.changeset', 'keep.md'),
      '---\n"@inkeep/openknowledge": patch\n---\n\nkeep\n',
    );
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'chore: the shipped change (#100)');
    git(root, 'tag', 'v1.10.0');
    writeFileSync(
      join(root, '.changeset', 'fix-crash.md'),
      '---\n"@inkeep/openknowledge": patch\n---\n\nfix-crash\n',
    );
    mkdirSync(join(root, '.github', 'release-holds'), { recursive: true });
    writeFileSync(join(root, RELEASE_HOLD_SENTINEL), 'held\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'fix: stop the crash (#201)');
    git(root, 'tag', 'v1.10.1-beta.0');
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const linear = linearStub();
    const res = run(isolatedScript(), root, {
      env: {
        LINEAR_API_KEY: 'placeholder-linear-key',
        LINEAR_CALLS: linear.calls,
        BUMP_VERDICTS: verdicts,
        FAST_TIER_ARMED: 'true',
        SOAK_SECONDS: '86400',
      },
      bin: releaseGh({ ages: { 'v1.10.1-beta.0': 120 } }),
      preload: linear.preload,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toContain('fast_tier_candidate=\nsoak_tier=fast\n');
    expect(res.output).toContain('fast_candidate=v1.10.1-beta.0\nfast_qualifies=true\n');
    expect(res.stdout).toMatch(
      /::warning::Fast tier REFUSED for v1\.10\.1-beta\.0: v1\.10\.1-beta\.0 \([0-9a-f]{12}\) carries /,
    );
    expect(res.stdout).not.toContain('Fast tier: nominating');
  });

  test('a soaked beta of another major is neither selected nor counted as shipping this line', () => {
    const { root } = betaRepo();
    git(root, 'switch', '-q', '--detach', 'v1.10.0');
    writeFileSync(
      join(root, '.changeset', 'v1-work.md'),
      '---\n"@inkeep/openknowledge": minor\n---\n\nv1-work\n',
    );
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'feat: v1 work (#400)');
    git(root, 'tag', 'v2.0.0-beta.0');
    git(root, 'switch', '-q', 'main');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'chore: v1 stable over the v0 betas (#401)');
    git(root, 'tag', 'v2.0.0');
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const bin = releaseGh({
      ages: { 'v2.0.0-beta.0': 60 * 30, 'v1.11.0-beta.0': 10, 'v1.10.1-beta.0': 60 * 25 },
    });
    const res = run(isolatedScript(), root, {
      env: {
        BUMP_VERDICTS: verdicts,
        SOAK_SECONDS: '86400',
        FAST_TIER_ARMED: 'false',
        DISPATCH_WINDOW_OPEN: 'true',
      },
      bin,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toContain('target=v1.10.1-beta.0\ntier=soak\n');
  });

  test('before its first stable, the v1 line does not select a soaked v0 beta', () => {
    const root = scratch('select-beta-entry-pre-v1-');
    git(root, 'init', '-q', '-b', 'main');
    configureTestGitRepository(root, (args) => git(root, ...args));
    const commit = (id, type, subject, tag) => {
      mkdirSync(join(root, '.changeset'), { recursive: true });
      writeFileSync(
        join(root, '.changeset', `${id}.md`),
        `---\n"@inkeep/openknowledge": ${type}\n---\n\n${id}\n`,
      );
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', subject);
      git(root, 'tag', tag);
    };
    commit('keep', 'patch', 'chore: the last shared stable (#100)', 'v0.89.22');
    commit('v0-fix', 'patch', 'fix: a v0 maintenance fix (#201)', 'v0.89.23-beta.0');
    commit('v1-work', 'minor', 'feat: v1 work (#202)', 'v1.0.0-beta.0');
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const bin = releaseGh({
      listing: [{ tag_name: 'v0.89.22', draft: false, body: '' }],
      ages: { 'v1.0.0-beta.0': 10, 'v0.89.23-beta.0': 60 * 25 },
    });
    const res = run(isolatedScript(), root, {
      env: {
        BUMP_VERDICTS: verdicts,
        SOAK_SECONDS: '86400',
        FAST_TIER_ARMED: 'false',
        DISPATCH_WINDOW_OPEN: 'true',
      },
      bin,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.output).toContain('target=\ntier=\n');
  });

  test('inside the window it does not dispatch a soaked beta that lacks a fix a published stable shipped', () => {
    const { root } = betaRepo();
    git(root, 'switch', '-q', '--detach', 'v1.10.0');
    writeFileSync(join(root, 'hotfix.txt'), 'shipped only on the stable line\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'fix: ship the hotfix on the stable line (#300)');
    git(root, 'tag', 'v1.10.1');
    git(root, 'switch', '-q', 'main');
    const verdicts = readBumps(root).output.trim().slice('bump_verdicts='.length);
    const bin = releaseGh({
      listing: [
        { tag_name: 'v1.10.0', draft: false, body: '' },
        { tag_name: 'v1.10.1', draft: false, body: '' },
      ],
      ages: { 'v1.11.0-beta.0': 10, 'v1.10.1-beta.0': 60 * 25 },
    });
    const env = { BUMP_VERDICTS: verdicts, SOAK_SECONDS: '86400', FAST_TIER_ARMED: 'false' };

    const open = run(isolatedScript(), root, {
      env: { ...env, DISPATCH_WINDOW_OPEN: 'true' },
      bin,
    });
    expect(open.status, open.stderr).toBe(0);
    expect(open.output).toContain('target=\ntier=\n');
    expect(open.stdout).toContain(
      '::warning::Not dispatching v1.10.1-beta.0: v1.10.1-beta.0 lacks 1 fix that a published stable already shipped: #300 (v1.10.1).',
    );

    const closed = run(isolatedScript(), root, {
      env: { ...env, DISPATCH_WINDOW_OPEN: 'false' },
      bin,
    });
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.output).toContain('target=v1.10.1-beta.0\ntier=soak\n');
    expect(closed.stdout).not.toContain('Not dispatching');
  });
});

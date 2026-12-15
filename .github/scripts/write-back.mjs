#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { preMovePath } from '../../scripts/pre-move-path.mjs';
import {
  deriveChannel,
  realPublishedReleaseTags,
  requirePublishedRelease,
  sortReleaseTagsAscending,
} from './published-release-tags.mjs';
import {
  firstContainingStableTag,
  parseFixRef,
  parseGitOriginRevIds,
  resolveShippedVersion,
  sortStableTagsAscending,
} from './resolve-shipped-version.mjs';
import { createTagContainment } from './tag-containment.mjs';
import {
  canonicalRepository,
  compareVersions,
  composeEmailSubject,
  composeReply,
  contactEmailOrigin,
  evaluateFanIn,
  isInternalContactEmail,
  isOriginRepliableFrom,
  isPublicMirrorRepository,
  markerSuffixFor,
  parseContactEmail,
  partitionAttachments,
  planIssueClose,
} from './write-back-gate.mjs';
import writeBackPolicy from './write-back-policy.json' with { type: 'json' };

const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
const RELEASES_TAG_BASE = 'https://github.com/inkeep/openknowledge/releases/tag';
const RECORDED_RELEASES_TAG_BASES = [
  RELEASES_TAG_BASE,
  'https://github.com/inkeep/open-knowledge/releases/tag',
];
const DEFAULT_PRIVATE_REPO = 'inkeep/agents-private';
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const PAGE_SIZE = 50;
const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const EMAIL_FROM = 'OpenKnowledge <updates@updates.openknowledge.ai>';
const EMAIL_REPLY_TO = 'feedback@inkeep.com';

export const CANDIDATE_QUERY = `
  query WriteBackCandidates($after: String) {
    issues(
      first: ${PAGE_SIZE}
      after: $after
      filter: { state: { type: { eq: "completed" } } }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        identifier
        state { type }
        labels { nodes { name } }
        attachments { nodes { url } }
        children(first: 1) { nodes { id } pageInfo { hasNextPage } }
      }
    }
  }
`;

export const CONTACT_EMAIL_QUERY = `
  query WriteBackContactEmails($after: String) {
    issues(
      first: ${PAGE_SIZE}
      after: $after
      filter: {
        state: { type: { in: ["completed", "duplicate"] } }
        labels: { some: { name: { in: ["ok:intake", "ok:feedback"] } } }
        description: { containsIgnoreCase: "Contact email:" }
      }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        identifier
        description
        state { type }
        labels { nodes { name } }
        relations { nodes { type relatedIssue { id } } }
      }
    }
  }
`;

export const CHILDREN_QUERY = `
  query WriteBackChildren($parentId: ID!, $after: String) {
    issues(first: ${PAGE_SIZE}, after: $after, filter: { parent: { id: { eq: $parentId } } }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        identifier
        state { type }
        labels { nodes { name } }
        attachments { nodes { url } }
      }
    }
  }
`;

export const ISSUE_CARRIERS_QUERY = `
  query WriteBackIssueCarriers($url: String!) {
    attachmentsForURL(url: $url, first: ${PAGE_SIZE}) {
      pageInfo { hasNextPage }
      nodes { issue { identifier state { type } } }
    }
  }
`;

export function notificationMarkerUrl({ version, originUrl }) {
  return markerUrlOn(RELEASES_TAG_BASE, { version, originUrl });
}

function recordedNotificationMarkerUrls({ version, originUrl }) {
  return RECORDED_RELEASES_TAG_BASES.map((base) => markerUrlOn(base, { version, originUrl }));
}

function markerUrlOn(base, { version, originUrl }) {
  const v = String(version ?? '')
    .trim()
    .replace(/^v/, '');
  if (!v) throw new Error('notificationMarkerUrl needs a version');
  if (!String(originUrl ?? '').trim()) throw new Error('notificationMarkerUrl needs an origin url');
  return `${base}/v${v}${markerSuffixFor(originUrl)}`;
}

export function isFixRepoInRemit(
  { kind, owner, repo },
  { defaultRepo = DEFAULT_PRIVATE_REPO, selfRepo } = {},
) {
  if (kind === 'sha') return true;
  const target = canonicalRepository(`${owner}/${repo}`);
  const reachable = [defaultRepo, selfRepo].map(canonicalRepository).filter(Boolean);
  return reachable.includes(target);
}

export function isSelfRepoPr({ kind, owner, repo }, selfRepo, defaultRepo = DEFAULT_PRIVATE_REPO) {
  if (kind !== 'pr') return false;
  const self = canonicalRepository(selfRepo);
  if (!self || self === canonicalRepository(defaultRepo)) return false;
  return self === canonicalRepository(`${owner}/${repo}`);
}

export function validateBranchLandings(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error('branchLandings must be an array');
  }
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`branchLandings[${index}] must be an object`);
    }
    const sourceTip = String(entry.sourceTip ?? '').trim();
    if (!FULL_SHA_RE.test(sourceTip)) {
      throw new Error(
        `branchLandings[${index}] requires a 40-character sourceTip SHA (got '${sourceTip}')`,
      );
    }
    const mainCommit = String(entry.mainCommit ?? '').trim();
    if (!FULL_SHA_RE.test(mainCommit)) {
      throw new Error(
        `branchLandings[${index}] requires a 40-character mainCommit SHA (got '${mainCommit}')`,
      );
    }
    let branch = null;
    if (entry.branch !== undefined && entry.branch !== null) {
      if (typeof entry.branch !== 'string') {
        throw new Error(`branchLandings[${index}].branch must be a string`);
      }
      const trimmed = entry.branch.trim();
      if (!trimmed || trimmed === 'main') {
        throw new Error(
          `branchLandings[${index}].branch must be a non-empty non-main branch name (got '${entry.branch}')`,
        );
      }
      branch = trimmed;
    }
    return {
      branch,
      sourceTip: sourceTip.toLowerCase(),
      mainCommit: mainCommit.toLowerCase(),
    };
  });
}

function normalizePrResolution(resolved) {
  if (typeof resolved === 'string') {
    return { state: 'merged', sha: resolved, baseRef: null };
  }
  if (resolved === null || resolved === undefined) {
    return { state: 'closed-unmerged', sha: null, baseRef: null };
  }
  return {
    state: resolved.state,
    sha: resolved.sha ?? null,
    baseRef: resolved.baseRef ?? null,
  };
}

function isPrimaryFixRef({ selfPr, kind, baseRef }) {
  return selfPr || kind === 'sha' || !baseRef || baseRef === 'main';
}

export function selectChangesetPulls(
  fixReferences = [],
  {
    resolvePrMergeSha,
    defaultRepo = DEFAULT_PRIVATE_REPO,
    selfRepo = process.env.GITHUB_REPOSITORY,
  },
) {
  const primary = [];
  const branchPorts = [];
  for (const ref of fixReferences) {
    if (ref.channel !== 'pull-request') continue;
    const parsed = parseFixRef(ref.url, { defaultRepo });
    if (!isFixRepoInRemit(parsed, { defaultRepo, selfRepo })) continue;
    const resolved = normalizePrResolution(resolvePrMergeSha(parsed));
    if (resolved.state !== 'merged') continue;
    const isPrimary = isPrimaryFixRef({
      selfPr: isSelfRepoPr(parsed, selfRepo, defaultRepo),
      kind: parsed.kind,
      baseRef: resolved.baseRef,
    });
    (isPrimary ? primary : branchPorts).push(ref);
  }
  return [...primary, ...branchPorts];
}

export function deriveVersionForFixRefs({
  fixReferences = [],
  stableTags,
  findMirroredCommits,
  contains,
  resolvePrMergeSha,
  readCommitMessage = () => null,
  isCommitAncestor = () => false,
  branchLandings = [],
  defaultRepo = DEFAULT_PRIVATE_REPO,
  selfRepo = process.env.GITHUB_REPOSITORY,
  channel = 'stable',
  log = () => {},
}) {
  const landings = validateBranchLandings(branchLandings);
  const usable = fixReferences.filter(
    (ref) => ref.channel !== 'commit' || FULL_SHA_RE.test(ref.sha ?? ''),
  );
  if (usable.length === 0) return null;

  const mergedRefs = [];
  const openRefs = [];
  for (const ref of usable) {
    const parsed = parseFixRef(ref.channel === 'commit' ? ref.sha : ref.url, { defaultRepo });
    if (!isFixRepoInRemit(parsed, { defaultRepo, selfRepo })) {
      log(
        `::notice::write-back: ${ref.url} lives in ${parsed.owner}/${parsed.repo}, which is outside this ` +
          "workflow's reach; no version can be derived for it.",
      );
      return null;
    }
    if (parsed.kind === 'sha') {
      mergedRefs.push({ ref, parsed, sha: parsed.sha, baseRef: null, selfPr: false });
      continue;
    }
    const selfPr = isSelfRepoPr(parsed, selfRepo, defaultRepo);
    const pr = normalizePrResolution(resolvePrMergeSha(parsed));
    if (pr.state === 'open') {
      openRefs.push({
        ref,
        primary: isPrimaryFixRef({ selfPr, kind: parsed.kind, baseRef: pr.baseRef }),
      });
      continue;
    }
    if (pr.state !== 'merged' || !pr.sha) {
      log(
        `::notice::write-back: ${ref.url} was closed without merging, so it carries no fix commit.`,
      );
      continue;
    }
    mergedRefs.push({
      ref,
      parsed,
      sha: pr.sha,
      baseRef: pr.baseRef,
      selfPr,
    });
  }

  const primaryRefs = mergedRefs.filter((entry) =>
    isPrimaryFixRef({ selfPr: entry.selfPr, kind: entry.parsed.kind, baseRef: entry.baseRef }),
  );
  const blockingOpen =
    primaryRefs.length > 0 ? openRefs.find((entry) => entry.primary) : openRefs[0];
  if (blockingOpen) {
    log(
      `::notice::write-back: ${blockingOpen.ref.url} is still open, so it carries no merged fix commit yet.`,
    );
    return null;
  }

  if (mergedRefs.length === 0) return null;

  const authoritative = primaryRefs.length > 0 ? primaryRefs : mergedRefs;

  let highest = null;
  for (const { ref, parsed, sha, baseRef, selfPr } of authoritative) {
    let result;
    if (selfPr) {
      const revIds = parseGitOriginRevIds(readCommitMessage(sha) ?? '');
      if (revIds.length === 1) {
        result = resolveShippedVersion({
          privateSha: revIds[0],
          stableTags,
          findMirroredCommits,
          contains,
          channel,
        });
      } else {
        log(
          `::notice::write-back: ${ref.url} merges a commit with ${revIds.length === 0 ? 'no' : 'more than one'} ` +
            'origin trailer; falling back to direct tag containment of the merge commit itself.',
        );
        const sortedTags =
          channel === 'beta'
            ? sortReleaseTagsAscending(stableTags)
            : sortStableTagsAscending(stableTags);
        const tag = firstContainingStableTag({
          sortedStableTags: sortedTags,
          sha,
          contains,
        });
        result = tag
          ? { shipped: true, version: tag.replace(/^v/, ''), tag }
          : {
              shipped: false,
              reason: channel === 'beta' ? 'not-in-any-release' : 'not-in-any-stable',
            };
      }
    } else {
      result = resolveShippedVersion({
        privateSha: sha,
        stableTags,
        findMirroredCommits,
        contains,
        channel,
      });
      if (
        !result.shipped &&
        result.reason === 'not-mirrored' &&
        parsed.kind === 'pr' &&
        baseRef &&
        baseRef !== 'main' &&
        landings.length > 0
      ) {
        let earliestLanding = null;
        for (const landing of landings) {
          if (landing.branch && landing.branch !== baseRef) continue;
          const landingResult = resolveShippedVersion({
            privateSha: landing.mainCommit,
            stableTags,
            findMirroredCommits,
            contains,
            channel,
          });
          if (!landingResult.shipped) continue;
          if (
            !isCommitAncestor({
              owner: parsed.owner,
              repo: parsed.repo,
              base: sha,
              head: landing.sourceTip,
            })
          ) {
            continue;
          }
          if (
            earliestLanding === null ||
            compareVersions(landingResult.version, earliestLanding.version) < 0
          ) {
            earliestLanding = landingResult;
          }
        }
        if (earliestLanding) result = earliestLanding;
      }
    }
    if (!result.shipped) {
      log(
        `::notice::write-back: ${ref.url} has not reached a ${channel === 'beta' ? 'released build' : 'stable release'} ` +
          `yet (${result.reason}).`,
      );
      return null;
    }
    if (highest === null || compareVersions(result.version, highest) > 0) highest = result.version;
  }
  return highest;
}

export function isStableVersion(raw) {
  return /^\d+\.\d+\.\d+$/.test(
    String(raw ?? '')
      .trim()
      .replace(/^v/, ''),
  );
}

function normalizeVersion(raw) {
  const trimmed = String(raw ?? '')
    .trim()
    .replace(/^v/, '');
  return /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(trimmed) ? trimmed : null;
}

export function makeReleaseWindow({ releaseTag, channel, minimumVersion }) {
  const release = normalizeVersion(releaseTag);
  if (!release) throw new Error('RELEASE_TAG must be a release tag of this cadence');
  const resolvedChannel = channel ?? (isStableVersion(release) ? 'stable' : 'beta');
  const minimum = normalizeVersion(
    minimumVersion ?? writeBackPolicy.minimumVersion[resolvedChannel],
  );
  if (!minimum) throw new Error('Writeback requires a valid fixed minimum version');
  return (version) => {
    const shipped = normalizeVersion(version);
    if (!shipped) return 'unversioned';
    if (compareVersions(shipped, release) > 0) return 'not-yet-shipped';
    if (compareVersions(shipped, minimum) < 0) return 'shipped-earlier';
    return 'in-window';
  };
}

function notificationVersions({ attachmentUrls, originUrl, channel }) {
  const versions = new Set();
  for (const raw of attachmentUrls) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.searchParams.get('notified') !== originUrl) continue;
    if (!RECORDED_RELEASES_TAG_BASES.some((base) => url.href.startsWith(`${base}/v`))) continue;
    const version = normalizeVersion(url.pathname.split('/').at(-1));
    if (!version || (isStableVersion(version) ? 'stable' : 'beta') !== channel) continue;
    versions.add(version);
  }
  return [...versions].sort(compareVersions);
}

export function unavailableNotificationVersions(options) {
  const versions = notificationVersions(options);
  const published = versions.filter(options.isPublishedVersion);
  return versions.filter(
    (version) =>
      !options.isPublishedVersion(version) &&
      !published.some((seen) => compareVersions(seen, version) > 0),
  );
}

function memoize(fn, keyFor = (value) => value) {
  const cache = new Map();
  return (value) => {
    const key = keyFor(value);
    if (!cache.has(key)) cache.set(key, fn(value));
    return cache.get(key);
  };
}

export function createVersionFor(deps) {
  const shared = {
    ...deps,
    branchLandings: validateBranchLandings(deps.branchLandings ?? writeBackPolicy.branchLandings),
    findMirroredCommits: memoize(deps.findMirroredCommits),
    resolvePrMergeSha: memoize(
      deps.resolvePrMergeSha,
      ({ owner, repo, number }) => `${owner}/${repo}/${number}`,
    ),
    readCommitMessage: memoize(deps.readCommitMessage),
    isCommitAncestor: deps.isCommitAncestor
      ? memoize(
          deps.isCommitAncestor,
          ({ owner, repo, base, head }) => `${owner}/${repo}/${base}...${head}`,
        )
      : () => false,
  };
  return (node, channel) =>
    deriveVersionForFixRefs({
      ...shared,
      fixReferences: partitionAttachments(node.attachmentUrls ?? []).fixReferences,
      channel,
    });
}

const KEPT_OPEN_HINTS = {
  'open-carrier': 'close it by hand once every ticket on it is resolved',
  'no-carrier':
    'no ticket was found under the canonical issue URL, so check which tickets carry it ' +
    'and close it by hand if none is still open',
  'carriers-truncated':
    'the carrier list came back cut off, so check which tickets carry it ' +
    'and close it by hand if none is still open',
};

const EMAIL_MODES = new Set(['off', 'dry-run', 'live']);

export function emailIdempotencyKey(ticketId, markerUrl) {
  if (!ticketId || !markerUrl)
    throw new Error('emailIdempotencyKey needs a ticket id and a marker');
  return `write-back-${createHash('sha256').update(`${ticketId}\n${markerUrl}`).digest('hex')}`;
}

export function resolveEmailMode({ resendKey, live, emailModeVariable }) {
  if (!String(resendKey ?? '').trim()) return 'off';
  return live && emailModeVariable === 'live' ? 'live' : 'dry-run';
}

export function createRunOutput({
  redactor = createRedactor(),
  out = console.log,
  err = console.error,
} = {}) {
  return {
    redactor,
    log: (message) => out(redactor.scrub(message)),
    error: (message) => err(redactor.scrub(message)),
  };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createRedactor() {
  const addresses = new Set();
  return {
    add(address) {
      if (address) addresses.add(String(address).toLowerCase());
    },
    scrub(text) {
      let out = String(text ?? '');
      for (const address of addresses) {
        for (const form of new Set([address, encodeURIComponent(address)])) {
          out = out.replace(new RegExp(escapeRegExp(form), 'gi'), 'the contact email');
        }
      }
      return out;
    },
  };
}

function originLabel(origin) {
  return origin.channel === 'email'
    ? `the contact email from ${origin.reportIdentifier}`
    : origin.url;
}

export class NeedsHumanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NeedsHumanError';
  }
}

export class LinearRateLimitError extends Error {
  constructor(headers) {
    const read = (name) => headers?.get?.(name);
    const windows = [
      ['request reset epoch ms', read('x-ratelimit-requests-reset')],
      [
        `endpoint ${read('x-ratelimit-endpoint-name') ?? 'unspecified'} reset epoch ms`,
        read('x-ratelimit-endpoint-requests-reset'),
      ],
      ['complexity reset epoch ms', read('x-ratelimit-complexity-reset')],
      ['retry-after', read('retry-after')],
    ]
      .filter(([, value]) => value)
      .map(([label, value]) => `${label}: ${value}`);
    super(
      `Linear rate limit reached${windows.length ? ` (${windows.join('; ')})` : ''}; stopping reconciliation and leaving remaining candidates for a later run.`,
    );
    this.name = 'LinearRateLimitError';
  }
}

export async function runWriteBack({
  listCandidates,
  listChildren,
  versionFor,
  stableVersionFor,
  isPublishedVersion,
  readChangesetProse,
  postReply,
  recordNotification,
  readIssueClosure,
  closeIssue,
  classifyRelease,
  channel = 'stable',
  selfRepo = process.env.GITHUB_REPOSITORY,
  emailMode = 'off',
  live = false,
  log = () => {},
}) {
  if (!EMAIL_MODES.has(emailMode)) {
    throw new Error(
      `runWriteBack requires emailMode 'off', 'dry-run' or 'live', got '${emailMode}'`,
    );
  }
  if (typeof classifyRelease !== 'function') {
    throw new Error('runWriteBack requires classifyRelease; see makeReleaseWindow.');
  }
  if (channel !== 'stable' && channel !== 'beta') {
    throw new Error(`runWriteBack requires channel 'stable' or 'beta', got '${channel}'`);
  }
  if (
    channel === 'stable' &&
    (typeof readIssueClosure !== 'function' || typeof closeIssue !== 'function')
  ) {
    throw new Error('Stable reconciliation requires readIssueClosure and closeIssue');
  }
  if (typeof isPublishedVersion !== 'function') {
    throw new Error('runWriteBack requires published release availability');
  }
  if (channel === 'beta' && typeof stableVersionFor !== 'function') {
    throw new Error('Beta reconciliation requires stable release containment');
  }
  if (!String(selfRepo ?? '').trim()) {
    throw new Error(
      'runWriteBack requires selfRepo (GITHUB_REPOSITORY): without it no GitHub origin can be ' +
        'recognised as one this job may reply to, and every candidate would be skipped silently.',
    );
  }

  const posted = [];
  const skipped = [];
  const errored = [];
  const skip = (identifier, reason) => skipped.push({ identifier, reason });

  const processCandidate = async (candidate) => {
    const {
      origins: attachedOrigins,
      unrepliable,
      fixReferences,
    } = partitionAttachments(candidate.attachmentUrls ?? []);
    const contacts = (candidate.contacts ?? []).map((c) =>
      contactEmailOrigin(c.address, c.reportIdentifier, c.reportKind),
    );
    const externalContacts = contacts.filter((c) => !isInternalContactEmail(c.address));
    const origins = [
      ...attachedOrigins.filter((origin) => isOriginRepliableFrom(origin, selfRepo)),
      ...(emailMode === 'off' ? [] : externalContacts),
    ];

    if (origins.length === 0 && unrepliable.length === 0) {
      if (contacts.length > 0) {
        skip(
          candidate.identifier,
          externalContacts.length > 0 ? 'email-unconfigured' : 'internal-reporter',
        );
      } else if (attachedOrigins.length > 0) {
        log(
          `::debug::write-back: ${candidate.identifier} reports from ` +
            `${attachedOrigins.map((o) => o.url).join(', ')}, outside ${selfRepo || 'this repo'}; ` +
            'this job has no standing to post there.',
        );
        skip(candidate.identifier, 'origin-elsewhere');
      } else {
        skip(candidate.identifier, 'no-origin');
      }
      return;
    }

    const children = candidate.hasChildren === false ? [] : await listChildren(candidate.id);

    const considered = children.length > 0 ? children : [candidate];

    const versions = new Map();
    for (const node of considered) {
      versions.set(node.identifier, await versionFor(node));
    }

    const gate = evaluateFanIn({
      ticket: candidate,
      descendants: children,
      resolveVersion: (node) => versions.get(node.identifier) ?? null,
      log,
    });

    if (gate.decision !== 'notify') {
      if (gate.unresolved.length > 0) {
        const unresolvedWithRef = considered.filter(
          (node) =>
            gate.unresolved.includes(node.identifier) &&
            partitionAttachments(node.attachmentUrls ?? []).fixReferences.length > 0,
        );
        if (unresolvedWithRef.length === 0) {
          skip(candidate.identifier, 'no-fix-reference');
          return;
        }
        log(
          `::warning::write-back: ${candidate.identifier} is done but no ${channel === 'beta' ? 'released build' : 'stable release'} ` +
            `could be derived for ${unresolvedWithRef.map((n) => n.identifier).join(', ')}; posting nothing. ` +
            'Check the fix-reference attachments on those tickets.',
        );
        skip(candidate.identifier, 'version-underivable');
        return;
      }
      skip(candidate.identifier, 'fan-in-withheld');
      return;
    }

    if (channel === 'beta' && isStableVersion(gate.version)) {
      skip(candidate.identifier, 'stable-covers-it');
      return;
    }

    const placement = classifyRelease(gate.version);
    if (placement !== 'in-window') {
      skip(candidate.identifier, placement);
      return;
    }

    if (channel === 'beta') {
      const stableVersions = new Map();
      for (const node of considered)
        stableVersions.set(node.identifier, await stableVersionFor(node));
      const stableGate = evaluateFanIn({
        ticket: candidate,
        descendants: children,
        resolveVersion: (node) => stableVersions.get(node.identifier) ?? null,
      });
      if (stableGate.decision === 'notify') {
        skip(candidate.identifier, 'stable-covers-it');
        return;
      }
    }

    if (origins.length === 0) {
      const unreachable = [
        ...attachedOrigins
          .filter((origin) => !isOriginRepliableFrom(origin, selfRepo))
          .map((origin) => `${origin.channel} in ${origin.owner}/${origin.repo}`),
        ...unrepliable.map((u) => u.channel),
      ];
      log(
        `::warning::write-back: ${candidate.identifier} shipped in v${gate.version} but no origin on it can be ` +
          `replied to (${unreachable.join(', ')}); posting nothing.`,
      );
      skip(candidate.identifier, 'origin-unrepliable');
      return;
    }

    const emailFailures = [];
    for (const origin of origins) {
      const label = originLabel(origin);
      const attachmentUrls = candidate.attachmentUrls ?? [];
      const marker = notificationMarkerUrl({ version: gate.version, originUrl: origin.url });
      const recordedMarkers = recordedNotificationMarkerUrls({
        version: gate.version,
        originUrl: origin.url,
      });
      const notifiedVersions = notificationVersions({
        attachmentUrls,
        originUrl: origin.url,
        channel,
      });
      if (
        recordedMarkers.some((recorded) => attachmentUrls.includes(recorded)) ||
        notifiedVersions.some(
          (version) =>
            isPublishedVersion(version) &&
            compareVersions(version, normalizeVersion(gate.version)) >= 0,
        )
      ) {
        skip(candidate.identifier, 'already-notified');
        continue;
      }
      const changeset = await readChangesetProse(candidate, { fixReferences });
      const recoveryFrom = unavailableNotificationVersions({
        attachmentUrls,
        originUrl: origin.url,
        channel,
        isPublishedVersion,
      });
      const subject =
        origin.channel === 'email'
          ? composeEmailSubject({
              identifier: origin.reportIdentifier,
              version: gate.version,
              channel,
              correction: recoveryFrom.length > 0,
              reportKind: origin.reportKind,
            })
          : undefined;
      const text =
        changeset === null
          ? null
          : composeReply({
              changeset,
              version: gate.version,
              originChannel: origin.channel,
              coverage: gate.coverage,
              channel,
              recoveryFrom,
            });

      if (!text) {
        log(
          `::warning::write-back: ${candidate.identifier} shipped in v${gate.version} but has no changeset prose ` +
            'behind it; posting nothing rather than a bare version.',
        );
        skip(candidate.identifier, 'no-prose');
        continue;
      }

      const closure =
        channel === 'stable' && origin.channel === 'github-issue'
          ? await readIssueClosure(origin)
          : null;
      const keptOpen =
        closure && !closure.close
          ? `${origin.url} (${closure.open.length ? `${closure.reason}: ${closure.open.join(', ')}` : closure.reason})`
          : null;

      const sendLive = live && (origin.channel !== 'email' || emailMode === 'live');
      if (!sendLive) {
        log(
          `::notice::write-back: [dry run] would reply to ${label} for ${candidate.identifier} ` +
            `(v${gate.version}, covers ${gate.coverage.join(', ')}).`,
        );
        log(
          `::notice::write-back: [dry run] ${recoveryFrom.length ? 'recovery correction' : 'release announcement'}: ${subject ? `${subject}: ` : ''}${text.replaceAll('\n', ' ')}`,
        );
        if (closure) {
          log(
            `::notice::write-back: [dry run] ${closure.close ? `would close ${origin.url} as completed` : `would not close ${keptOpen}`}.`,
          );
        }
        posted.push({
          identifier: candidate.identifier,
          origin: label,
          version: gate.version,
          dryRun: true,
          closed: closure?.close === true,
        });
        continue;
      }

      if (origin.channel === 'email') {
        let sent;
        try {
          sent = await postReply(origin, text, {
            subject,
            idempotencyKey: emailIdempotencyKey(candidate.id, marker),
          });
        } catch (err) {
          emailFailures.push(
            `${label}, on the ${channel} leg for v${gate.version} (${err.message})`,
          );
          continue;
        }
        const messageId = sent?.id ?? null;
        log(
          sent?.alreadyAccepted
            ? `::warning::write-back: Resend had already accepted a message to ${label} for ` +
                `${candidate.identifier} (v${gate.version}) under this ticket's key, with different text; ` +
                'recording the marker without sending again.'
            : `::notice::write-back: emailed ${label} for ${candidate.identifier} (v${gate.version}, ` +
                `Resend message ${messageId}); recording the marker next.`,
        );
        await recordNotification({
          issueId: candidate.id,
          url: marker,
          title: `Reporter notified: v${gate.version}`,
        });
        posted.push({
          identifier: candidate.identifier,
          origin: label,
          version: gate.version,
          dryRun: false,
          closed: false,
          messageId,
        });
        continue;
      }

      await recordNotification({
        issueId: candidate.id,
        url: marker,
        title: `Reporter notified: v${gate.version}`,
      });
      log(
        `::debug::write-back: marker written for ${label} (${candidate.identifier}); posting reply next.`,
      );
      try {
        await postReply(origin, text, { subject });
      } catch (err) {
        throw new NeedsHumanError(
          `marker for ${label} was written but the reply did NOT send (${err.message}). ` +
            `No future run will retry it; post the reply by hand${closure?.close ? ', then close the issue' : ''}.`,
        );
      }
      log(
        `::notice::write-back: replied to ${label} for ${candidate.identifier} ` +
          `(v${gate.version}).`,
      );
      const entry = {
        identifier: candidate.identifier,
        origin: label,
        version: gate.version,
        dryRun: false,
        closed: false,
      };
      posted.push(entry);
      if (!closure) continue;
      if (!closure.close) {
        const hint = KEPT_OPEN_HINTS[closure.reason];
        log(
          hint
            ? `::warning::write-back: did not close ${keptOpen}. No later run revisits it; ${hint}.`
            : `::notice::write-back: did not close ${keptOpen}.`,
        );
        continue;
      }
      try {
        await closeIssue(origin);
      } catch (err) {
        throw new NeedsHumanError(
          `the reply to ${origin.url} was sent but the issue did NOT close (${err.message}). ` +
            'No future run will retry it; close it by hand.',
        );
      }
      entry.closed = true;
      log(
        `::notice::write-back: closed ${origin.url} for ${candidate.identifier} (v${gate.version}).`,
      );
    }
    if (emailFailures.length > 0) {
      throw new Error(
        `email to ${emailFailures.join('; ')} did not send; the next run retries it. If Resend keeps ` +
          "refusing one address, end its retries by attaching that address's marker for that " +
          'version to the ticket, as RELEASES.md describes under the email reply leg',
      );
    }
  };

  let candidates;
  try {
    candidates = await listCandidates();
  } catch (error) {
    if (!(error instanceof LinearRateLimitError)) throw error;
    return {
      posted,
      skipped,
      errored: [
        {
          identifier: 'candidate-enumeration',
          message: error.message,
          disposition: 'retried-next-run',
        },
      ],
      deferred: null,
      dryRun: !live,
    };
  }
  let deferred = 0;
  for (const [index, candidate] of candidates.entries()) {
    try {
      await processCandidate(candidate);
    } catch (err) {
      const disposition = err instanceof NeedsHumanError ? 'needs-human' : 'retried-next-run';
      log(
        `::warning::write-back: ${candidate.identifier} could not be processed (${disposition}): ${err.message}`,
      );
      errored.push({ identifier: candidate.identifier, message: err.message, disposition });
      if (err instanceof LinearRateLimitError) {
        deferred = candidates.length - index - 1;
        break;
      }
    }
  }

  return { posted, skipped, errored, deferred, dryRun: !live };
}

export function runSummary(result, { linearRequests }) {
  return {
    dryRun: result.dryRun,
    linearRequests,
    deferred: result.deferred,
    posted: result.posted.filter((entry) => !entry.dryRun).length,
    previewed: result.posted.filter((entry) => entry.dryRun).length,
    closed: result.posted.filter((entry) => !entry.dryRun && entry.closed).length,
    skipped: result.skipped,
    errored: result.errored,
  };
}

export function runFailureMessage({ errored = [], deferred } = {}) {
  if (errored.length === 0) return null;
  if (deferred === null) {
    return `Candidate enumeration stopped: ${errored[0].message} The remaining count is unknown; no marker was written, and a later reconciliation can retry.`;
  }
  const head =
    `${errored.length} of the candidates could not be processed: ` +
    errored.map((e) => `${e.identifier} (${e.message})`).join('; ');

  const needsHuman = errored.filter((e) => e.disposition === 'needs-human');
  if (needsHuman.length === 0) {
    return `${head}. Every reply that failed was left unmarked, so the next release run picks them up again.`;
  }
  return (
    `${head}. ACTION REQUIRED: ${needsHuman.map((e) => e.identifier).join(', ')} ` +
    `${needsHuman.length === 1 ? 'was' : 'were'} marked as notified before a write failed; ` +
    'no future run will retry, so finish what each message above names by hand.'
  );
}

export const LINEAR_RETRY_ATTEMPTS = 3;
export const LINEAR_RETRY_BASE_MS = 500;
export const LINEAR_RETRY_CAP_MS = 8000;

export const REQUEST_TIMEOUT_MS = 15_000;

export function isRetryableStatus(status) {
  return status >= 500 && status < 600;
}

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export function isRetryableNetworkError(err) {
  for (
    let cur = err, depth = 0;
    cur && typeof cur === 'object' && depth < 5;
    cur = cur.cause, depth += 1
  ) {
    if (cur.name === 'TimeoutError') return true;
    if (RETRYABLE_NETWORK_CODES.has(cur.code)) return true;
    if (
      /fetch failed|socket hang up|other side closed|terminated|network/i.test(
        String(cur.message ?? ''),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function parseRetryAfterSeconds(header) {
  const seconds = Number(String(header ?? '').trim());
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export function retryDelayMs({
  attempt,
  retryAfterSeconds = null,
  base = LINEAR_RETRY_BASE_MS,
  cap = LINEAR_RETRY_CAP_MS,
  random = Math.random,
}) {
  if (retryAfterSeconds !== null) return Math.min(retryAfterSeconds * 1000, cap);
  const window = Math.min(base * 2 ** (attempt - 1), cap);
  return Math.round(window / 2 + random() * (window / 2));
}

class LinearRequestError extends Error {
  constructor(message, { retryable, retryAfterSeconds = null }) {
    super(message);
    this.name = 'LinearRequestError';
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function linearGraphql({
  apiKey,
  query,
  variables,
  fetchImpl = fetch,
  sleep = realSleep,
  random = Math.random,
  attempts = LINEAR_RETRY_ATTEMPTS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  log = () => {},
}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      let res;
      try {
        res = await fetchImpl(LINEAR_GRAPHQL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: apiKey },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new LinearRequestError(
          `Linear GraphQL request failed before any reply: ${err.message}`,
          {
            retryable: isRetryableNetworkError(err),
          },
        );
      }

      if (!res.ok) {
        let body = '';
        try {
          body = await res.text();
        } catch (err) {
          body = `<body unreadable: ${err.message}>`;
        }
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          payload = null;
        }
        if (
          res.status === 429 ||
          payload?.errors?.some((error) => error.extensions?.code === 'RATELIMITED')
        ) {
          throw new LinearRateLimitError(res.headers);
        }
        if (res.status === 401) {
          throw new LinearRequestError(
            `Linear GraphQL returned HTTP 401, so LINEAR_API_KEY has expired or been revoked; rotate the LINEAR_API_KEY secret: ${body.slice(0, 400)}`,
            { retryable: false },
          );
        }
        throw new LinearRequestError(
          `Linear GraphQL returned HTTP ${res.status}: ${body.slice(0, 400)}`,
          {
            retryable: isRetryableStatus(res.status),
            retryAfterSeconds: parseRetryAfterSeconds(res.headers?.get?.('retry-after')),
          },
        );
      }

      let payload;
      try {
        payload = await res.json();
      } catch (err) {
        throw new LinearRequestError(`Linear GraphQL reply could not be read: ${err.message}`, {
          retryable: isRetryableNetworkError(err),
        });
      }
      if (payload.errors?.length) {
        if (payload.errors.some((error) => error.extensions?.code === 'RATELIMITED')) {
          throw new LinearRateLimitError(res.headers);
        }
        throw new LinearRequestError(
          `Linear GraphQL error: ${payload.errors.map((e) => e.message).join('; ')}`,
          {
            retryable: false,
          },
        );
      }
      return payload.data;
    } catch (err) {
      if (attempt >= attempts || !err.retryable) throw err;
      const delay = retryDelayMs({ attempt, retryAfterSeconds: err.retryAfterSeconds, random });
      log(
        `::notice::write-back: Linear call failed transiently (${err.message}); retrying in ${delay}ms ` +
          `(attempt ${attempt + 1} of ${attempts}).`,
      );
      await sleep(delay);
    }
  }
}

export function toNode(raw) {
  return {
    id: raw.id,
    identifier: raw.identifier,
    stateType: raw.state?.type ?? 'unknown',
    labels: (raw.labels?.nodes ?? []).map((l) => l.name),
    attachmentUrls: (raw.attachments?.nodes ?? []).map((a) => a.url),
    hasChildren: Array.isArray(raw.children?.nodes)
      ? raw.children.nodes.length > 0 || raw.children.pageInfo?.hasNextPage !== false
      : undefined,
  };
}

export function toContactNode(raw) {
  const labels = (raw.labels?.nodes ?? []).map((label) => label.name);
  const canonical =
    raw.state?.type === 'duplicate'
      ? (raw.relations?.nodes ?? []).find((relation) => relation.type === 'duplicate')?.relatedIssue
          ?.id
      : raw.id;
  return {
    targetId: canonical ?? null,
    address: parseContactEmail(raw.description),
    reportIdentifier: raw.identifier,
    reportKind: labels.includes('ok:intake') ? 'bug-report' : 'feedback',
    own: canonical === raw.id,
  };
}

export async function listCandidatesWithContacts({ paginate, redactor }) {
  const candidates = await paginate(CANDIDATE_QUERY, toNode);
  const contacts = await paginate(CONTACT_EMAIL_QUERY, toContactNode);
  for (const contact of contacts) redactor?.add(contact.address);
  return attachContactEmails(candidates, contacts);
}

export function attachContactEmails(candidates, contactNodes) {
  const byTarget = new Map();
  const ordered = [...contactNodes].sort((a, b) => Number(b.own) - Number(a.own));
  for (const node of ordered) {
    if (!node.targetId || !node.address) continue;
    const list = byTarget.get(node.targetId) ?? [];
    const address = node.address.toLowerCase();
    if (!list.some((c) => c.address.toLowerCase() === address)) {
      list.push({
        address: node.address,
        reportIdentifier: node.reportIdentifier,
        reportKind: node.reportKind,
      });
    }
    byTarget.set(node.targetId, list);
  }
  return candidates.map((candidate) =>
    byTarget.has(candidate.id) ? { ...candidate, contacts: byTarget.get(candidate.id) } : candidate,
  );
}

async function paginate({ apiKey, query, variables, log, fetchImpl, toItem = toNode }) {
  const collected = [];
  let after = null;
  do {
    const data = await linearGraphql({
      apiKey,
      query,
      variables: { ...variables, after },
      log,
      fetchImpl,
    });
    const page = data?.issues;
    if (!page)
      throw new Error(
        'Linear returned no issues connection; refusing to treat that as an empty result.',
      );
    collected.push(...page.nodes.map(toItem));
    after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return collected;
}

function runGit(args) {
  const res = spawnSync('git', args, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${res.status}): ${String(res.stderr || '').trim()}`,
    );
  }
  return String(res.stdout || '');
}

function realReadCommitMessage(sha) {
  return runGit(['show', '-s', '--format=%B', sha]);
}

const REC_SEP = '\x1e';
const UNIT_SEP = '\x1f';

function realFindMirroredCommits(privateSha) {
  const out = runGit([
    'log',
    '--all',
    '--fixed-strings',
    `--grep=GitOrigin-RevId: ${privateSha}`,
    `--format=%H${UNIT_SEP}%B${REC_SEP}`,
  ]);
  const commits = [];
  for (const record of out.split(REC_SEP)) {
    const trimmed = record.replace(/^\n+/, '');
    if (!trimmed.trim()) continue;
    const sep = trimmed.indexOf(UNIT_SEP);
    if (sep === -1) continue;
    commits.push({ sha: trimmed.slice(0, sep).trim(), message: trimmed.slice(sep + 1) });
  }
  return commits;
}

export function selectGhToken({ owner, repo, env }) {
  const crossRepo = String(env.CROSS_REPO_TOKEN ?? '').trim();
  if (!crossRepo) return null;
  const self = canonicalRepository(env.GITHUB_REPOSITORY);
  return canonicalRepository(`${owner}/${repo}`) === self ? null : crossRepo;
}

function gh(args, target, { timeout } = {}) {
  const token = target ? selectGhToken({ ...target, env: process.env }) : null;
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: token ? { ...process.env, GH_TOKEN: token } : process.env,
    timeout,
  });
}

function realResolvePrMergeSha({ owner, repo, number }) {
  let out;
  try {
    out = gh(
      [
        'api',
        `repos/${owner}/${repo}/pulls/${number}`,
        '--jq',
        '[.state, (.merged_at // "null"), (.merge_commit_sha // "null"), (.base.ref // "")] | join("\\t")',
      ],
      {
        owner,
        repo,
      },
    );
  } catch (err) {
    throw new Error(
      `gh api repos/${owner}/${repo}/pulls/${number} failed: ${String(err?.stderr || err?.message || '').trim()}`,
    );
  }
  return parsePullRequestOutput(out, { owner, repo, number });
}

export function parsePullRequestOutput(out, { owner, repo, number } = {}) {
  const [state = '', mergedAt = '', sha = '', baseRef = ''] = String(out ?? '')
    .trimEnd()
    .split('\t')
    .map((s) => s.trim());
  const normalizedBase = baseRef || null;
  if (mergedAt && mergedAt !== 'null') {
    if (!FULL_SHA_RE.test(sha || '')) {
      throw new Error(`${owner}/${repo}#${number} has no usable merge_commit_sha (got '${sha}').`);
    }
    return { state: 'merged', sha: sha.toLowerCase(), baseRef: normalizedBase };
  }
  if (state === 'open') {
    return { state: 'open', sha: null, baseRef: normalizedBase };
  }
  if (state === 'closed') {
    return { state: 'closed-unmerged', sha: null, baseRef: normalizedBase };
  }
  throw new Error(`${owner}/${repo}#${number} returned unexpected state '${state}'.`);
}

export function isCommitAncestorWith(runGh, { owner, repo, base, head }) {
  let out;
  try {
    out = runGh(
      ['api', `repos/${owner}/${repo}/compare/${base}...${head}?per_page=1`, '--jq', '.status'],
      { owner, repo },
      { timeout: REQUEST_TIMEOUT_MS },
    );
  } catch (err) {
    const stderr = String(err?.stderr ?? '');
    if (/no common ancestor/i.test(stderr)) return false;
    throw new Error(
      `gh api repos/${owner}/${repo}/compare/${base}...${head} failed: ${String(err?.stderr || err?.message || '').trim()}`,
    );
  }
  const status = String(out ?? '').trim();
  if (status === 'ahead' || status === 'identical') return true;
  if (status === 'behind' || status === 'diverged') return false;
  throw new Error(
    `gh api repos/${owner}/${repo}/compare/${base}...${head} returned unexpected compare status '${status}'.`,
  );
}

export function changesetDirFor(repo) {
  return isPublicMirrorRepository(`inkeep/${repo}`)
    ? '.changeset/'
    : 'public/openknowledge/.changeset/';
}

export function changesetDirsFor(repo) {
  const dir = changesetDirFor(repo);
  const earlier = preMovePath(dir.slice(0, -1));
  return earlier === null ? [dir] : [dir, `${earlier}/`];
}

export function findChangesetPath(filenames, { repo } = {}) {
  const dirs = changesetDirsFor(repo);
  const isChangeset = (name) =>
    dirs.some((dir) => name.startsWith(dir) && /^[^/]+\.md$/.test(name.slice(dir.length))) &&
    !name.endsWith('/README.md') &&
    !name.includes('.private.');
  return filenames.map((name) => String(name).trim()).find(isChangeset) ?? null;
}

function realReadChangesetProse(_candidate, { fixReferences }, resolvePrMergeSha) {
  const pulls = selectChangesetPulls(fixReferences, {
    resolvePrMergeSha,
    defaultRepo: DEFAULT_PRIVATE_REPO,
    selfRepo: process.env.GITHUB_REPOSITORY,
  });
  for (const pull of pulls) {
    let names;
    try {
      names = gh(
        [
          'api',
          `repos/${pull.owner}/${pull.repo}/pulls/${pull.number}/files`,
          '--paginate',
          '--jq',
          '.[].filename',
        ],
        pull,
      );
    } catch (err) {
      throw new Error(
        `gh api pulls/${pull.number}/files failed: ${String(err?.stderr || err?.message || '').trim()}`,
      );
    }

    const changesetPath = findChangesetPath(names.split('\n'), { repo: pull.repo });
    if (!changesetPath) continue;

    let raw;
    try {
      raw = gh(
        [
          'api',
          `repos/${pull.owner}/${pull.repo}/contents/${changesetPath}?ref=refs/pull/${pull.number}/head`,
          '--jq',
          '.content',
        ],
        pull,
      );
    } catch (err) {
      throw new Error(
        `gh api contents/${changesetPath} failed: ${String(err?.stderr || err?.message || '').trim()}`,
      );
    }

    const decoded = Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8');
    const parsed = parseChangeset(decoded);
    if (parsed) return parsed;
  }
  return null;
}

export function parseChangeset(raw) {
  const text = String(raw ?? '');
  const withoutFrontmatter = text.replace(/^\s*---[\s\S]*?---\s*/, '').trim();
  if (!withoutFrontmatter) return null;
  const [firstLine] = withoutFrontmatter.split('\n');
  return { title: firstLine.trim(), body: withoutFrontmatter };
}

export async function sendReporterEmail({
  origin,
  text,
  subject,
  idempotencyKey,
  apiKey,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error('RESEND_API_KEY is required to email a reporter');
  if (!idempotencyKey) throw new Error('an idempotency key is required to email a reporter');
  const res = await fetchImpl(RESEND_EMAILS_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      from: EMAIL_FROM,
      to: [origin.address],
      reply_to: EMAIL_REPLY_TO,
      subject,
      text,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = null;
  }
  if (res.ok) return { id: typeof payload?.id === 'string' ? payload.id : null };
  if (res.status === 409 && payload?.name === 'invalid_idempotent_request') {
    return { id: null, alreadyAccepted: true };
  }
  throw new Error(`Resend returned HTTP ${res.status}: ${body.slice(0, 200)}`);
}

async function realPostReply(origin, text, { subject, idempotencyKey, resendKey } = {}) {
  if (origin.channel === 'email') {
    return sendReporterEmail({ origin, text, subject, idempotencyKey, apiKey: resendKey });
  }
  if (origin.channel === 'github-issue') {
    execFileSync(
      'gh',
      [
        'api',
        `repos/${origin.owner}/${origin.repo}/issues/${origin.number}/comments`,
        '-f',
        `body=${text}`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return;
  }
  if (origin.channel === 'discord-thread') {
    const url = process.env.DISCORD_NOTIFY_URL;
    const token = process.env.DISCORD_NOTIFY_TOKEN;
    if (!url || !token)
      throw new Error('DISCORD_NOTIFY_URL / DISCORD_NOTIFY_TOKEN are required to reply on Discord');
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ threadId: origin.threadId, content: text }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(
        `notify endpoint returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      );
    }
    return;
  }
  throw new Error(`no reply transport for origin channel '${origin.channel}'`);
}

export function createIssueClosureReader({ readIssueState, queryCarriers }) {
  return async (origin) => {
    const issueState = await readIssueState(origin);
    if (issueState !== 'open') return planIssueClose({ issueState });
    const data = await queryCarriers(
      `https://github.com/${origin.owner}/${origin.repo}/issues/${origin.number}`,
    );
    const connection = data?.attachmentsForURL;
    if (!connection) {
      throw new Error(
        `Linear returned no attachments connection for ${origin.url}; refusing to treat that as no carriers.`,
      );
    }
    return planIssueClose({
      issueState,
      carriers: connection.nodes.map((node) => ({
        identifier: node.issue?.identifier,
        stateType: node.issue?.state?.type,
      })),
      carriersComplete: connection.pageInfo?.hasNextPage === false,
    });
  };
}

export function readIssueStateWith(runGh, origin) {
  try {
    return runGh(
      [
        'api',
        `repos/${origin.owner}/${origin.repo}/issues/${origin.number}`,
        '--jq',
        'if .pull_request then "pull-request" else .state end',
      ],
      origin,
      { timeout: REQUEST_TIMEOUT_MS },
    ).trim();
  } catch (err) {
    if (/\(HTTP (?:404|410)\)/.test(String(err?.stderr ?? ''))) return 'gone';
    throw new Error(
      `gh api issues/${origin.number} failed: ${String(err?.stderr || err?.message || '').trim()}`,
    );
  }
}

function realCloseIssue(origin) {
  gh(
    [
      'api',
      '--method',
      'PATCH',
      `repos/${origin.owner}/${origin.repo}/issues/${origin.number}`,
      '-f',
      'state=closed',
      '-f',
      'state_reason=completed',
    ],
    origin,
    { timeout: REQUEST_TIMEOUT_MS },
  );
}

const output = createRunOutput();

async function main() {
  const { log, redactor } = output;
  const apiKey = (process.env.LINEAR_API_KEY ?? '').trim();
  if (!apiKey) {
    log(
      '::notice::write-back: LINEAR_API_KEY is not set on this repo, so there is nothing to enumerate. ' +
        'Add it as a repo secret to enable reporter write-back. Nothing was posted.',
    );
    return;
  }

  const live = process.env.WRITE_BACK_MODE === 'live';
  if (!live) {
    log(
      '::notice::write-back: running in dry-run mode (set WRITE_BACK_MODE=live to arm reporter replies).',
    );
  }

  const releaseTag = process.env.RELEASE_TAG;
  const channel = deriveChannel(releaseTag);
  if (!channel) {
    throw new Error(
      `RELEASE_TAG must be a release tag of this cadence, v0.36.0 or v0.36.0-beta.3 ` +
        `(got ${JSON.stringify(releaseTag)}).`,
    );
  }

  const stableTags = realPublishedReleaseTags();
  requirePublishedRelease(releaseTag, stableTags);
  const contains = createTagContainment();
  const resolvePrMergeSha = memoize(
    realResolvePrMergeSha,
    ({ owner, repo, number }) => `${owner}/${repo}/${number}`,
  );
  const versionFor = createVersionFor({
    stableTags,
    findMirroredCommits: realFindMirroredCommits,
    contains,
    resolvePrMergeSha,
    readCommitMessage: realReadCommitMessage,
    isCommitAncestor: (ref) => isCommitAncestorWith(gh, ref),
    log,
  });

  const classifyRelease = makeReleaseWindow({ releaseTag, channel });
  log(
    `::notice::write-back: ${channel} reconciliation from ${writeBackPolicy.minimumVersion[channel]} through ${releaseTag}; unnotified releases do not expire.`,
  );

  if (!String(process.env.CROSS_REPO_TOKEN ?? '').trim()) {
    log(
      `::warning::write-back: no CROSS_REPO_TOKEN, so reads against ${DEFAULT_PRIVATE_REPO} run on this repo's own ` +
        'token and will 404. Those 404s mean "not authorised", not "no such pull request".',
    );
  }

  const resendKey = String(process.env.RESEND_API_KEY ?? '').trim();
  const emailMode = resolveEmailMode({
    resendKey,
    live,
    emailModeVariable: process.env.WRITE_BACK_EMAIL_MODE,
  });
  if (emailMode === 'off') {
    log(
      '::notice::write-back: RESEND_API_KEY is not set, so contact emails are not read as a reply channel; ' +
        'a ticket whose only reachable reporter left one is skipped as email-unconfigured.',
    );
  } else if (emailMode === 'dry-run') {
    log(
      '::notice::write-back: email replies are previewed, not sent (set WRITE_BACK_EMAIL_MODE=live, ' +
        'with WRITE_BACK_MODE=live, to arm them).',
    );
  }

  let linearRequests = 0;
  const fetchImpl = (...args) => {
    linearRequests++;
    return fetch(...args);
  };
  const result = await runWriteBack({
    listCandidates: () =>
      listCandidatesWithContacts({
        paginate: (query, toItem) =>
          paginate({ apiKey, query, variables: {}, log, fetchImpl, toItem }),
        redactor,
      }),
    listChildren: (parentId) =>
      paginate({ apiKey, query: CHILDREN_QUERY, variables: { parentId }, log, fetchImpl }),
    versionFor: (node) => versionFor(node, channel),
    stableVersionFor: (node) => versionFor(node, 'stable'),
    isPublishedVersion: (version) => stableTags.includes(`v${version}`),
    classifyRelease,
    channel,
    emailMode,
    readChangesetProse: (candidate, ctx) =>
      realReadChangesetProse(candidate, ctx, resolvePrMergeSha),
    postReply: (origin, text, message) => realPostReply(origin, text, { ...message, resendKey }),
    readIssueClosure: createIssueClosureReader({
      readIssueState: (origin) => readIssueStateWith(gh, origin),
      queryCarriers: (url) =>
        linearGraphql({ apiKey, query: ISSUE_CARRIERS_QUERY, variables: { url }, log, fetchImpl }),
    }),
    closeIssue: realCloseIssue,
    recordNotification: async ({ issueId, url, title }) => {
      const data = await linearGraphql({
        fetchImpl,
        apiKey,
        query:
          'mutation Mark($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }',
        variables: { input: { issueId, url, title } },
        log,
      });
      if (!data?.attachmentCreate?.success) {
        throw new Error(`Linear attachmentCreate reported failure for issue ${issueId}`);
      }
    },
    live,
    log,
  });

  log(JSON.stringify(runSummary(result, { linearRequests })));

  const failure = runFailureMessage(result);
  if (failure) throw new Error(failure);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    output.error(`::error::write-back: ${err.message}`);
    process.exit(1);
  });
}

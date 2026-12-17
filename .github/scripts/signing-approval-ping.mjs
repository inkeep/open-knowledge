import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SIGNING_JOB_PREFIXES = ['build-macos', 'build-windows'];
export const NOT_STARTED_STATUSES = ['queued', 'waiting', 'pending', 'requested'];
export const POLL_SECONDS = 30;
export const DEADLINE_SECONDS = 50 * 60;
export const SETTLE_SECONDS = 60;

export const isSigningJob = (job) =>
  SIGNING_JOB_PREFIXES.some((prefix) => job.name === prefix || job.name.startsWith(`${prefix} (`));

export function signingState(jobs) {
  const signing = jobs.filter(isSigningJob);
  const prepare = jobs.find((job) => job.name === 'prepare');
  return {
    waiting: signing.filter((job) => job.status === 'waiting').map((job) => job.name),
    unstarted: signing.filter((job) => NOT_STARTED_STATUSES.includes(job.status)).length,
    prepareCompletedAt: prepare?.status === 'completed' ? Date.parse(prepare.completed_at) : null,
  };
}

const RELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

function parseReleaseTag(tag) {
  const match = RELEASE_TAG_RE.exec(tag);
  if (match === null) return null;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  const beta = match[4] === undefined ? null : Number(match[4]);
  return {
    major,
    key: [major, minor, patch, beta ?? Number.POSITIVE_INFINITY],
    beta: beta !== null,
  };
}

function compareKeys(a, b) {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function runTitleTag(title) {
  return /^Desktop release (v\S+)$/.exec(String(title ?? '').trim())?.[1] ?? null;
}

export function olderBetaOfSameLine(candidate, tag) {
  const current = parseReleaseTag(tag);
  const other = parseReleaseTag(candidate);
  if (current === null || other === null) return false;
  if (!current.beta || !other.beta || other.major !== current.major) return false;
  return compareKeys(other.key, current.key) < 0;
}

export function previousReleaseTag(tag, tags) {
  const current = parseReleaseTag(tag);
  if (current === null) return null;
  let best = null;
  for (const candidate of tags) {
    const parsed = parseReleaseTag(candidate);
    if (parsed === null || parsed.major !== current.major || parsed.beta !== current.beta) continue;
    if (compareKeys(parsed.key, current.key) >= 0) continue;
    if (best === null || compareKeys(parsed.key, best.parsed.key) > 0)
      best = { tag: candidate, parsed };
  }
  return best?.tag ?? null;
}

export function whatChangedUrl({ repository, tag, previous, commit = null }) {
  if (previous !== null) return `https://github.com/${repository}/compare/${previous}...${tag}`;
  return commit === null
    ? `https://github.com/${repository}/tree/${tag}`
    : `https://github.com/${repository}/commit/${commit}`;
}

const oneLine = (error) => String(error?.message ?? error).replace(/\s*\n\s*/g, ' ');

export function changesLabel({ tag, previous, commit }) {
  if (previous !== null) return `${previous}...${tag}`;
  return commit === null ? `the ${tag} source` : `the ${tag} commit`;
}

export function resolveChangesLink({ repository, tag, releases, ownRef }) {
  const published = (releases ?? [])
    .filter((release) => release.draft === false)
    .map((release) => release.tag_name);
  const previous = previousReleaseTag(tag, published);
  const commit = ownRef?.object?.type === 'commit' ? ownRef.object.sha : null;
  return {
    previous,
    url: whatChangedUrl({ repository, tag, previous, commit }),
    label: changesLabel({ tag, previous, commit }),
  };
}

export function needsPing(lastWaiting, waiting) {
  const stillWaiting = waiting.filter((name) => lastWaiting.includes(name));
  const newlyWaiting = waiting.filter((name) => !lastWaiting.includes(name));
  return newlyWaiting.length > 0 && stillWaiting.length === 0;
}

export function buildApprovalPingPayload({
  tag,
  runUrl,
  mentions,
  waiting,
  changesUrl,
  changesLabel: label,
  superseded = '',
}) {
  const who = mentions.trim() === '' ? 'Release reviewers' : mentions.trim();
  const jobs = waiting.join(', ');
  const replaced =
    superseded.trim() === ''
      ? ''
      : `\nCancelled older betas still waiting, which this one replaces: ${superseded.trim()}`;
  const text = `${who}: OpenKnowledge desktop release ${tag} needs your approval to sign. Review it at ${runUrl}. What changed: ${changesUrl}${replaced.replace('\n', '. ')}`;
  return {
    text,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:raised_hand: ${who}\n*OpenKnowledge desktop release ${tag} needs your approval to sign.*\nWaiting: ${jobs}\nWhat changed: <${changesUrl}|${label}>${replaced}`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Review deployments' },
            url: runUrl,
            style: 'primary',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'What changed' },
            url: changesUrl,
          },
        ],
      },
    ],
  };
}

export async function watchForApprovals({
  listJobs,
  post,
  sleep,
  now,
  tag,
  runUrl,
  mentions,
  changesUrl,
  changesLabel: label,
  superseded = '',
  minWatchSeconds = 0,
}) {
  const startedAt = now();
  let lastWaiting = [];
  const pings = [];
  for (;;) {
    let jobs;
    try {
      jobs = await listJobs();
    } catch (error) {
      console.error(`::warning::Could not list this run's jobs: ${oneLine(error)}`);
      jobs = null;
    }
    if (jobs !== null) {
      const state = signingState(jobs);
      let delivered = true;
      if (needsPing(lastWaiting, state.waiting)) {
        const payload = buildApprovalPingPayload({
          tag,
          runUrl,
          mentions,
          waiting: state.waiting,
          changesUrl,
          changesLabel: label,
          superseded,
        });
        delivered = await post(payload);
        if (delivered) pings.push(state.waiting);
      }
      if (delivered) lastWaiting = state.waiting;
      const settled =
        state.prepareCompletedAt !== null &&
        now() - state.prepareCompletedAt >= SETTLE_SECONDS * 1000;
      const watchedLongEnough = now() - startedAt >= minWatchSeconds * 1000;
      if (settled && watchedLongEnough && state.unstarted === 0)
        return { pings, reason: 'every signing job has started' };
    }
    if (now() - startedAt >= DEADLINE_SECONDS * 1000) return { pings, reason: 'deadline reached' };
    await sleep(POLL_SECONDS * 1000);
  }
}

export async function postToSlack({ webhook, payload, tag, fetchImpl = fetch }) {
  try {
    const response = await fetchImpl(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      console.log(
        `::warning::Slack answered ${response.status} to the approval ping; trying again at the next poll.`,
      );
      return false;
    }
    console.log(`::notice::Approval ping sent for ${tag}.`);
    return true;
  } catch (error) {
    console.log(
      `::warning::The approval ping could not reach Slack (${oneLine(error)}); trying again at the next poll.`,
    );
    return false;
  }
}

async function main() {
  const { GITHUB_REPOSITORY, RUN_ID, RUN_URL } = process.env;
  const RELEASE_TAG =
    process.env.RELEASE_TAG || String(process.env.RUN_TITLE ?? '').replace(/^Desktop release /, '');
  const gh = (args) =>
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  let releases = null;
  let ownRef = null;
  try {
    releases = gh([
      '--paginate',
      `repos/${GITHUB_REPOSITORY}/releases?per_page=100`,
      '--jq',
      '.[] | {tag_name, draft}',
    ])
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
  } catch (error) {
    console.log(
      `::warning::Could not list the published releases (${oneLine(error)}); the What changed link shows this release alone.`,
    );
  }
  try {
    ownRef = JSON.parse(gh([`repos/${GITHUB_REPOSITORY}/git/ref/tags/${RELEASE_TAG}`]));
  } catch (error) {
    console.log(`::warning::Could not read the ${RELEASE_TAG} tag (${oneLine(error)}).`);
  }
  const changes = resolveChangesLink({
    repository: GITHUB_REPOSITORY,
    tag: RELEASE_TAG,
    releases,
    ownRef,
  });
  if (process.env.SUMMARY_ONLY === 'true') {
    try {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### Signing approval for ${RELEASE_TAG}\n\nWhat changed: [${changes.label}](${changes.url})\n`,
      );
    } catch (error) {
      console.log(`::warning::Could not write the job summary (${oneLine(error)}).`);
    }
    return;
  }
  const webhook = process.env.SLACK_RELEASES_WEBHOOK_URL || process.env.SLACK_WEBHOOK_URL || '';
  if (webhook === '') {
    console.log('::notice::No Slack webhook secret set, so no approval ping is sent.');
    return;
  }
  const mentions = process.env.RELEASE_SIGNING_SLACK_MENTIONS ?? '';
  if (mentions.trim() === '') {
    console.log(
      '::warning::RELEASE_SIGNING_SLACK_MENTIONS is not set, so the approval ping mentions nobody.',
    );
  }
  const listJobs = async () =>
    JSON.parse(
      execFileSync(
        'gh',
        [
          'api',
          '--paginate',
          '--slurp',
          `repos/${GITHUB_REPOSITORY}/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100`,
        ],
        { encoding: 'utf8', timeout: 60_000 },
      ),
    ).flatMap((page) => page.jobs);
  const post = (payload) => postToSlack({ webhook, payload, tag: RELEASE_TAG });
  const result = await watchForApprovals({
    listJobs,
    post,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    tag: RELEASE_TAG,
    runUrl: RUN_URL,
    mentions,
    changesUrl: changes.url,
    changesLabel: changes.label,
    superseded: process.env.SUPERSEDED ?? '',
    minWatchSeconds: Number(process.env.MIN_WATCH_SECONDS ?? 0),
  });
  console.log(`Stopped watching: ${result.reason}; ${result.pings.length} ping(s) sent.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

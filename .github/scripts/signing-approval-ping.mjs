import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SIGNING_JOB_PREFIXES = ['build-macos', 'build-windows'];
export const NOT_STARTED_STATUSES = ['queued', 'waiting', 'pending', 'requested'];
export const POLL_SECONDS = 30;
export const DEADLINE_SECONDS = 50 * 60;
export const SETTLE_SECONDS = 60;

const isSigningJob = (job) =>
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

export function needsPing(lastWaiting, waiting) {
  const stillWaiting = waiting.filter((name) => lastWaiting.includes(name));
  const newlyWaiting = waiting.filter((name) => !lastWaiting.includes(name));
  return newlyWaiting.length > 0 && stillWaiting.length === 0;
}

export function buildApprovalPingPayload({ tag, runUrl, mentions, waiting }) {
  const who = mentions.trim() === '' ? 'Release reviewers' : mentions.trim();
  const jobs = waiting.join(', ');
  const text = `${who}: OpenKnowledge desktop release ${tag} needs your approval to sign. Review it at ${runUrl}`;
  return {
    text,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:raised_hand: ${who}\n*OpenKnowledge desktop release ${tag} needs your approval to sign.*\nWaiting: ${jobs}`,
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
      console.error(`::warning::Could not list this run's jobs: ${error.message}`);
      jobs = null;
    }
    if (jobs !== null) {
      const state = signingState(jobs);
      let delivered = true;
      if (needsPing(lastWaiting, state.waiting)) {
        const payload = buildApprovalPingPayload({ tag, runUrl, mentions, waiting: state.waiting });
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
      `::warning::The approval ping could not reach Slack (${error.message}); trying again at the next poll.`,
    );
    return false;
  }
}

async function main() {
  const { GITHUB_REPOSITORY, RUN_ID, RUN_URL } = process.env;
  const RELEASE_TAG =
    process.env.RELEASE_TAG || String(process.env.RUN_TITLE ?? '').replace(/^Desktop release /, '');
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
    minWatchSeconds: Number(process.env.MIN_WATCH_SECONDS ?? 0),
  });
  console.log(`Stopped watching: ${result.reason}; ${result.pings.length} ping(s) sent.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

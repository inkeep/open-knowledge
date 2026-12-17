import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isSigningJob, olderBetaOfSameLine, runTitleTag } from './signing-approval-ping.mjs';

const UNFINISHED_STATUSES = new Set(['in_progress', 'queued', 'waiting', 'pending', 'requested']);
const NOT_STARTED_STATUSES = new Set(['queued', 'waiting', 'pending', 'requested']);

export function stillWaitingForSigning(jobs) {
  const signing = jobs.filter(
    (job) => isSigningJob(job) && !(job.status === 'completed' && job.conclusion === 'skipped'),
  );
  return signing.length > 0 && signing.every((job) => job.status === 'waiting');
}

export function olderWaitingCandidates({ tag, runId, runs }) {
  return runs
    .filter((run) => run.id !== runId && run.status === 'waiting')
    .map((run) => ({ ...run, tag: runTitleTag(run.title) }))
    .filter((run) => run.tag !== null && olderBetaOfSameLine(run.tag, tag));
}

export function signingStarted(jobs) {
  return jobs.some(
    (job) =>
      isSigningJob(job) &&
      !NOT_STARTED_STATUSES.has(job.status) &&
      !(job.status === 'completed' && job.conclusion === 'skipped'),
  );
}

export function passedPrepare(jobs) {
  return jobs.some(
    (job) => job.name === 'prepare' && job.status === 'completed' && job.conclusion === 'success',
  );
}

export function newerBetaCandidates({ tag, runId, runs, publishedTags }) {
  const published = publishedTags.find((candidate) => olderBetaOfSameLine(tag, candidate));
  const running = runs
    .filter((run) => run.id !== runId && UNFINISHED_STATUSES.has(run.status))
    .map((run) => ({ ...run, tag: runTitleTag(run.title) }))
    .filter((run) => run.tag !== null && olderBetaOfSameLine(tag, run.tag));
  return { published: published ?? null, running };
}

const oneLine = (error) => String(error?.message ?? error).replace(/\s*\n\s*/g, ' ');

async function replacedBy({ tag, runId, runs, publishedTags, listJobs }) {
  const { published, running } = newerBetaCandidates({ tag, runId, runs, publishedTags });
  if (published !== null) return `${published} is already published`;
  for (const run of running) {
    if (passedPrepare(await listJobs(run.id))) return `${run.tag} has passed prepare`;
  }
  return null;
}

export async function supersede({
  tag,
  runId,
  listRuns,
  listPublishedTags,
  listJobs,
  cancel,
  reportSelf,
  log,
}) {
  const runs = await listRuns();
  const reason = await replacedBy({
    tag,
    runId,
    runs,
    publishedTags: await listPublishedTags(),
    listJobs,
  });
  if (reason !== null) {
    if (!signingStarted(await listJobs(runId))) {
      await reportSelf(reason);
      try {
        await cancel(runId);
        return { cancelled: [], self: reason, errors: [] };
      } catch (error) {
        return {
          cancelled: [],
          self: null,
          errors: [
            `this run, superseded because ${reason}, could not cancel itself: ${oneLine(error)}`,
          ],
        };
      }
    }
    log(`${tag} is superseded (${reason}), but its signing already started, so it runs on.`);
  }
  const cancelled = [];
  const errors = [];
  for (const run of olderWaitingCandidates({ tag, runId, runs })) {
    try {
      if (!stillWaitingForSigning(await listJobs(run.id))) {
        log(`Left run ${run.id} (${run.tag}) alone: it is not waiting for signing approval.`);
        continue;
      }
      await cancel(run.id);
      cancelled.push(run);
    } catch (error) {
      errors.push(`run ${run.id} (${run.tag}): ${oneLine(error)}`);
    }
  }
  return { cancelled, self: null, errors };
}

async function main() {
  const { GITHUB_REPOSITORY, GITHUB_SERVER_URL, RELEASE_TAG } = process.env;
  const runId = Number(process.env.RUN_ID);
  const since = new Date(Date.now() - 61 * 86_400_000).toISOString().slice(0, 10);
  const gh = (args) =>
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  const lines = (text) =>
    text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
  let result = { cancelled: [], self: null, errors: [] };
  try {
    result = await supersede({
      tag: RELEASE_TAG,
      runId,
      listRuns: async () =>
        lines(
          gh([
            '--paginate',
            `repos/${GITHUB_REPOSITORY}/actions/workflows/desktop-release.yml/runs?created=%3E%3D${since}&per_page=100`,
            '--jq',
            '.workflow_runs[] | {id, status, title: .display_title}',
          ]),
        ),
      listPublishedTags: async () =>
        lines(
          gh([
            '--paginate',
            `repos/${GITHUB_REPOSITORY}/releases?per_page=100`,
            '--jq',
            '.[] | select(.draft == false) | {tag: .tag_name}',
          ]),
        ).map((entry) => entry.tag),
      listJobs: async (id) =>
        lines(
          gh([
            '--paginate',
            `repos/${GITHUB_REPOSITORY}/actions/runs/${id}/jobs?filter=latest&per_page=100`,
            '--jq',
            '.jobs[] | {name, status, conclusion}',
          ]),
        ),
      cancel: async (id) => {
        gh(['--method', 'POST', `repos/${GITHUB_REPOSITORY}/actions/runs/${id}/cancel`]);
      },
      reportSelf: async (reason) => {
        console.log(
          `::notice::${RELEASE_TAG} is superseded (${reason}), so this run is cancelling itself before signing.`,
        );
        if (process.env.GITHUB_STEP_SUMMARY) {
          appendFileSync(
            process.env.GITHUB_STEP_SUMMARY,
            `### Superseded beta runs\n\n${RELEASE_TAG} is superseded (${reason}), so this run cancelled itself before signing.\n`,
          );
        }
      },
      log: (message) => console.log(message),
    });
  } catch (error) {
    console.log(
      `::warning::Could not check for superseded beta runs (${oneLine(error)}); this step cancelled nothing.`,
    );
  }
  for (const error of result.errors) {
    console.log(`::warning::Could not cancel ${error}.`);
  }
  const described = result.cancelled.map(
    (run) => `${run.tag} (${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${run.id})`,
  );
  for (const line of described) {
    console.log(
      `::notice::Cancelled the waiting release run for ${line}, which ${RELEASE_TAG} supersedes.`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY && described.length > 0) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Superseded beta runs\n\n${RELEASE_TAG} replaces these older betas, whose runs were still waiting for signing approval, so they were cancelled:\n\n${described.map((line) => `- ${line}`).join('\n')}\n`,
    );
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `superseded=${described.join('; ')}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

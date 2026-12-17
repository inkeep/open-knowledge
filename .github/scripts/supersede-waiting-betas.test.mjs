import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import {
  newerBetaCandidates,
  olderWaitingCandidates,
  passedPrepare,
  signingStarted,
  stillWaitingForSigning,
  supersede,
} from './supersede-waiting-betas.mjs';

const signing = (status, { windows = status } = {}) => [
  { name: 'prepare', status: 'completed', conclusion: 'success' },
  { name: 'build-macos (beta)', status, conclusion: null },
  { name: 'build-macos (legacy-beta)', status, conclusion: null },
  ...(windows === 'skipped'
    ? [{ name: 'build-windows', status: 'completed', conclusion: 'skipped' }]
    : [
        { name: 'build-windows (beta)', status: windows, conclusion: null },
        { name: 'build-windows (legacy-beta)', status: windows, conclusion: null },
      ]),
];
const run = (id, title, status = 'waiting') => ({ id, title, status });
const ids = (runs) => runs.map((entry) => entry.id);

describe('stillWaitingForSigning', () => {
  test('every signing job waiting is still waiting', () => {
    expect(stillWaitingForSigning(signing('waiting'))).toBe(true);
  });

  test('one signing job started means the run is past approval', () => {
    expect(stillWaitingForSigning(signing('waiting', { windows: 'in_progress' }))).toBe(false);
  });

  test('a degraded beta that skipped Windows is still waiting while macOS waits', () => {
    expect(stillWaitingForSigning(signing('waiting', { windows: 'skipped' }))).toBe(true);
  });

  test('a run whose signing jobs do not exist yet is not waiting for signing', () => {
    expect(stillWaitingForSigning([{ name: 'prepare', status: 'in_progress' }])).toBe(false);
  });
});

describe('olderWaitingCandidates', () => {
  const runs = [
    run(1, 'Desktop release v1.0.0-beta.4'),
    run(2, 'Desktop release v1.0.0-beta.5'),
    run(3, 'Desktop release v1.0.0-beta.9'),
    run(4, 'Desktop release v1.0.0'),
    run(5, 'Desktop release v0.89.24-beta.1'),
    run(6, 'Desktop release'),
    run(7, 'desktop-release'),
    run(8, 'Desktop release v1.0.0-beta.3', 'in_progress'),
    run(10, 'Desktop release v1.0.0-beta.6'),
  ];

  test('a beta picks only older waiting betas of its own major', () => {
    expect(ids(olderWaitingCandidates({ tag: 'v1.0.0-beta.6', runId: 10, runs }))).toEqual([1, 2]);
  });

  test('a waiting stable is never picked, even when it ranks below the beta', () => {
    expect(ids(olderWaitingCandidates({ tag: 'v1.0.1-beta.0', runId: 99, runs }))).toEqual([
      1, 2, 3, 10,
    ]);
  });

  test('its own run is never picked, whatever its title says', () => {
    const own = [run(1, 'Desktop release v1.0.0-beta.4')];
    expect(olderWaitingCandidates({ tag: 'v1.0.0-beta.6', runId: 1, runs: own })).toEqual([]);
  });

  test('a stable or point release picks nothing', () => {
    expect(olderWaitingCandidates({ tag: 'v1.0.1', runId: 99, runs })).toEqual([]);
  });
});

describe('signingStarted and passedPrepare', () => {
  test('queued or waiting signing jobs have not started; one in progress has', () => {
    expect(signingStarted(signing('queued'))).toBe(false);
    expect(signingStarted(signing('waiting'))).toBe(false);
    expect(signingStarted([{ name: 'prepare', status: 'completed', conclusion: 'success' }])).toBe(
      false,
    );
    expect(signingStarted(signing('waiting', { windows: 'in_progress' }))).toBe(true);
  });

  test('a skipped Windows job is not a started one', () => {
    expect(signingStarted(signing('waiting', { windows: 'skipped' }))).toBe(false);
  });

  test('only a successfully completed prepare counts as passed', () => {
    expect(passedPrepare([{ name: 'prepare', status: 'in_progress', conclusion: null }])).toBe(
      false,
    );
    expect(passedPrepare([{ name: 'prepare', status: 'completed', conclusion: 'failure' }])).toBe(
      false,
    );
    expect(passedPrepare(signing('waiting'))).toBe(true);
  });
});

describe('newerBetaCandidates', () => {
  test('finds a newer published beta and newer unfinished beta runs of the same major', () => {
    const result = newerBetaCandidates({
      tag: 'v1.0.0-beta.5',
      runId: 21,
      runs: [
        run(20, 'Desktop release v1.0.0-beta.7', 'in_progress'),
        run(22, 'Desktop release v1.0.0-beta.8', 'completed'),
        run(23, 'Desktop release v2.0.0-beta.1', 'in_progress'),
        run(21, 'Desktop release v1.0.0-beta.5'),
      ],
      publishedTags: ['v1.0.0-beta.6', 'v1.0.0'],
    });
    expect(result.published).toBe('v1.0.0-beta.6');
    expect(ids(result.running)).toEqual([20]);
  });
});

describe('supersede', () => {
  async function drive({ tag, runId, runs, publishedTags = [], jobs, failCancelFor = [] }) {
    const events = [];
    const result = await supersede({
      tag,
      runId,
      listRuns: async () => runs,
      listPublishedTags: async () => publishedTags,
      listJobs: async (id) => jobs(id),
      cancel: async (id) => {
        if (failCancelFor.includes(id)) throw new Error(`HTTP 409\nconflict for ${id}`);
        events.push(`cancel ${id}`);
      },
      reportSelf: async (reason) => events.push(`report ${reason}`),
      log: (message) => events.push(`log ${message}`),
    });
    return { result, events, cancelled: events.filter((e) => e.startsWith('cancel ')) };
  }
  const waiting = [
    run(1, 'Desktop release v1.0.0-beta.4'),
    run(2, 'Desktop release v1.0.0-beta.5'),
  ];
  const newer = run(20, 'Desktop release v1.0.0-beta.7', 'in_progress');
  const own = run(21, 'Desktop release v1.0.0-beta.6');
  const preparing = [{ name: 'prepare', status: 'in_progress', conclusion: null }];

  test('cancels each older beta still waiting when its jobs are read', async () => {
    const { result, cancelled } = await drive({
      tag: 'v1.0.0-beta.6',
      runId: 10,
      runs: waiting,
      jobs: () => signing('waiting'),
    });
    expect(cancelled).toEqual(['cancel 1', 'cancel 2']);
    expect(result.cancelled.map((entry) => entry.tag)).toEqual(['v1.0.0-beta.4', 'v1.0.0-beta.5']);
  });

  test('a run already past approval is left alone and logged', async () => {
    const { cancelled, events } = await drive({
      tag: 'v1.0.0-beta.6',
      runId: 10,
      runs: waiting,
      jobs: (id) => (id === 1 ? signing('in_progress') : signing('waiting')),
    });
    expect(cancelled).toEqual(['cancel 2']);
    expect(events).toContain(
      'log Left run 1 (v1.0.0-beta.4) alone: it is not waiting for signing approval.',
    );
  });

  test('a failed cancel is reported on one line, and the cancels that succeeded are still returned', async () => {
    const { result, cancelled } = await drive({
      tag: 'v1.0.0-beta.6',
      runId: 10,
      runs: waiting,
      jobs: () => signing('waiting'),
      failCancelFor: [1],
    });
    expect(cancelled).toEqual(['cancel 2']);
    expect(result.cancelled.map((entry) => entry.id)).toEqual([2]);
    expect(result.errors).toEqual(['run 1 (v1.0.0-beta.4): HTTP 409 conflict for 1']);
  });

  test('a newer beta that has passed prepare makes an older one cancel itself, reporting first', async () => {
    const { result, events } = await drive({
      tag: 'v1.0.0-beta.6',
      runId: 21,
      runs: [newer, own],
      jobs: () => signing('waiting'),
    });
    expect(events).toEqual(['report v1.0.0-beta.7 has passed prepare', 'cancel 21']);
    expect(result.self).toBe('v1.0.0-beta.7 has passed prepare');
  });

  test('a newer beta still in prepare does not make an older one cancel itself', async () => {
    const { result, cancelled } = await drive({
      tag: 'v1.0.0-beta.6',
      runId: 21,
      runs: [newer, own],
      jobs: (id) => (id === 20 ? preparing : signing('waiting')),
    });
    expect(cancelled).toEqual([]);
    expect(result.self).toBeNull();
  });

  test('a superseded run whose signing jobs are still queued cancels itself, since none has started', async () => {
    const { cancelled } = await drive({
      tag: 'v1.0.0-beta.5',
      runId: 21,
      runs: [run(21, 'Desktop release v1.0.0-beta.5')],
      publishedTags: ['v1.0.0-beta.6'],
      jobs: () => signing('queued'),
    });
    expect(cancelled).toEqual(['cancel 21']);
  });

  test('a superseded run already past approval runs on', async () => {
    const { result, cancelled } = await drive({
      tag: 'v1.0.0-beta.5',
      runId: 21,
      runs: [run(21, 'Desktop release v1.0.0-beta.5')],
      publishedTags: ['v1.0.0-beta.6'],
      jobs: () => signing('in_progress'),
    });
    expect(cancelled).toEqual([]);
    expect(result.self).toBeNull();
  });

  test('a self-cancel that fails is reported as an error, not as a cancel', async () => {
    const { result } = await drive({
      tag: 'v1.0.0-beta.5',
      runId: 21,
      runs: [run(21, 'Desktop release v1.0.0-beta.5')],
      publishedTags: ['v1.0.0-beta.6'],
      jobs: () => signing('waiting'),
      failCancelFor: [21],
    });
    expect(result.self).toBeNull();
    expect(result.errors).toEqual([
      'this run, superseded because v1.0.0-beta.6 is already published, could not cancel itself: HTTP 409 conflict for 21',
    ]);
  });
});

describe('desktop-release.yml cancels superseded betas before it pings', () => {
  const workflow = parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'desktop-release.yml'),
      'utf8',
    ),
  );
  const job = workflow.jobs['supersede-waiting-betas'];
  const step = job.steps.find((entry) => entry.id === 'supersede');

  test('runs on main once prepare passes, with no environment and no secret, holding only what a cancel needs', () => {
    expect(job.needs).toBe('prepare');
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toBeUndefined();
    expect(job['continue-on-error']).toBe(true);
    expect(job.permissions).toEqual({ contents: 'read', actions: 'write' });
    expect(JSON.stringify(job)).not.toMatch(/secrets\./);
    expect(step.env.RELEASE_TAG).toBe(
      '${{ github.event.client_payload.release_tag || inputs.release_tag }}',
    );
    expect(step.env.RUN_ID).toBe('${{ github.run_id }}');
  });

  test('the ping waits for it, still runs when it fails or is skipped, and names what it cancelled', () => {
    const ping = workflow.jobs['signing-approval-ping'];
    expect(ping.needs).toBe('supersede-waiting-betas');
    expect(ping.if).toBe('${{ !cancelled() }}');
    const pingStep = ping.steps.find((entry) => entry.env?.SUPERSEDED !== undefined);
    expect(pingStep.env.SUPERSEDED).toBe('${{ needs.supersede-waiting-betas.outputs.superseded }}');
    expect(job.outputs.superseded).toBe('${{ steps.supersede.outputs.superseded }}');
  });
});

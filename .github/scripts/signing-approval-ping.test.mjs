import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import {
  buildApprovalPingPayload,
  DEADLINE_SECONDS,
  needsPing,
  POLL_SECONDS,
  postToSlack,
  previousReleaseTag,
  resolveChangesLink,
  SETTLE_SECONDS,
  signingState,
  watchForApprovals,
  whatChangedUrl,
} from './signing-approval-ping.mjs';

const START = Date.parse('2026-12-16T19:27:43Z');
const RUN_URL = 'https://github.com/inkeep/openknowledge/actions/runs/49884631429';
const MENTIONS = '<@U06T51TJQ8G> <@U0437HBLWUW>';
const CHANGES_URL = 'https://github.com/inkeep/openknowledge/compare/v1.0.0-beta.0...v1.0.0-beta.1';

const job = (name, status, completedAt = null) => ({ name, status, completed_at: completedAt });
const macos = (status) => [
  job('build-macos (beta)', status),
  job('build-macos (legacy-beta)', status),
];
const windows = (status) => [
  job('build-windows (beta)', status),
  job('build-windows (legacy-beta)', status),
];
const linux = (status) => [job('build-linux (beta, ubuntu-26.04)', status)];
const at = (seconds) => new Date(START + seconds * 1000).toISOString();

function simulate(timeline, minWatchSeconds = 0, rejectAt = []) {
  let clock = START;
  const posts = [];
  const result = watchForApprovals({
    listJobs: async () => {
      const elapsed = (clock - START) / 1000;
      const entry = [...timeline].reverse().find(([from]) => elapsed >= from);
      if (entry[1] instanceof Error) throw entry[1];
      return entry[1];
    },
    post: async (payload) => {
      const elapsed = (clock - START) / 1000;
      if (rejectAt.includes(elapsed)) return false;
      posts.push({ at: elapsed, payload });
      return true;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    tag: 'v1.0.0-beta.1',
    runUrl: RUN_URL,
    mentions: MENTIONS,
    changesUrl: CHANGES_URL,
    changesLabel: 'v1.0.0-beta.0...v1.0.0-beta.1',
    minWatchSeconds,
  });
  return result.then((value) => ({ ...value, posts, stoppedAt: (clock - START) / 1000 }));
}

describe('signingState', () => {
  test('reads the waiting signing jobs, ignoring Linux and prepare', () => {
    const state = signingState([
      job('prepare', 'in_progress'),
      ...macos('waiting'),
      ...linux('waiting'),
    ]);
    expect(state).toEqual({
      waiting: ['build-macos (beta)', 'build-macos (legacy-beta)'],
      unstarted: 2,
      prepareCompletedAt: null,
    });
  });

  test('names a job by its prefix only, never a lookalike', () => {
    expect(signingState([job('build-macos-dmg', 'waiting')]).waiting).toEqual([]);
    expect(signingState([job('build-macos', 'waiting')]).waiting).toEqual(['build-macos']);
  });
});

describe('buildApprovalPingPayload', () => {
  const payload = buildApprovalPingPayload({
    tag: 'v1.0.0-beta.1',
    runUrl: RUN_URL,
    mentions: MENTIONS,
    waiting: ['build-macos (beta)'],
    changesUrl: CHANGES_URL,
    changesLabel: 'v1.0.0-beta.0...v1.0.0-beta.1',
  });

  test('mentions the reviewers and says the release needs their approval', () => {
    expect(payload.text).toBe(
      `${MENTIONS}: OpenKnowledge desktop release v1.0.0-beta.1 needs your approval to sign. Review it at ${RUN_URL}. What changed: ${CHANGES_URL}`,
    );
    expect(payload.blocks[0].text.text).toContain(MENTIONS);
    expect(payload.blocks[0].text.text).toContain('needs your approval to sign');
  });

  test('links the run, where the Review deployments button is', () => {
    expect(payload.blocks[1].elements[0]).toMatchObject({ url: RUN_URL, type: 'button' });
  });

  test('links what is being approved, labelled with the compared tags', () => {
    expect(payload.blocks[0].text.text).toContain(
      `What changed: <${CHANGES_URL}|v1.0.0-beta.0...v1.0.0-beta.1>`,
    );
    expect(payload.blocks[1].elements[1]).toMatchObject({
      url: CHANGES_URL,
      text: { text: 'What changed' },
    });
  });

  test('names the older betas it cancelled, when there are any', () => {
    const replacing = buildApprovalPingPayload({
      tag: 'v1.0.0-beta.6',
      runUrl: RUN_URL,
      mentions: MENTIONS,
      waiting: ['build-macos (beta)'],
      changesUrl: CHANGES_URL,
      changesLabel: 'v1.0.0-beta.3...v1.0.0-beta.6',
      superseded: 'v1.0.0-beta.4 (https://github.com/inkeep/openknowledge/actions/runs/1)',
    });
    expect(replacing.blocks[0].text.text).toContain(
      '\nCancelled older betas still waiting, which this one replaces: v1.0.0-beta.4 (https://github.com/inkeep/openknowledge/actions/runs/1)',
    );
    expect(replacing.text).toContain('. Cancelled older betas still waiting');
    expect(payload.blocks[0].text.text).not.toContain('Cancelled older betas');
  });

  test('a first release names its commit instead of a compare', () => {
    const first = buildApprovalPingPayload({
      tag: 'v1.0.0-beta.0',
      runUrl: RUN_URL,
      mentions: MENTIONS,
      waiting: ['build-macos (beta)'],
      changesUrl: 'https://github.com/inkeep/openknowledge/commit/38e43c6',
      changesLabel: 'the v1.0.0-beta.0 commit',
    });
    expect(first.blocks[0].text.text).toContain('|the v1.0.0-beta.0 commit>');
  });

  test('without mentions it still posts, addressed to the release reviewers', () => {
    const bare = buildApprovalPingPayload({
      tag: 'v1.0.0-beta.1',
      runUrl: RUN_URL,
      mentions: '  ',
      waiting: ['build-macos (beta)'],
      changesUrl: CHANGES_URL,
      changesLabel: 'v1.0.0-beta.0...v1.0.0-beta.1',
    });
    expect(bare.text.startsWith('Release reviewers: ')).toBe(true);
  });
});

describe('previousReleaseTag', () => {
  const TAGS = [
    'v0.89.23',
    'v0.90.0-beta.4',
    'v0.90.0-cloud.29240',
    'v1.0.0-beta.0',
    'v1.0.0-beta.6',
    'v1.0.0-beta.7',
    'v1.0.0-beta.10',
    'v1.0.0',
    'v1.0.1',
  ];

  test.each([
    ['v1.0.0-beta.7', 'v1.0.0-beta.6'],
    ['v1.0.0-beta.11', 'v1.0.0-beta.10'],
    ['v1.0.1-beta.0', 'v1.0.0-beta.10'],
    ['v1.0.2', 'v1.0.1'],
    ['v1.0.1', 'v1.0.0'],
    ['v1.0.0-beta.0', null],
    ['v1.0.0', null],
    ['v1.0.0-beta.6', 'v1.0.0-beta.0'],
  ])('%s compares from %s: same channel and major, highest below it', (tag, previous) => {
    expect(previousReleaseTag(tag, TAGS)).toBe(previous);
  });

  test('a tag outside the release shape has no previous release', () => {
    expect(previousReleaseTag('v0.90.0-cloud.29241', TAGS)).toBeNull();
  });
});

describe('resolveChangesLink', () => {
  const release = (tag, draft = false) => ({ tag_name: tag, draft });
  const releases = [
    release('v1.0.0-beta.8', true),
    release('v1.0.0-beta.5', true),
    release('v1.0.0-beta.4', true),
    release('v1.0.0-beta.3'),
    release('v0.90.0-cloud.29240'),
    release('v1.0.0-beta.2'),
  ];
  const ownRef = { object: { type: 'commit', sha: '0123abc' } };

  test('compares from the last PUBLISHED release, skipping drafts that never shipped', () => {
    expect(
      resolveChangesLink({
        repository: 'inkeep/openknowledge',
        tag: 'v1.0.0-beta.6',
        releases,
        ownRef,
      }),
    ).toEqual({
      previous: 'v1.0.0-beta.3',
      url: 'https://github.com/inkeep/openknowledge/compare/v1.0.0-beta.3...v1.0.0-beta.6',
      label: 'v1.0.0-beta.3...v1.0.0-beta.6',
    });
  });

  test("with no earlier published release it links the tag's commit", () => {
    expect(
      resolveChangesLink({
        repository: 'inkeep/openknowledge',
        tag: 'v1.0.0-beta.2',
        releases,
        ownRef,
      }),
    ).toEqual({
      previous: null,
      url: 'https://github.com/inkeep/openknowledge/commit/0123abc',
      label: 'the v1.0.0-beta.2 commit',
    });
  });

  test('a failed release listing and an unreadable tag fall back to the source tree, labelled as such', () => {
    expect(
      resolveChangesLink({
        repository: 'inkeep/openknowledge',
        tag: 'v1.0.0-beta.6',
        releases: null,
        ownRef: null,
      }),
    ).toEqual({
      previous: null,
      url: 'https://github.com/inkeep/openknowledge/tree/v1.0.0-beta.6',
      label: 'the v1.0.0-beta.6 source',
    });
  });

  test('an annotated tag is not mistaken for a commit', () => {
    const annotated = { object: { type: 'tag', sha: 'feedbee' } };
    expect(
      resolveChangesLink({
        repository: 'inkeep/openknowledge',
        tag: 'v1.0.0-beta.2',
        releases,
        ownRef: annotated,
      }).url,
    ).toBe('https://github.com/inkeep/openknowledge/tree/v1.0.0-beta.2');
  });
});

describe('whatChangedUrl', () => {
  test('compares from the previous release', () => {
    expect(
      whatChangedUrl({
        repository: 'inkeep/openknowledge',
        tag: 'v1.0.0-beta.7',
        previous: 'v1.0.0-beta.6',
        commit: 'abc',
      }),
    ).toBe('https://github.com/inkeep/openknowledge/compare/v1.0.0-beta.6...v1.0.0-beta.7');
  });

  test("links the release's commit by SHA, since GitHub's commit page does not resolve tag names", () => {
    expect(
      whatChangedUrl({
        repository: 'inkeep/openknowledge',
        tag: 'v1.0.0-beta.0',
        previous: null,
        commit: '38e43c6',
      }),
    ).toBe('https://github.com/inkeep/openknowledge/commit/38e43c6');
  });

  test('falls back to the tag tree when the commit is unknown', () => {
    expect(
      whatChangedUrl({ repository: 'inkeep/openknowledge', tag: 'v1.0.0-beta.0', previous: null }),
    ).toBe('https://github.com/inkeep/openknowledge/tree/v1.0.0-beta.0');
  });
});

describe('postToSlack', () => {
  const send = (fetchImpl) =>
    postToSlack({
      webhook: 'https://hooks.example/x',
      payload: { text: 'hi' },
      tag: 'v1.0.0-beta.1',
      fetchImpl,
    });

  test('an accepted post counts as delivered', async () => {
    expect(await send(async () => ({ ok: true, status: 200 }))).toBe(true);
  });

  test('a rejected post is not delivered, so the watcher tries again', async () => {
    expect(await send(async () => ({ ok: false, status: 503 }))).toBe(false);
  });

  test('an unreachable Slack is not delivered and does not throw', async () => {
    expect(
      await send(async () => {
        throw new Error('ECONNRESET');
      }),
    ).toBe(false);
  });
});

describe('needsPing', () => {
  test('a first wait pings', () => {
    expect(needsPing([], ['build-macos (beta)'])).toBe(true);
  });

  test('a job joining a wait that still stands does not ping, since one approval releases both', () => {
    expect(needsPing(['build-macos (beta)'], ['build-macos (beta)', 'build-windows (beta)'])).toBe(
      false,
    );
  });

  test('a new wait right after the last one was approved pings, with no empty poll between', () => {
    expect(needsPing(['build-macos (beta)'], ['build-windows (beta)'])).toBe(true);
  });

  test('nothing waiting never pings', () => {
    expect(needsPing(['build-macos (beta)'], [])).toBe(false);
  });
});

describe('watchForApprovals', () => {
  test('v1.0.0-beta.1: one ping when macOS starts waiting, none when Windows joins it', async () => {
    const prepareDone = at(191);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [191, [job('prepare', 'completed', prepareDone), ...macos('waiting'), ...windows('waiting')]],
      [
        559,
        [
          job('prepare', 'completed', prepareDone),
          ...macos('in_progress'),
          ...windows('in_progress'),
        ],
      ],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([0]);
    expect(result.reason).toBe('every signing job has started');
    expect(result.stoppedAt).toBeLessThan(559 + POLL_SECONDS + 1);
  });

  test('an approval before Windows waits gets a second ping when Windows starts waiting', async () => {
    const prepareDone = at(600);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [120, [job('prepare', 'in_progress'), ...macos('in_progress')]],
      [
        600,
        [job('prepare', 'completed', prepareDone), ...macos('in_progress'), ...windows('waiting')],
      ],
      [
        900,
        [
          job('prepare', 'completed', prepareDone),
          ...macos('in_progress'),
          ...windows('in_progress'),
        ],
      ],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([0, 600]);
    expect(result.posts[1].payload.text).toContain(RUN_URL);
    expect(result.posts[1].payload.blocks[0].text.text).toContain('build-windows (beta)');
  });

  test('macOS approved and Windows waiting between two polls still pings for Windows', async () => {
    const prepareDone = at(30);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [
        30,
        [job('prepare', 'completed', prepareDone), ...macos('in_progress'), ...windows('waiting')],
      ],
      [
        300,
        [
          job('prepare', 'completed', prepareDone),
          ...macos('in_progress'),
          ...windows('in_progress'),
        ],
      ],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([0, 30]);
  });

  test('a listing failure across the macOS approval still pings for Windows', async () => {
    const prepareDone = at(30);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [30, new Error('HTTP 502')],
      [
        60,
        [job('prepare', 'completed', prepareDone), ...macos('in_progress'), ...windows('waiting')],
      ],
      [
        300,
        [
          job('prepare', 'completed', prepareDone),
          ...macos('in_progress'),
          ...windows('in_progress'),
        ],
      ],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([0, 60]);
  });

  test('a rejected Slack post is sent again at the next poll and not counted', async () => {
    const prepareDone = at(200);
    const result = await simulate(
      [
        [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
        [
          200,
          [
            job('prepare', 'completed', prepareDone),
            ...macos('in_progress'),
            ...windows('in_progress'),
          ],
        ],
      ],
      0,
      [0],
    );
    expect(result.posts.map((post) => post.at)).toEqual([30]);
    expect(result.pings).toHaveLength(1);
  });

  test('does not stop in the moment after prepare completes, before Windows jobs exist', async () => {
    const prepareDone = at(120);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [60, [job('prepare', 'in_progress'), ...macos('in_progress')]],
      [120, [job('prepare', 'completed', prepareDone), ...macos('in_progress')]],
      [
        150,
        [job('prepare', 'completed', prepareDone), ...macos('in_progress'), ...windows('waiting')],
      ],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([0, 150]);
    expect(SETTLE_SECONDS).toBeGreaterThan(30);
  });

  test('a run that never waits sends nothing', async () => {
    const prepareDone = at(30);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('in_progress')]],
      [
        30,
        [
          job('prepare', 'completed', prepareDone),
          ...macos('in_progress'),
          ...windows('in_progress'),
        ],
      ],
    ]);
    expect(result.posts).toEqual([]);
    expect(result.reason).toBe('every signing job has started');
  });

  test('an approval that never comes stops watching at the deadline, after one ping', async () => {
    const prepareDone = at(200);
    const result = await simulate([
      [0, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [200, [job('prepare', 'completed', prepareDone), ...macos('waiting'), ...windows('waiting')]],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([0]);
    expect(result.reason).toBe('deadline reached');
    expect(result.stoppedAt).toBe(DEADLINE_SECONDS);
  });

  test('a failed job listing is skipped and the next poll still pings', async () => {
    const prepareDone = at(300);
    const result = await simulate([
      [0, new Error('HTTP 502')],
      [60, [job('prepare', 'in_progress'), ...macos('waiting')]],
      [
        300,
        [
          job('prepare', 'completed', prepareDone),
          ...macos('in_progress'),
          ...windows('in_progress'),
        ],
      ],
    ]);
    expect(result.posts.map((post) => post.at)).toEqual([60]);
  });
});

describe('watching an automatic re-run', () => {
  const firstAttemptDone = at(-3600);
  const reRun = [
    [0, [job('prepare', 'completed', firstAttemptDone), ...macos('completed')]],
    [60, [job('prepare', 'completed', firstAttemptDone), ...macos('queued')]],
    [90, [job('prepare', 'completed', firstAttemptDone), ...macos('waiting')]],
    [400, [job('prepare', 'completed', firstAttemptDone), ...macos('in_progress')]],
  ];

  test('without a minimum watch it would stop before the re-run jobs appear', async () => {
    const result = await simulate(reRun);
    expect(result.posts).toEqual([]);
    expect(result.stoppedAt).toBe(0);
  });

  test('a minimum watch catches the re-run waiting for approval', async () => {
    const result = await simulate(reRun, 180);
    expect(result.posts.map((post) => post.at)).toEqual([90]);
    expect(result.reason).toBe('every signing job has started');
  });
});

describe('desktop-release.yml runs the ping beside the build', () => {
  const workflow = parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'desktop-release.yml'),
      'utf8',
    ),
  );
  const pingJob = workflow.jobs['signing-approval-ping'];
  const runStep = pingJob.steps.find(
    (step) =>
      step.run?.includes('signing-approval-ping.mjs') && step.env?.SUMMARY_ONLY === undefined,
  );

  test('waits only on the supersede job, requests no environment, only reads, and cannot fail the run', () => {
    expect(pingJob['continue-on-error']).toBe(true);
    expect(pingJob.needs).toBe('supersede-waiting-betas');
    expect(pingJob.if).toBe('${{ !cancelled() }}');
    expect(pingJob.environment).toBeUndefined();
    expect(pingJob.permissions).toEqual({ contents: 'read', actions: 'read' });
  });

  test('holds only the Slack webhooks, never a signing secret', () => {
    const secrets = [...JSON.stringify(pingJob).matchAll(/secrets\.(\w+)/g)].map(
      (match) => match[1],
    );
    expect(secrets.sort()).toEqual(['SLACK_RELEASES_WEBHOOK_URL', 'SLACK_WEBHOOK_URL']);
  });

  test('reads the mentions from the repository variable and the tag from the release payload', () => {
    expect(runStep.env.RELEASE_SIGNING_SLACK_MENTIONS).toBe(
      '${{ vars.RELEASE_SIGNING_SLACK_MENTIONS }}',
    );
    expect(runStep.env.RELEASE_TAG).toBe(
      '${{ github.event.client_payload.release_tag || inputs.release_tag }}',
    );
    expect(runStep.env.RUN_URL).toBe(
      '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
    );
  });

  test('outlasts the watch deadline', () => {
    expect(pingJob['timeout-minutes'] * 60).toBeGreaterThan(DEADLINE_SECONDS);
  });

  test('the summary link is its own short job beside the build, since a summary shows only once its job finishes', () => {
    const summaryJob = workflow.jobs['release-changes-summary'];
    expect(summaryJob.needs).toBeUndefined();
    expect(summaryJob.environment).toBeUndefined();
    expect(summaryJob['continue-on-error']).toBe(true);
    expect(summaryJob.permissions).toEqual({ contents: 'read' });
    expect(summaryJob['timeout-minutes']).toBeLessThanOrEqual(5);
    const summaryStep = summaryJob.steps.find((step) =>
      step.run?.includes('signing-approval-ping.mjs'),
    );
    expect(summaryStep.env.SUMMARY_ONLY).toBe('true');
    expect(summaryStep.env.RELEASE_TAG).toBe(runStep.env.RELEASE_TAG);
    expect(JSON.stringify(summaryJob)).not.toMatch(/secrets\./);
    expect(pingJob.steps.some((step) => step.env?.SUMMARY_ONLY !== undefined)).toBe(false);
  });

  test('every signing job waits on prepare alone, so all of them reach the approval together', () => {
    const signing = Object.entries(workflow.jobs).filter(
      ([, definition]) => definition.environment === 'release-signing',
    );
    expect(signing.map(([name]) => name).sort()).toEqual(['build-macos', 'build-windows']);
    for (const [, definition] of signing) {
      expect([definition.needs].flat()).toEqual(['prepare']);
    }
  });
});

describe('desktop-release-auto-retry.yml watches the re-run it starts', () => {
  const retry = parse(
    readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        'workflows',
        'desktop-release-auto-retry.yml',
      ),
      'utf8',
    ),
  );
  const pingJob = retry.jobs['signing-approval-ping'];
  const runStep = pingJob.steps.find(
    (step) =>
      step.run?.includes('signing-approval-ping.mjs') && step.env?.SUMMARY_ONLY === undefined,
  );
  const rerunStep = retry.jobs.rerun.steps.find((step) => step.id === 'rerun');

  test('runs only after the re-run request went through', () => {
    expect(pingJob.needs).toBe('rerun');
    expect(pingJob.if).toBe("needs.rerun.outputs.started == 'true'");
    expect(retry.jobs.rerun.outputs.started).toBe('${{ steps.rerun.outputs.started }}');
    const postAt = rerunStep.run.indexOf('rerun-failed-jobs"');
    const startedAt = rerunStep.run.indexOf('echo "started=true"');
    expect(postAt).toBeGreaterThan(-1);
    expect(startedAt).toBeGreaterThan(postAt);
  });

  test('watches the source run long enough for its re-run jobs to appear, holding no signing secret', () => {
    expect(pingJob.environment).toBeUndefined();
    expect(pingJob['continue-on-error']).toBe(true);
    expect(pingJob.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(runStep.env.RUN_ID).toBe('${{ github.event.workflow_run.id }}');
    expect(runStep.env.RUN_TITLE).toBe('${{ github.event.workflow_run.display_title }}');
    expect(Number(runStep.env.MIN_WATCH_SECONDS)).toBeGreaterThanOrEqual(120);
    const secrets = [...JSON.stringify(pingJob).matchAll(/secrets\.(\w+)/g)].map(
      (match) => match[1],
    );
    expect(secrets.sort()).toEqual(['SLACK_RELEASES_WEBHOOK_URL', 'SLACK_WEBHOOK_URL']);
  });
});

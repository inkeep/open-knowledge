import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { KEY_REJECTED_OUTPUT } from './stamp-by-containment.mjs';

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows');
const workflow = readFileSync(join(WORKFLOWS, 'linear-release.yml'), 'utf8');

const ALERT_STEP = 'Alert on failed stamping';

const ANY_STEP_START = /^ {6}- (.+)$/gm;

function stepLabels(source) {
  const labels = [...source.matchAll(ANY_STEP_START)].map((m) =>
    m[1].trim().replace(/^name: /, ''),
  );
  if (labels.length === 0) throw new Error('no steps parsed from the workflow');
  return labels;
}

function alertBlock(source) {
  const start = source.indexOf(`      - name: ${ALERT_STEP}`);
  if (start === -1) throw new Error(`no step named "${ALERT_STEP}"`);
  return source.slice(start);
}

function assertAlertIsFinalStep(source) {
  const last = stepLabels(source).at(-1);
  if (last !== ALERT_STEP) {
    throw new Error(`expected "${ALERT_STEP}" to be the final step, found "${last}"`);
  }
}

const pageText = (alert) => {
  const line = alert.split('\n').find((l) => l.includes('TEXT="'));
  if (!line) throw new Error('no TEXT= assignment in the alert step');
  return line;
};

const OUTCOME_BRANCH =
  /if \[\[ "\$\{JOB_STATUS:-\}" == "cancelled" \]\]; then\n\s+OUTCOME="was cancelled or timed out"\n\s+else\n\s+OUTCOME="failed"\n\s+fi/;

const UNDELIVERABLE_POST_ONLY_WARNS =
  /if ! curl[\s\S]*?; then\n\s+echo "::warning::Linear stamping failure alert failed to POST\."\n\s+fi/;

describe('linear release stamping workflow', () => {
  test('only completed installer publication triggers automatic stamping', () => {
    const parsed = parse(workflow);
    expect(parsed.on.repository_dispatch.types).toEqual(['desktop-release-published']);
    const derive = parsed.jobs.stamp.steps.find((step) => step.id === 'derive');
    expect(derive.env.GH_TOKEN).toBe('${{ github.token }}');
  });

  test('restores workflow revision scripts after checking out historical release code', () => {
    const checkout = parse(workflow).jobs.stamp.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout.with).toMatchObject({
      'fetch-depth': 0,
      'fetch-tags': true,
      filter: 'blob:none',
    });
    expect(checkout['timeout-minutes']).toBe(3);
    expect(checkout['continue-on-error']).toBe(true);
    const retry = parse(workflow).jobs.stamp.steps.find(
      (step) => step.name === 'Retry release checkout',
    );
    expect(retry.if).toBe(`steps.${checkout.id}.outcome == 'failure'`);
    expect(retry.uses).toBe(checkout.uses);
    expect(retry.with.path).not.toBe(checkout.with.path);
    expect(retry.with).toEqual({ ...checkout.with, path: 'retry' });
    expect(checkout.with.path).toBe('release');
    expect(retry['continue-on-error']).toBeUndefined();
    expect(retry['timeout-minutes']).toBe(3);
    const labels = stepLabels(workflow);
    const expected = [
      'Checkout at the release tag',
      'Retry release checkout',
      'Select the successful checkout',
      'Restore stamping scripts from workflow revision',
      'Derive channel, version, and scan range',
    ];
    expect(labels.filter((label) => expected.includes(label))).toEqual(expected);
    const restore = Object.values(parse(workflow).jobs)
      .flatMap((job) => job.steps)
      .find((step) => step.name === 'Restore stamping scripts from workflow revision');
    expect(restore.env.WORKFLOW_SHA).toBe('${{ github.workflow_sha }}');
    expect(restore['working-directory']).toBe('${{ env.STAMP_ROOT }}');
    expect(restore.run.trim().split('\n').at(-1)).toBe(
      'git restore --source "$WORKFLOW_SHA" --worktree .github/scripts/',
    );
    expect(workflow).toContain(
      'run: node .github/scripts/derive-release-stamp.mjs "${RELEASE_TAG}"',
    );
  });

  test.each([
    ['success', 'release'],
    ['failure', 'retry'],
  ])('setup-node reads the winning tag pin after checkout %s', (outcome, root) => {
    const { steps } = parse(workflow).jobs.stamp;
    const select = steps.find((step) => step.name === 'Select the successful checkout');
    const setup = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    expect(select.env.CHECKOUT_OUTCOME).toBe('${{ steps.checkout.outcome }}');
    const cwd = mkdtempSync(join(tmpdir(), 'stamp-node-pin-'));
    try {
      const envFile = join(cwd, 'env');
      mkdirSync(join(cwd, root));
      writeFileSync(join(cwd, root, '.node-version'), '24.24.0\n');
      execFileSync('bash', ['-e', '-c', select.run], {
        cwd,
        env: { ...process.env, CHECKOUT_OUTCOME: outcome, GITHUB_ENV: envFile },
      });
      expect(readFileSync(join(cwd, setup.with['node-version-file']), 'utf8')).toBe('24.24.0\n');
      expect(readFileSync(envFile, 'utf8')).toBe(`STAMP_ROOT=${root}\n`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('the scripts and Linear use the selected checkout and the release returned by sync', () => {
    const { steps } = parse(workflow).jobs.stamp;
    const actions = steps.filter((step) => step.uses?.startsWith('linear/linear-release-action@'));
    expect(actions.map((step) => step.with.command)).toEqual(['sync', 'update', 'complete']);
    for (const action of actions) {
      expect(action.env.GIT_DIR).toBe('${{ github.workspace }}/${{ env.STAMP_ROOT }}/.git');
      expect(action.env.GIT_WORK_TREE).toBe('${{ github.workspace }}/${{ env.STAMP_ROOT }}');
    }
    const containment = steps.find((step) => step.id === 'containment');
    expect(actions[0].id).toBe('sync');
    expect(containment.env.LINEAR_RELEASE_ID).toBe('${{ steps.sync.outputs.release-id }}');
    expect(containment['working-directory']).toBe('${{ env.STAMP_ROOT }}');
    expect(steps.find((step) => step.id === 'derive')['working-directory']).toBe(
      '${{ env.STAMP_ROOT }}',
    );
  });

  test('a failed stamp pages the releases channel', () => {
    const alert = alertBlock(workflow);
    expect(alert).toMatch(/^ {8}if: failure\(\) \|\| cancelled\(\)$/m);
    expect(alert).toContain('"${SLACK_RELEASES_WEBHOOK_URL:-${SLACK_WEBHOOK_URL:-}}"');
  });

  test('the page names the tag, the outcome and the run', () => {
    const alert = alertBlock(workflow);
    const text = pageText(alert);
    expect(text).toContain('${TAG}');
    expect(text).toContain('${RUN_URL}');
    expect(text).toContain('${OUTCOME}');
    expect(text).toContain('dispatch linear-release.yml fresh on main');
    expect(text).toContain('release_tag=${TAG}');
    expect(text).toContain('re-running the old run keeps its old code');

    expect(alert).toMatch(OUTCOME_BRANCH);
    expect(alert).toContain('JOB_STATUS: ${{ job.status }}');
    expect(alert).toContain('CHANNEL: ${{ steps.derive.outputs.channel }}');
    expect(text).toContain('${CHANNEL:+ (${CHANNEL})}');
    expect(alert).toContain('payload=$(jq -nc --arg text "$TEXT" \'{text: $text}\')');
  });

  test('a rejected Linear key pages a rotation instead of a re-run', () => {
    const containment = parse(workflow).jobs.stamp.steps.find(
      (step) => step.name === 'Correct the stable stamp by containment',
    );
    expect(containment.id).toBe('containment');

    const alert = alertBlock(workflow);
    expect(alert).toContain(
      `LINEAR_KEY_REJECTED: \${{ steps.containment.outputs.${KEY_REJECTED_OUTPUT} }}`,
    );
    const rejected = alert.match(
      /if \[\[ "\$\{LINEAR_KEY_REJECTED:-\}" == "true" \]\]; then\n\s+TEXT="([^\n]*)"\n\s+fi/,
    );
    if (!rejected) throw new Error('no rejected-key TEXT= branch in the alert step');
    const text = rejected[1];
    expect(text).toContain('gh secret set LINEAR_API_KEY -R ${GITHUB_REPOSITORY}');
    expect(text).toContain('release_tag=${TAG}');
    expect(text).toContain('${RUN_URL}');
    expect(text).toContain('Read and Write permissions');
    expect(text).not.toContain('Re-running is safe');
  });

  test('the alert covers every working step', () => {
    assertAlertIsFinalStep(workflow);

    const withNamedStepBelow = `${workflow}\n      - name: Some later step\n        run: exit 1\n`;
    expect(() => assertAlertIsFinalStep(withNamedStepBelow)).toThrow(
      'expected "Alert on failed stamping" to be the final step, found "Some later step"',
    );

    const withNamelessStepBelow = `${workflow}\n      - uses: actions/github-script@v7\n        with:\n          script: core.setFailed('x')\n`;
    expect(() => assertAlertIsFinalStep(withNamelessStepBelow)).toThrow(
      'found "uses: actions/github-script@v7"',
    );
  });

  test('losing the notification cannot add a failure of its own', () => {
    const alert = alertBlock(workflow);
    expect(alert).toContain('set -uo pipefail');
    expect(alert).not.toContain('set -euo pipefail');
    expect(alert).toContain('if [[ -z "$WEBHOOK_URL" ]]; then');
    expect(alert).toMatch(/No Slack webhook secret is configured[\s\S]*?exit 0/);
    expect(alert).toMatch(UNDELIVERABLE_POST_ONLY_WARNS);
  });
});

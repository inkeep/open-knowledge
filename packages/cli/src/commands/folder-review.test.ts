import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Command, CommanderError } from 'commander';
import { afterEach, describe, expect, test } from 'vitest';
import { cloudFolderSyncCommand, type FolderSyncControl } from './folder-sync.ts';

const URL_A = 'https://cloud.example/projects/aaaa';
const FOLDER_A = '/Users/me/Notes';
const REVISION = 'e'.repeat(64);
const NEWER = 'f'.repeat(64);

function safety(holds: readonly string[] = ['bulk-review-required'], generation = 7) {
  return {
    bindingId: 'binding-1',
    generation,
    phase: holds.length > 0 ? 'paused' : 'ready',
    holds: holds.map((kind) => ({ kind, since: 1000, detail: {} })),
    rescanRequired: false,
  };
}

const COUNTS = {
  affected: 4,
  deleted: 2,
  byClass: { additions: 1, edits: 1, renames: 0, deletions: 2 },
  byLane: {
    document: { additions: 1, edits: 1, renames: 0, deletions: 1 },
    asset: { additions: 0, edits: 0, renames: 0, deletions: 1 },
  },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 4,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

function summary(overrides: Record<string, unknown> = {}) {
  return {
    reviewId: 'review-1',
    revision: REVISION,
    sequence: 1,
    createdAtMs: 10,
    detectorVersion: 1,
    counts: COUNTS,
    zeroChange: false,
    dependenciesPending: false,
    keptPausedAtMs: null,
    stale: false,
    ...overrides,
  };
}

function statusAnswer(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: safety(),
    review: summary(),
    freshness: { checked: true, stale: false, reasons: [] },
    settling: null,
    history: [],
    ...overrides,
  };
}

function refusal(reason: string, extra: Record<string, unknown> = {}) {
  return {
    ok: false,
    reason,
    message: `refused: ${reason}`,
    status: safety(),
    review: summary(),
    staleReasons: [],
    missingVariants: [],
    ...extra,
  };
}

const DELETE_OP = {
  kind: 'operation',
  value: {
    operationId: 'op-del',
    kind: 'delete',
    lane: 'document',
    itemId: 'item-1',
    sourcePath: 'notes/gone.md',
    destinationPath: null,
    localPresence: { kind: 'absent' },
    intendedDigest: null,
    expectedCloud: [],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  },
};

function pageAnswer(entries: readonly unknown[], start: number, total: number) {
  const complete = start + entries.length === total;
  return {
    ok: true,
    status: safety(),
    review: summary(),
    page: {
      reviewId: 'review-1',
      revision: REVISION,
      sequence: 1,
      counts: COUNTS,
      totals: { operations: total, stagedChoices: 0, localEffects: 0 },
      start,
      entries,
      next: complete ? null : `${REVISION}:${start + entries.length}`,
      complete,
    },
  };
}

interface Call {
  readonly method: string;
  readonly args: readonly unknown[];
  readonly options?: { readonly timeoutMs?: number };
}

type Answers = Record<string, (args: readonly unknown[]) => unknown>;

function fakeHost(answers: Answers = {}) {
  const calls: Call[] = [];
  const all: Answers = {
    safetyStatus: () => ({ ok: true, status: safety() }),
    retiredFolders: () => [],
    reviewStatus: () => statusAnswer(),
    ...answers,
  };
  const control: FolderSyncControl = {
    running: async () => true,
    folders: async () => [{ projectUrl: URL_A, folder: FOLDER_A }],
    call: async (method, args, options) => {
      calls.push(options === undefined ? { method, args } : { method, args, options });
      const answer = all[method];
      return { value: answer === undefined ? null : answer(args) };
    },
  };
  return { control, calls };
}

let scratch: string | null = null;

afterEach(() => {
  if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  scratch = null;
});

async function run(argv: readonly string[], host: ReturnType<typeof fakeHost>, cwd = '/Users/me') {
  let out = '';
  let err = '';
  const command = cloudFolderSyncCommand({
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    cwd,
    lookupName: async () => ({ kind: 'missing' }),
    bindingAt: () => null,
    control: async () => host.control,
  });
  const all = (root: Command): Command[] => [root, ...root.commands.flatMap((child) => all(child))];
  for (const sub of all(command)) {
    sub.exitOverride();
    sub.configureOutput({
      writeOut: (text) => {
        out += text;
      },
      writeErr: (text) => {
        err += text;
      },
    });
  }
  let code = 0;
  let errorCode: string | null = null;
  try {
    await command.parseAsync([...argv], { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    code = error.exitCode;
    errorCode = error.code;
  }
  return { code, errorCode, out, err };
}

function json(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function called(host: ReturnType<typeof fakeHost>, method: string): Call[] {
  return host.calls.filter((call) => call.method === method);
}

describe('folder-sync review', () => {
  test('json shows the review counts, freshness and the exact command that applies this revision', async () => {
    const host = fakeHost();
    const result = await run(['review', '--format', 'json'], host);
    expect(result.code, result.err).toBe(0);
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      folder: FOLDER_A,
      review: { reviewId: 'review-1', revision: REVISION, counts: COUNTS, zeroChange: false },
      freshness: { checked: true, stale: false },
      next: {
        action: 'approve',
        command: `openknowledge folder-sync review approve --brain ${URL_A} --review review-1 --revision ${REVISION} --generation 7`,
      },
    });
    expect(called(host, 'reviewStatus')[0]?.args).toEqual([
      URL_A,
      { bindingId: 'binding-1', generation: 7 },
    ]);
  });

  test('a stale review says why and points at refresh instead of approve', async () => {
    const host = fakeHost({
      reviewStatus: () =>
        statusAnswer({
          review: summary({ stale: true }),
          freshness: {
            checked: true,
            stale: true,
            reasons: [{ code: 'local-changed', subject: 'notes/a.md' }],
          },
        }),
    });
    const result = await run(['review'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      'This review is out of date: notes/a.md: a reviewed file changed on this computer.',
    );
    expect(result.out).toContain(`review refresh --brain ${URL_A}`);
    expect(result.out).not.toContain('review approve');
    expect(result.out).not.toContain('review reject');
  });

  test('a review stale only for cloud reasons names the exact reject command beside refresh, never approve', async () => {
    const host = fakeHost({
      reviewStatus: () =>
        statusAnswer({
          review: summary({ stale: true }),
          freshness: {
            checked: true,
            stale: true,
            reasons: ['m1', 'm2'].map((name) => ({
              code: 'cloud-unobserved',
              subject: `doc:old/${name}`,
            })),
          },
        }),
    });
    const result = await run(['review'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`review refresh --brain ${URL_A}`);
    expect(result.out).toContain(
      `Or put the folder back the way the cloud has it: openknowledge folder-sync review reject --brain ${URL_A} --review review-1 --revision ${REVISION} --generation 7`,
    );
    expect(result.out).not.toContain('review approve');
  });

  test('a review the host marks stale without a reason this CLI can read offers refresh, never reject', async () => {
    const host = fakeHost({
      reviewStatus: () =>
        statusAnswer({
          review: summary({ stale: true }),
          freshness: { checked: true, stale: true, reasons: [] },
        }),
    });
    const result = await run(['review'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`review refresh --brain ${URL_A}`);
    expect(result.out).not.toContain('review reject');
    expect(result.out).not.toContain('review approve');
  });

  test('a zero-change review offers resume with the exact review', async () => {
    const host = fakeHost({
      reviewStatus: () => statusAnswer({ review: summary({ zeroChange: true }) }),
    });
    const result = await run(['review', '--format', 'json'], host);
    expect(json(result.out).next).toEqual({
      action: 'resume',
      command: `openknowledge folder-sync review resume --brain ${URL_A} --review review-1 --revision ${REVISION} --generation 7`,
    });
  });

  test('list pages through the review and says when it is complete', async () => {
    const host = fakeHost({
      reviewPage: (args) => {
        const request = args[1] as { cursor: string | null };
        return request.cursor === null
          ? pageAnswer([DELETE_OP], 0, 2)
          : pageAnswer(
              [{ ...DELETE_OP, value: { ...DELETE_OP.value, operationId: 'op-2' } }],
              1,
              2,
            );
      },
    });
    const first = await run(['review', 'list', '--format', 'json'], host);
    expect(first.code, first.err).toBe(0);
    expect(json(first.out)).toMatchObject({
      brainUrl: URL_A,
      revision: REVISION,
      start: 0,
      total: 2,
      complete: false,
      next: `${REVISION}:1`,
      entries: [
        { itemKey: 'op-del', entry: 'operation', kind: 'delete', sourcePath: 'notes/gone.md' },
      ],
    });
    const second = await run(['review', 'list', '--cursor', `${REVISION}:1`], host);
    expect(second.out).toContain('op-2  delete  cloud  document  notes/gone.md');
    expect(second.out).toContain('This is the whole review.');
    expect(called(host, 'reviewPage')[1]?.args[1]).toEqual({
      bindingId: 'binding-1',
      generation: 7,
      cursor: `${REVISION}:1`,
    });
  });

  test('show prints a line comparison for a document against the current review', async () => {
    const host = fakeHost({
      reviewPage: () => pageAnswer([DELETE_OP], 0, 1),
      reviewItemContent: () => ({
        ok: true,
        local: { kind: 'document', text: 'one\ntwo changed\nthree' },
        cloud: { kind: 'document', text: 'one\ntwo\nthree' },
      }),
    });
    const result = await run(['review', 'show', 'op-1'], host);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('- two\n+ two changed');
    expect(called(host, 'reviewItemContent')[0]?.args).toEqual([
      URL_A,
      {
        bindingId: 'binding-1',
        generation: 7,
        reviewId: 'review-1',
        revision: REVISION,
        itemKey: 'op-1',
      },
    ]);
    const shown = await run(['review', 'show', 'op-1', '--format', 'json'], host);
    expect(shown.code, shown.err).toBe(0);
    expect(json(shown.out)).toMatchObject({
      brainUrl: URL_A,
      itemKey: 'op-1',
      reviewId: 'review-1',
      revision: REVISION,
    });
  });
});

describe('folder-sync review approve and resume', () => {
  test('approve without the exact review id and revision is a usage error and reaches nothing', async () => {
    const host = fakeHost();
    for (const argv of [
      ['review', 'approve', '--format', 'json'],
      ['review', 'approve', '--review', 'review-1', '--format', 'json'],
      ['review', 'approve', '--review', 'review-1', '--revision', 'latest', '--format', 'json'],
    ]) {
      const result = await run(argv, host);
      expect(result.code).toBe(64);
    }
    expect(called(host, 'reviewApprove')).toEqual([]);
    expect(called(host, 'safetyStatus')).toEqual([]);
  });

  test('there is no flag that approves future changes', async () => {
    const host = fakeHost();
    const result = await run(['review', 'approve', '--all'], host);
    expect(result.code).not.toBe(0);
    expect(result.errorCode).toBe('commander.unknownOption');
    expect(called(host, 'reviewApprove')).toEqual([]);
  });

  test('approve sends exactly the named review with the current generation and waits for the whole batch', async () => {
    const host = fakeHost({
      reviewApprove: () => ({ ok: true, status: safety([]), review: null }),
    });
    const result = await run(
      ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
      host,
    );
    expect(result.code, result.err).toBe(0);
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      applied: true,
      safety: { holds: [] },
    });
    const [call] = called(host, 'reviewApprove');
    expect(call?.args).toEqual([
      URL_A,
      { bindingId: 'binding-1', generation: 7, reviewId: 'review-1', revision: REVISION },
    ]);
    expect(call?.options?.timeoutMs).toBeGreaterThan(60_000);
  });

  test('reject sends exactly the named review with the current generation, waits for the whole batch and refuses without the exact ids', async () => {
    const host = fakeHost({
      reviewReject: () => ({ ok: true, status: safety([]), review: null }),
    });
    const missing = await run(
      ['review', 'reject', '--review', 'review-1', '--format', 'json'],
      host,
    );
    expect(missing.code).toBe(64);
    expect(called(host, 'reviewReject')).toEqual([]);
    const result = await run(
      ['review', 'reject', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
      host,
    );
    expect(result.code, result.err).toBe(0);
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      rejected: true,
      safety: { holds: [] },
    });
    const [call] = called(host, 'reviewReject');
    expect(call?.args).toEqual([
      URL_A,
      { bindingId: 'binding-1', generation: 7, reviewId: 'review-1', revision: REVISION },
    ]);
    expect(call?.options?.timeoutMs).toBeGreaterThan(60_000);
    expect(called(host, 'reviewApprove')).toEqual([]);
  });

  test('a reject that stops partway or meets another pause says what was put back, never approval wording', async () => {
    const reject = ['review', 'reject', '--review', 'review-1', '--revision', REVISION];
    const partial = fakeHost({
      reviewReject: () =>
        refusal('interrupted', {
          message:
            'Putting the folder back stopped because notes/a.md is still being published. notes/a.md was left as it is, and any files put back earlier stay that way. Wait until it is published, then review the changes again.',
        }),
    });
    const stopped = await run([...reject, '--format', 'json'], partial);
    const next = `To review the changes again, run \`openknowledge folder-sync review refresh --brain ${URL_A}\`.`;
    expect(json(stopped.out)).toMatchObject({
      error: {
        code: 'interrupted',
        message: `Putting the folder back stopped because notes/a.md is still being published. notes/a.md was left as it is, and any files put back earlier stay that way. Wait until it is published, then review the changes again. ${next}`,
      },
      action: next,
    });
    expect(stopped.out).not.toContain('Changes already applied');
    expect(stopped.out).not.toContain('again..');

    const paused = fakeHost({
      reviewReject: () =>
        refusal('failed', {
          failureCode: 'held',
          message:
            'Nothing was put back because folder sync paused for another reason before notes/a.md was put back. Resolve that pause, then review the changes again.',
        }),
    });
    const held = await run([...reject, '--format', 'json'], paused);
    expect(held.out).toContain('Nothing was put back because folder sync paused');
    expect(held.out).not.toContain('try applying the review');

    const missing = await run(['review', 'reject', '--review', 'review-1'], partial);
    expect(missing.code).toBe(64);
    expect(`${missing.out}${missing.err}`).toContain(
      'It acts only on a revision that was reviewed.',
    );
    expect(`${missing.out}${missing.err}`).not.toContain('approve');
  });

  test('approve with an old generation is refused as stale before anything is sent', async () => {
    const host = fakeHost();
    const result = await run(
      [
        'review',
        'approve',
        '--review',
        'review-1',
        '--revision',
        REVISION,
        '--generation',
        '6',
        '--format',
        'json',
      ],
      host,
    );
    expect(result.code).toBe(75);
    expect(json(result.out)).toMatchObject({ error: { code: 'stale' }, status: { generation: 7 } });
    expect(called(host, 'reviewApprove')).toEqual([]);
  });

  test('a stale review answers with the current state, why it is stale and the required action', async () => {
    const host = fakeHost({
      reviewApprove: () =>
        refusal('review-stale', {
          review: summary({ revision: NEWER }),
          staleReasons: [{ code: 'new-candidate', subject: 'notes/b.md' }],
        }),
    });
    const result = await run(
      ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
      host,
    );
    expect(result.code).toBe(75);
    const parsed = json(result.out);
    expect(parsed).toMatchObject({
      error: { code: 'review-stale' },
      status: { generation: 7 },
      review: { revision: NEWER },
      staleReasons: [{ code: 'new-candidate', subject: 'notes/b.md' }],
    });
    expect(String(parsed.action)).toContain(`review refresh --brain ${URL_A}`);
  });

  test('a cloud that cannot apply the changes yet is a refusal that names what it lacks', async () => {
    const host = fakeHost({
      reviewApprove: () => refusal('upgrade-required', { missingVariants: ['document_delete'] }),
    });
    const result = await run(
      ['review', 'approve', '--review', 'review-1', '--revision', REVISION],
      host,
    );
    expect(result.code).toBe(65);
    expect(result.err).toContain('The cloud cannot yet apply: document_delete.');
    expect(result.err).toContain('Nothing was changed and folder sync stays paused.');
  });

  test('resume also requires the exact review and sends it', async () => {
    const host = fakeHost({ reviewResume: () => ({ ok: true, status: safety([]), review: null }) });
    expect((await run(['review', 'resume'], host)).code).toBe(64);
    expect(called(host, 'reviewResume')).toEqual([]);
    const result = await run(
      ['review', 'resume', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
      host,
    );
    expect(result.code, result.err).toBe(0);
    expect(called(host, 'reviewResume')[0]?.args).toEqual([
      URL_A,
      { bindingId: 'binding-1', generation: 7, reviewId: 'review-1', revision: REVISION },
    ]);
    expect(json(result.out)).toMatchObject({ brainUrl: URL_A, resumed: true });
  });

  test('keep-paused records the choice and applies nothing', async () => {
    const host = fakeHost({
      reviewKeepPaused: () => ({
        ok: true,
        status: safety(),
        review: summary(),
        keptPausedAtMs: 5,
      }),
    });
    const result = await run(['review', 'keep-paused', '--format', 'json'], host);
    expect(result.code, result.err).toBe(0);
    expect(json(result.out)).toMatchObject({ brainUrl: URL_A, keptPausedAtMs: 5 });
    expect(called(host, 'reviewApprove')).toEqual([]);
  });

  test('refresh json names the brain it refreshed', async () => {
    const host = fakeHost({
      reviewRefresh: () => ({ ok: true, status: safety(), review: summary() }),
    });
    const result = await run(['review', 'refresh', '--format', 'json'], host);
    expect(result.code, result.err).toBe(0);
    expect(json(result.out)).toMatchObject({ brainUrl: URL_A });
    expect(called(host, 'reviewRefresh')[0]?.args).toEqual([
      URL_A,
      { bindingId: 'binding-1', generation: 7 },
    ]);
  });

  test('refresh during local activity is a retry that says to wait', async () => {
    const host = fakeHost({ reviewRefresh: () => refusal('settling') });
    const result = await run(['review', 'refresh'], host);
    expect(result.code).toBe(75);
    expect(result.err).toContain('Local changes are still being made.');
  });
});

describe('folder-sync conflicts', () => {
  const CONFLICT = {
    docName: 'notes/plan',
    relPath: 'notes/plan.md',
    base: '',
    ours: 'mine',
    theirs: 'cloud',
    reason: 'block-conflict',
    shape: 'both-modified',
    revision: 'conflict-rev-3',
  };

  test('stage reads the current conflict revision and stages the choice without applying it', async () => {
    const host = fakeHost({
      conflictContent: () => CONFLICT,
      stageConflictChoice: (args) => ({
        ok: true,
        status: safety(),
        staged: {
          conflictId: (args[1] as { conflictId: string }).conflictId,
          strategy: 'cloud',
          stagedAtMs: 9,
        },
      }),
    });
    const result = await run(
      ['conflicts', 'stage', 'notes/plan', '--strategy', 'cloud', '--format', 'json'],
      host,
    );
    expect(result.code, result.err).toBe(0);
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      applied: false,
      staged: { conflictId: 'notes/plan', strategy: 'cloud' },
    });
    expect(called(host, 'stageConflictChoice')[0]?.args).toEqual([
      URL_A,
      {
        bindingId: 'binding-1',
        generation: 7,
        conflictId: 'notes/plan',
        conflictRevision: 'conflict-rev-3',
        strategy: 'cloud',
      },
    ]);
  });

  test('a content choice reads the merged text from a file, and needs one', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'ok-stage-'));
    writeFileSync(join(scratch, 'merged.md'), '# merged\n');
    const host = fakeHost({
      conflictContent: () => CONFLICT,
      stageConflictChoice: () => ({
        ok: true,
        status: safety(),
        staged: { conflictId: 'notes/plan', strategy: 'content', stagedAtMs: 9 },
      }),
    });
    expect(
      (await run(['conflicts', 'stage', 'notes/plan', '--strategy', 'content'], host)).code,
    ).toBe(64);
    expect(
      (
        await run(
          ['conflicts', 'stage', 'notes/plan', '--strategy', 'mine', '--content-file', 'x'],
          host,
        )
      ).code,
    ).toBe(64);
    expect(called(host, 'stageConflictChoice')).toEqual([]);
    const result = await run(
      ['conflicts', 'stage', 'notes/plan', '--strategy', 'content', '--content-file', 'merged.md'],
      host,
      scratch,
    );
    expect(result.code, result.err).toBe(0);
    expect(called(host, 'stageConflictChoice')[0]?.args[1]).toMatchObject({
      strategy: 'content',
      manualContent: '# merged\n',
    });
  });

  test('a conflict revision that moved is a retry and stages nothing', async () => {
    const host = fakeHost({ conflictContent: () => CONFLICT });
    const result = await run(
      [
        'conflicts',
        'stage',
        'notes/plan',
        '--strategy',
        'mine',
        '--revision',
        'conflict-rev-2',
        '--format',
        'json',
      ],
      host,
    );
    expect(result.code).toBe(75);
    expect(json(result.out)).toMatchObject({
      error: { code: 'conflict-changed' },
      conflictRevision: 'conflict-rev-3',
    });
    expect(called(host, 'stageConflictChoice')).toEqual([]);
  });

  test('staging without a hold is refused with the way forward', async () => {
    const host = fakeHost({
      conflictContent: () => CONFLICT,
      stageConflictChoice: () => ({
        ok: false,
        reason: 'not-held',
        message: 'no safety hold is active',
        status: safety([]),
      }),
    });
    const result = await run(['conflicts', 'stage', 'notes/plan', '--strategy', 'mine'], host);
    expect(result.code).toBe(65);
    expect(result.err).toContain('resolve the conflict in the app');
  });

  test('an unavailable local conflict file requires restoration rather than a retry', async () => {
    const host = fakeHost({
      conflictContent: () => CONFLICT,
      stageConflictChoice: () => ({
        ok: false,
        reason: 'local-unavailable',
        message: 'the local page could not be read',
        status: safety(),
      }),
    });
    const result = await run(['conflicts', 'stage', 'notes/plan', '--strategy', 'mine'], host);
    expect(result.code).toBe(65);
    expect(result.err).toContain(
      'the local page could not be read. Restore read access and a regular page file inside this folder and within its size limit, then choose again.',
    );
    expect(result.err.match(/Restore read access/g)).toHaveLength(1);
    expect(result.err).not.toContain('..');
    expect(called(host, 'stageConflictChoice')).toHaveLength(1);
  });

  test('a changing local file gives one cause and a retry exit', async () => {
    const host = fakeHost({
      conflictContent: () => CONFLICT,
      stageConflictChoice: () => ({
        ok: false,
        reason: 'busy',
        message: 'the local file could not be read yet',
        status: safety(),
      }),
    });
    const result = await run(['conflicts', 'stage', 'notes/plan', '--strategy', 'mine'], host);
    expect(result.code).toBe(75);
    expect(result.err).toContain('the local file could not be read yet. Check');
    expect(result.err).not.toContain('..');
    expect(result.err.match(/the local file could not be read yet/g)).toHaveLength(1);
  });

  test('unstage removes the staged choice for the conflict', async () => {
    const host = fakeHost({
      unstageConflictChoice: () => ({ ok: true, status: safety(), staged: null }),
    });
    const result = await run(['conflicts', 'unstage', 'notes/plan', '--format', 'json'], host);
    expect(result.code, result.err).toBe(0);
    expect(called(host, 'unstageConflictChoice')[0]?.args).toEqual([
      URL_A,
      { bindingId: 'binding-1', generation: 7, conflictId: 'notes/plan' },
    ]);
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      conflictId: 'notes/plan',
      staged: null,
    });
  });
});

test('a refused attachment has actionable status and interrupted-approval guidance without refresh advice', async () => {
  const reasons = [{ code: 'local-path-refused', subject: 'images/linked.png' }];
  const host = fakeHost({
    reviewStatus: () =>
      statusAnswer({
        review: summary({ stale: true }),
        freshness: { checked: true, stale: true, reasons },
      }),
    reviewApprove: () => refusal('interrupted', { staleReasons: reasons }),
  });
  const status = await run(['review', 'status', '--format', 'json'], host);
  expect(status.code).toBe(0);
  expect(json(status.out)).toMatchObject({ next: { action: 'remove-or-exclude', command: null } });
  const applied = await run(
    ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
    host,
  );
  const result = json(applied.out);
  expect(result.staleReasons).toEqual(reasons);
  expect(String(result.action)).toContain('Remove');
  expect(String(result.action)).toContain('exclude');
  expect(applied.out).toContain('images/linked.png');
  expect(String(result.action)).not.toContain('refresh');
});

test.each([
  { code: 'local-unreadable', remedy: 'UTF-8' },
  { code: 'unsupported-attachment', remedy: 'supported' },
])(
  'a $code review gives the file remedy instead of repeating refresh',
  async ({ code, remedy }) => {
    const reasons = [{ code, subject: 'notes/problem.md' }];
    const host = fakeHost({
      reviewStatus: () =>
        statusAnswer({
          review: summary({ stale: true }),
          freshness: { checked: true, stale: true, reasons },
        }),
    });
    const result = await run(['review', 'status', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain('notes/problem.md');
    const text = await run(['review', 'status'], host);
    expect(text.out).toContain(remedy);
    expect(text.out).not.toContain('Refresh it:');
    expect(json(result.out)).toMatchObject({ next: { action: 'repair-files', command: null } });
  },
);

test('text refusal and status name a refused file and its remedy once', async () => {
  const reasons = [{ code: 'local-path-refused', subject: 'notes/refused.md' }];
  const host = fakeHost({
    reviewStatus: () =>
      statusAnswer({
        review: summary({ stale: true }),
        freshness: { checked: true, stale: true, reasons },
      }),
    reviewApprove: () => refusal('review-stale', { staleReasons: reasons }),
  });
  const status = await run(['review', 'status'], host);
  expect(status.out.split('Remove')).toHaveLength(2);
  expect(status.out).toContain('notes/refused.md:');
  const approved = await run(
    ['review', 'approve', '--review', 'review-1', '--revision', REVISION],
    host,
  );
  expect(approved.err.split('Remove')).toHaveLength(2);
  expect(approved.err).toContain('notes/refused.md:');
});

test('a newer stale code preserves the refusal and blocks approval guidance', async () => {
  const reasons = [{ code: 'future-safety-reason', subject: 'notes/future.md' }];
  const host = fakeHost({
    reviewStatus: () =>
      statusAnswer({
        review: summary({ stale: true }),
        freshness: { checked: true, stale: true, reasons },
      }),
    reviewApprove: () =>
      refusal('review-stale', { message: 'newer host explains refusal', staleReasons: reasons }),
  });
  const status = await run(['review', 'status', '--format', 'json'], host);
  expect(status.code).toBe(0);
  expect(json(status.out)).toMatchObject({
    freshness: { checked: true, stale: true, reasons },
    next: { action: 'update', command: null },
  });
  const approved = await run(
    ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
    host,
  );
  expect(json(approved.out)).toMatchObject({
    error: { code: 'review-stale' },
    staleReasons: reasons,
  });
  expect(approved.out).toContain('newer host explains refusal');
  expect(json(approved.out)).toMatchObject({ action: 'Update the CLI before continuing.' });
  expect(approved.out).not.toContain('host-unreadable');
});

test('failed approval retains its typed cause and renders the actionable text', async () => {
  const host = fakeHost({
    reviewApprove: () =>
      refusal('failed', {
        failureCode: 'authentication-required',
        message: 'raw daemon diagnostic',
      }),
  });
  const result = await run(
    ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
    host,
  );
  expect(json(result.out)).toMatchObject({
    error: { code: 'failed' },
    failureCode: 'authentication-required',
  });
  expect(result.out).toContain('Sign in again');
  expect(result.out).not.toContain('raw daemon diagnostic');
});

test.each(['future-failure', 42, null, { code: 'future-failure' }])(
  'an unknown failure cause %j preserves the refusal and daemon explanation',
  async (failureCode) => {
    const host = fakeHost({
      reviewApprove: () =>
        refusal('failed', {
          failureCode,
          message: 'raw future daemon diagnostic',
        }),
    });
    const result = await run(
      ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
      host,
    );
    expect(json(result.out)).toMatchObject({
      error: { code: 'failed' },
      status: { generation: 7 },
      review: { reviewId: 'review-1' },
    });
    expect(result.out).toContain('raw future daemon diagnostic');
    expect(result.out).not.toContain('The reviewed changes could not be applied');
    expect(result.out).not.toContain('host-unreadable');
    expect(json(result.out).action).toBe(
      `Check \`openknowledge folder-sync review --brain ${URL_A}\`.`,
    );
  },
);

test('unavailable admission checks explain access repair without claiming a rule change', async () => {
  const host = fakeHost({
    reviewApprove: () =>
      refusal('failed', { failureCode: 'admission-changed', message: 'raw EIO policy diagnostic' }),
  });
  const result = await run(
    ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
    host,
  );
  expect(json(result.out)).toMatchObject({
    error: { code: 'failed' },
    failureCode: 'admission-changed',
  });
  expect(result.out).toContain("excluded or can't be checked safely");
  expect(result.out).toContain('Check the ignore rules and file access');
  expect(result.out).toContain('then refresh');
  expect(result.out).toContain('Nothing in this batch was applied');
  expect(result.out).not.toContain('ignore rules changed');
  expect(result.out).not.toContain('raw EIO policy diagnostic');
});

test.each(['status', 'list'])(
  'a legacy failed review %s preserves the actual read/check explanation',
  async (command) => {
    const message = 'the review page could not be read from local storage';
    const host = fakeHost({
      reviewStatus: () => (command === 'status' ? refusal('failed', { message }) : statusAnswer()),
      reviewPage: () => refusal('failed', { message }),
    });
    const result = await run(['review', command, '--format', 'json'], host);
    expect(json(result.out)).toMatchObject({
      error: { code: 'failed' },
      status: { generation: 7 },
    });
    expect(result.out).toContain(message);
    expect(result.out).not.toContain('The reviewed changes could not be applied');
  },
);

test.each([
  ['cloud-access-refused', 'Check your brain access'],
  ['client-update-required', 'Update OpenKnowledge'],
  ['binding-refused', 'Contact support'],
  ['cloud-incompatible', 'contact support'],
  ['cloud-refused', 'Check your brain in the cloud'],
  ['registration-pending', 'retries automatically'],
])('typed failed approval %s renders its actual next step', async (failureCode, remedy) => {
  const host = fakeHost({
    reviewApprove: () => refusal('failed', { failureCode, message: 'raw daemon diagnostic' }),
  });
  const result = await run(
    ['review', 'approve', '--review', 'review-1', '--revision', REVISION, '--format', 'json'],
    host,
  );
  expect(json(result.out)).toMatchObject({ error: { code: 'failed' }, failureCode });
  expect(result.out).toContain(remedy);
  expect(result.out).not.toContain('raw daemon diagnostic');
});

test.each([
  ['too_large', 'Undo this rename', true],
  ['busy', 'Wait', false],
  ['missing', 'Restore', true],
  ['unsupported', 'Update the cloud service', true],
  ['unanswered', 'refresh', false],
  ['renamed-document-also-edited', 'Undo its rename', false],
  ['linking-document-also-changed', 'Undo those changes', false],
  ['unknown', 'Undo the renames', true],
])(
  'dependency %s has cause-specific status and refusal guidance',
  async (reason, remedy, noRefresh) => {
    const reasons = [
      {
        code: 'dependencies-incomplete',
        subject: 'notes/renamed.md',
        dependency: { path: 'notes/renamed.md', reason },
      },
    ];
    const host = fakeHost({
      reviewStatus: () =>
        statusAnswer({
          review: summary({ stale: true }),
          freshness: { checked: true, stale: true, reasons },
        }),
      reviewApprove: () =>
        refusal('review-stale', { staleReasons: reasons, message: `raw gap (${reason})` }),
    });
    const status = await run(['review', 'status'], host);
    expect(status.out).toContain(remedy);
    expect(status.out.split('notes/renamed.md')).toHaveLength(2);
    expect(status.out).not.toContain('Refresh it:');
    const result = await run(
      ['review', 'approve', '--review', 'review-1', '--revision', REVISION],
      host,
    );
    expect(result.err).toContain(remedy);
    expect(result.err.split('notes/renamed.md')).toHaveLength(2);
    expect(result.err).not.toContain('raw gap');
    if (noRefresh) expect(result.err.toLowerCase()).not.toContain('refresh');
  },
);

test.each([
  ['cloud-unavailable', 'Check your connection'],
  ['authentication-required', 'Sign in again'],
  ['folder-unavailable', 'Restore access to the folder'],
  ['check-failed', 'review could not'],
])('unchecked freshness retains and explains %s in text and JSON', async (failureCode, remedy) => {
  const freshness = { checked: false, why: 'root-unavailable', failureCode };
  const host = fakeHost({ reviewStatus: () => statusAnswer({ freshness }) });
  const text = await run(['review', 'status'], host);
  expect(text.out).toContain(remedy);
  expect(text.out).not.toContain('Reconnect');
  expect(text.out).not.toContain('folder is missing');
  const result = await run(['review', 'status', '--format', 'json'], host);
  expect(json(result.out)).toMatchObject({ freshness, next: { action: 'retry-check' } });
});

test.each(['busy', 'unanswered', 'renamed-document-also-edited', 'linking-document-also-changed'])(
  'dependency %s carries the concrete refresh command',
  async (reason) => {
    const reasons = [
      {
        code: 'dependencies-incomplete',
        subject: 'notes/moved.md',
        dependency: { path: 'notes/moved.md', reason },
      },
    ];
    const host = fakeHost({
      reviewStatus: () =>
        statusAnswer({
          freshness: { checked: true, stale: true, reasons },
          review: summary({ stale: true }),
        }),
    });
    const result = await run(['review', 'status', '--format', 'json'], host);
    expect(json(result.out)).toMatchObject({
      next: {
        action: 'resolve-dependencies',
        command: `openknowledge folder-sync review refresh --brain ${URL_A}`,
      },
    });
  },
);

test('unknown check causes fail closed and an uncoded failed check never suggests reconnect', async () => {
  const unknown = fakeHost({
    reviewStatus: () =>
      statusAnswer({
        freshness: { checked: false, why: 'check-failed', failureCode: 'future-check-cause' },
      }),
  });
  const result = await run(['review', 'status', '--format', 'json'], unknown);
  expect(json(result.out)).toMatchObject({
    freshness: { failureCode: 'future-check-cause' },
    next: { action: 'update', command: null },
  });
  const legacy = fakeHost({
    reviewStatus: () => statusAnswer({ freshness: { checked: false, why: 'check-failed' } }),
  });
  const text = await run(['review', 'status'], legacy);
  expect(text.out).toContain('review could not be checked');
  expect(text.out).not.toContain('Reconnect');
});

test('legacy dependency size spelling normalizes at the CLI wire boundary', async () => {
  const host = fakeHost({
    reviewStatus: () =>
      statusAnswer({
        freshness: {
          checked: true,
          stale: true,
          reasons: [
            {
              code: 'dependencies-incomplete',
              subject: 'notes/moved.md',
              dependency: { path: 'notes/moved.md', reason: 'too_large' },
            },
          ],
        },
      }),
  });
  const result = await run(['review', 'status', '--format', 'json'], host);
  expect(json(result.out)).toMatchObject({
    freshness: { reasons: [{ dependency: { reason: 'too-large' } }] },
    next: { action: 'resolve-dependencies', command: null },
  });
});

for (const cause of ['local-recovery', 'recovery-pending']) {
  for (const hasReview of [false, true]) {
    test(`${cause} with review=${hasReview} waits without recommending refresh or approval`, async () => {
      const status = {
        ...safety(),
        holds: [
          { kind: 'batch-interrupted', since: 1000, detail: { cause, path: 'notes/plan.md' } },
        ],
      };
      const host = fakeHost({
        safetyStatus: () => ({ ok: true, status }),
        reviewStatus: () => statusAnswer({ status, review: hasReview ? summary() : null }),
      });
      const result = await run(['review', '--format', 'json'], host);
      expect(result.code).toBe(0);
      expect(json(result.out)).toMatchObject({ next: { action: 'wait', command: null } });
      expect(result.out).toContain('notes/plan.md');
      expect(result.out).not.toContain('review approve');
      expect(result.out).not.toContain('review refresh');
      const mark = host.calls.length;
      const shown = await run(['status'], host);
      expect(shown.code).toBe(0);
      expect(shown.out).not.toContain('Review ');
      expect(host.calls.slice(mark).some((call) => call.method === 'reviewStatus')).toBe(false);
    });
  }
}

for (const cause of ['local-recovery', 'recovery-pending']) {
  for (const [kind, action, command] of [
    ['root-missing', 'reconnect', 'reconnect'],
    ['bulk-review-required', 'refresh', 'review refresh'],
    ['branch-mismatch', 'resolve-holds', 'status'],
    ['access-unavailable', 'resolve-holds', 'status'],
  ]) {
    for (const hasReview of [false, true]) {
      for (const recoveryFirst of [false, true]) {
        test(`${cause} plus ${kind}, review=${hasReview}, recoveryFirst=${recoveryFirst} preserves the other hold's action and review summary`, async () => {
          const recovery = {
            kind: 'batch-interrupted',
            since: 1000,
            detail: { cause, path: 'notes/plan.md' },
          };
          const other = { kind, since: 1000, detail: {} };
          const status = {
            ...safety(),
            holds: recoveryFirst ? [recovery, other] : [other, recovery],
          };
          const host = fakeHost({
            safetyStatus: () => ({ ok: true, status }),
            reviewStatus: () =>
              statusAnswer({
                status,
                review: hasReview ? summary() : null,
                ...(kind === 'root-missing'
                  ? { freshness: hasReview ? { checked: false, why: 'root-unavailable' } : null }
                  : {}),
              }),
          });
          const result = await run(['review', '--format', 'json'], host);
          expect(result.code).toBe(0);
          expect(json(result.out)).toMatchObject({
            next: {
              action,
              command: `openknowledge folder-sync ${command} --brain ${URL_A}`,
            },
          });
          const plain = await run(['review'], host);
          expect(plain.out).toContain('notes/plan.md');
          expect(plain.out).toContain('Folder sync will check again');
          expect(plain.out).toContain(command);
          const mark = host.calls.length;
          const shown = await run(['status', '--format', 'json'], host);
          expect(shown.code).toBe(0);
          expect(json(shown.out)).toMatchObject({
            review: hasReview ? { reviewId: 'review-1' } : null,
          });
          expect(host.calls.slice(mark).some((call) => call.method === 'reviewStatus')).toBe(true);
        });
      }
    }
  }
}

for (const cause of ['local-recovery', 'recovery-pending']) {
  for (const hasReview of [false, true]) {
    for (const failureCode of [undefined, 'folder-unavailable']) {
      test(`${cause} preserves canonical root diagnostics with review=${hasReview} and failureCode=${failureCode}`, async () => {
        const freshness = {
          checked: false,
          why: 'root-unavailable',
          ...(failureCode === undefined ? {} : { failureCode }),
        };
        const root =
          failureCode === undefined
            ? { kind: 'root-missing', since: 1000, detail: {} }
            : { kind: 'bulk-review-required', since: 1000, detail: {} };
        const recovery = {
          kind: 'batch-interrupted',
          since: 1000,
          detail: { cause, path: 'notes/plan.md' },
        };
        const invoke = async (withRecovery: boolean, format: 'json' | 'text') => {
          const status = { ...safety(), holds: withRecovery ? [recovery, root] : [root] };
          const host = fakeHost({
            safetyStatus: () => ({ ok: true, status }),
            reviewStatus: () =>
              statusAnswer({ status, review: hasReview ? summary() : null, freshness }),
          });
          return run(format === 'json' ? ['review', '--format', 'json'] : ['review'], host);
        };
        const normal = await invoke(false, 'json');
        const recovering = await invoke(true, 'json');
        expect(recovering.code).toBe(0);
        expect(json(recovering.out).next).toEqual(json(normal.out).next);
        expect(json(recovering.out)).toMatchObject({
          next: {
            action: failureCode === undefined ? 'reconnect' : 'retry-check',
            command: `openknowledge folder-sync ${failureCode === undefined ? 'reconnect' : 'review refresh'} --brain ${URL_A}`,
          },
        });
        const shown = await invoke(true, 'text');
        expect(shown.out).toContain('notes/plan.md');
        expect(shown.out).toContain('Folder sync will check again');
        if (failureCode !== undefined) {
          expect(shown.out).toContain('Restore access to the folder');
          expect(shown.out).not.toContain('Reconnect');
          expect(shown.out).not.toContain('folder is missing');
        }
      });
    }
  }
}

for (const cause of [null, 'local-recovery', 'recovery-pending']) {
  for (const hasReview of [false, true]) {
    for (const reverse of [false, true]) {
      test(`repair and missing folder retain the status command, recovery=${cause}, review=${hasReview}, reverse=${reverse}`, async () => {
        const holds = [
          { kind: 'root-missing', since: 1000, detail: {} },
          { kind: 'state-repair-needed', since: 1000, detail: { cause: 'corrupt' } },
          ...(cause === null
            ? []
            : [
                {
                  kind: 'batch-interrupted',
                  since: 1000,
                  detail: { cause, path: 'notes/plan.md' },
                },
              ]),
        ];
        const status = { ...safety(), holds: reverse ? holds.toReversed() : holds };
        const host = fakeHost({
          safetyStatus: () => ({ ok: true, status }),
          reviewStatus: () =>
            statusAnswer({
              status,
              review: hasReview ? summary() : null,
              freshness: hasReview ? { checked: false, why: 'root-unavailable' } : null,
            }),
        });
        const result = await run(['review', '--format', 'json'], host);
        expect(result.code).toBe(0);
        expect(json(result.out).next).toEqual({
          action: 'resolve-holds',
          command: `openknowledge folder-sync status --brain ${URL_A}`,
        });
        const shown = await run(['review'], host);
        expect(shown.out).toContain(`folder-sync reconnect --brain ${URL_A}`);
        expect(shown.out).toContain(`folder-sync status --brain ${URL_A}`);
      });
    }
  }
}

for (const cause of [null, 'local-recovery', 'recovery-pending']) {
  for (const hasReview of [false, true]) {
    test(`a replaced folder defers to status without reconnect, recovery=${cause}, review=${hasReview}`, async () => {
      const status = {
        ...safety(),
        holds: [
          { kind: 'root-replaced', since: 1000, detail: { cause: 'identity-changed' } },
          ...(cause === null
            ? []
            : [
                {
                  kind: 'batch-interrupted',
                  since: 1000,
                  detail: { cause, path: 'notes/plan.md' },
                },
              ]),
        ],
      };
      const host = fakeHost({
        safetyStatus: () => ({ ok: true, status }),
        reviewStatus: () =>
          statusAnswer({
            status,
            review: hasReview ? summary() : null,
            freshness: hasReview ? { checked: false, why: 'root-unavailable' } : null,
          }),
      });
      const result = await run(['review', '--format', 'json'], host);
      expect(result.code).toBe(0);
      expect(json(result.out).next).toEqual({
        action: 'resolve-holds',
        command: `openknowledge folder-sync status --brain ${URL_A}`,
      });
      const shown = await run(['review'], host);
      expect(shown.out).toContain(`folder-sync status --brain ${URL_A}`);
      expect(shown.out).not.toContain('reconnect');
      expect(shown.out).not.toContain('folder is missing');
    });
  }
}

for (const [verb, method] of [
  ['refresh', 'reviewRefresh'],
  ['approve', 'reviewApprove'],
  ['resume', 'reviewResume'],
]) {
  for (const root of ['root-missing', 'root-replaced', 'repair', 'unknown']) {
    for (const format of ['text', 'json']) {
      test(`${verb} refuses an unavailable root with actionable guidance, root=${root}, format=${format}`, async () => {
        const status =
          root === 'unknown'
            ? null
            : safety(root === 'repair' ? ['state-repair-needed', 'root-missing'] : [root]);
        const host = fakeHost({
          [method]: () =>
            refusal('root-unavailable', {
              status,
              message: 'the folder is missing, so the review cannot be checked',
              staleReasons: [{ code: 'root-unavailable', subject: null }],
            }),
        });
        const result = await run(
          [
            'review',
            verb,
            ...(verb === 'refresh' ? [] : ['--review', 'review-1', '--revision', REVISION]),
            ...(format === 'json' ? ['--format', 'json'] : []),
          ],
          host,
        );
        expect(result.code).toBe(65);
        const command = `openknowledge folder-sync ${root === 'root-missing' ? 'reconnect' : 'status'} --brain ${URL_A}`;
        const output = format === 'json' ? String(json(result.out).action) : result.err;
        expect(output).toContain(command);
        if (root === 'root-replaced' || root === 'unknown') {
          expect(output).not.toContain('reconnect');
          expect(result.out + result.err).not.toContain('folder is missing');
        }
      });
    }
  }
}

import { expect, test } from 'vitest';
import { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { testExecDeps } from '../mcp/brain/exec-tool.test-helper.ts';
import type { WriteAdmission } from '../mutation-gate.ts';
import { recordingOperations } from '../operation-tracing.test-helper.ts';
import { withOperationTracing } from '../operation-tracing.ts';
import { runExecCall } from './exec-call.ts';

const attribution = { actor: 'agent-a', summary: undefined } as const;

function refusingAdmission(refusal: BrainOpenRefusal): WriteAdmission {
  return {
    admitsNow: () => false,
    admit: async () => {
      throw refusal;
    },
  };
}

test('an exec save refused while the writes held during the open are still being applied says so and stays retryable', async () => {
  const result = await runExecCall(
    { ...testExecDeps(), writeAdmission: refusingAdmission(BrainOpenRefusal.applying()) },
    { command: 'echo changed > notes.md', attribution },
  );
  expect(result).toEqual({
    kind: 'busy',
    error: {
      code: 'brain-busy',
      retryable: true,
      message:
        'Not saved: this brain is still saving changes sent while it checked its files, and those did not finish while this exec waited to save. Nothing was applied. Run the same command again in a few seconds.',
    },
  });
});

test('an exec read of a file only on disk refused while the writes held during the open are still being applied says so and stays retryable', async () => {
  const result = await runExecCall(
    {
      ...testExecDeps(),
      writeAdmission: refusingAdmission(BrainOpenRefusal.applying().forRead()),
      readsAwaitOpen: async () => true,
    },
    { command: 'cat later.md', attribution },
  );
  expect(result).toEqual({
    kind: 'busy',
    error: {
      code: 'brain-busy',
      retryable: true,
      message:
        'Not run: this command reads a file or lists a folder that this brain has not finished loading from disk, because it is still saving changes sent while it checked its files, and those did not finish while this exec waited. Nothing was applied. Run the same command again in a few seconds.',
    },
  });
});

function execCallSpans(records: ReturnType<typeof recordingOperations>['records']) {
  return records
    .filter((record) => record.name === 'exec.call')
    .map((record) => ({
      outcome: record.attributes['ok.outcome'],
      refusal: record.attributes['ok.refusal'],
      awaitedOpen: record.attributes['ok.exec_awaited_open'],
      searchSpent: record.attributes['ok.exec_search_spent_ms'],
      exceptions: record.exceptions.length,
    }));
}

test('an exec save refused because the brain failed its open check is traced as refused, not busy', async () => {
  const { tracing, records } = recordingOperations();
  const result = await withOperationTracing(tracing, () =>
    runExecCall(
      { ...testExecDeps(), writeAdmission: refusingAdmission(BrainOpenRefusal.failed()) },
      { command: 'echo changed > notes.md', attribution },
    ),
  );
  expect(result).toMatchObject({ kind: 'busy', error: { code: 'brain-open-failed' } });
  expect(execCallSpans(records)).toEqual([
    {
      outcome: 'refused',
      refusal: 'brain-open-failed',
      awaitedOpen: undefined,
      searchSpent: 0,
      exceptions: 0,
    },
  ]);
});

test('an exec that waits for the open is traced as one call that ran and says it waited', async () => {
  const { tracing, records } = recordingOperations();
  let opened = false;
  const admission: WriteAdmission = {
    admitsNow: () => opened,
    admit: async (write) => {
      opened = true;
      return write();
    },
  };
  const result = await withOperationTracing(tracing, () =>
    runExecCall(
      { ...testExecDeps(), writeAdmission: admission, readsAwaitOpen: async () => !opened },
      { command: 'cat later.md', attribution },
    ),
  );
  expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 1 } });
  expect(execCallSpans(records)).toEqual([
    { outcome: 'ran', refusal: undefined, awaitedOpen: true, searchSpent: 0, exceptions: 0 },
  ]);
});

test.for([
  [
    'still opening',
    BrainOpenRefusal.opening(),
    'brain-busy',
    { outcome: 'busy', refusal: undefined },
  ],
  [
    'after a failed check',
    BrainOpenRefusal.failed(),
    'brain-open-failed',
    { outcome: 'refused', refusal: 'brain-open-failed' },
  ],
] as const)(
  'an exec whose wait for the open is refused %s is traced as one call with the refusal it answered and no search time from the pass it threw away',
  async ([, refusal, code, traced]) => {
    const { tracing, records } = recordingOperations();
    const result = await withOperationTracing(tracing, () =>
      runExecCall(
        {
          ...testExecDeps(),
          writeAdmission: refusingAdmission(refusal.forRead()),
          readsAwaitOpen: async () => true,
        },
        { command: 'cat later.md', attribution },
      ),
    );
    expect(result).toMatchObject({ kind: 'busy', error: { code } });
    expect(execCallSpans(records)).toEqual([
      { ...traced, awaitedOpen: true, searchSpent: undefined, exceptions: 0 },
    ]);
  },
);

test('an exec asked to limit its writes refuses a command that writes 101 pages', async () => {
  const command = 'for i in $(seq 1 101); do echo x > "p$i.md"; done';

  const limited = await runExecCall(testExecDeps(), {
    command,
    attribution,
    limitWrittenFiles: true,
  });
  const unlimited = await runExecCall(testExecDeps(), { command, attribution });

  expect(limited).toMatchObject({ kind: 'refused', run: { refusal: { code: 'too-many-files' } } });
  expect(unlimited).toMatchObject({ kind: 'ran' });
});

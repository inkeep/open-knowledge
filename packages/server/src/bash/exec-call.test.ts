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

test('an exec that waits for the open records its first pass as deferred rather than as an error, then the pass that ran', async () => {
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
  expect(
    records
      .filter((record) => record.name === 'exec.call')
      .map((record) => [
        record.attributes['ok.outcome'],
        record.attributes['ok.error_kind'],
        record.exceptions.length,
      ]),
  ).toEqual([
    ['deferred', undefined, 0],
    ['ran', undefined, 0],
  ]);
});

test.for([
  ['still opening', BrainOpenRefusal.opening(), 'brain-busy'],
  ['after a failed check', BrainOpenRefusal.failed(), 'brain-open-failed'],
] as const)(
  'an exec whose wait for the open is refused %s records the refusal it answered after the deferred pass',
  async ([, refusal, code]) => {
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
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => [
          record.attributes['ok.outcome'],
          record.attributes['ok.error_kind'],
          record.exceptions.length,
        ]),
    ).toEqual([
      ['deferred', undefined, 0],
      ['busy', undefined, 0],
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

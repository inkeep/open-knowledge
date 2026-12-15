import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { testExecDeps } from '../mcp/brain/exec-tool.test-helper.ts';
import { recordingOperations } from '../operation-tracing.test-helper.ts';
import { withOperationTracing } from '../operation-tracing.ts';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import type { StagedStoredFile } from './crdt-fs.ts';
import { ExecQueue, type RemoteShell, runExecCall } from './exec-call.ts';
import { RemoteShellBusyError } from './remote-shell/contract.ts';

const attribution = { actor: 'agent-a', summary: undefined } as const;

function held(queue: ExecQueue) {
  let release: () => void = () => {};
  const done = queue.enter(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    release = resolve;
    return promise;
  });
  return { release: () => release(), done };
}

const storedFile: StagedStoredFile = {
  path: 'data/report.bin',
  bytes: Uint8Array.of(1, 2, 3),
  sha256: 'report-sha',
  assetClass: 'binary',
  contentType: 'application/octet-stream',
};

const storingShell: RemoteShell = async (input) => {
  const run = await runBrainCommand(input);
  if (run.refusal) return run;
  return { ...run, changes: { ...run.changes, files: [storedFile] } };
};

describe('exec with a remote shell', () => {
  test('the exec stores its files while another exec holds the save queue, and only the commit waits', async () => {
    const deps = testExecDeps();
    const queue = new ExecQueue();
    const { promise: storing, resolve: stored } = Promise.withResolvers<string>();
    const holder = held(queue);
    const call = runExecCall(
      {
        ...deps,
        queue,
        shell: storingShell,
        commit: {
          ...deps.commit,
          storeFile: async (file) => {
            stored(file.path);
            return 'created';
          },
          releaseStoredFiles: async () => {},
        },
      },
      { command: 'echo changed > notes.md', attribution },
    );
    expect(await storing).toBe('data/report.bin');
    holder.release();
    expect(await call).toMatchObject({ kind: 'ran' });
    await holder.done;
  });

  test('a save the queue refuses after its files were stored releases them', async () => {
    const deps = testExecDeps();
    const queue = new ExecQueue(0);
    const holder = held(queue);
    const released: string[] = [];
    const result = await runExecCall(
      {
        ...deps,
        queue,
        shell: storingShell,
        commit: {
          ...deps.commit,
          storeFile: async () => 'created',
          releaseStoredFiles: async (files) => {
            released.push(...files.map((file) => file.path));
          },
        },
      },
      { command: 'echo changed > notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'busy', error: { code: 'brain-busy' } });
    expect(released).toEqual(['data/report.bin']);
    holder.release();
    await holder.done;
  });

  test('the shell runs while another exec holds the save queue, and only the save waits', async () => {
    const deps = testExecDeps();
    const queue = new ExecQueue();
    const { promise: started, resolve: shellStarted } = Promise.withResolvers<string>();
    const shell: RemoteShell = async (input) => {
      shellStarted(input.command);
      return runBrainCommand(input);
    };
    const holder = held(queue);
    const call = runExecCall({ ...deps, queue, shell }, { command: 'cat notes.md', attribution });
    expect(await started).toBe('cat notes.md');
    holder.release();
    expect(await call).toMatchObject({ kind: 'ran', run: { stdout: '# Notes\n' } });
    await holder.done;
  });

  test('the shell receives the caller’s action access with the command', async () => {
    const deps = testExecDeps();
    const actionAccess = { require: async () => ({ assertCurrent() {} }) } as never;
    let seen: unknown;
    const shell: RemoteShell = async (input, context) => {
      seen = context.actionAccess;
      return runBrainCommand(input);
    };
    await runExecCall({ ...deps, shell }, { command: 'cat notes.md', attribution, actionAccess });
    expect(seen).toBe(actionAccess);
  });

  test('a save the queue cannot admit answers brain-busy and applies nothing', async () => {
    let commits = 0;
    let shellRuns = 0;
    const deps = testExecDeps();
    const queue = new ExecQueue(0);
    const holder = held(queue);
    const result = await runExecCall(
      {
        ...deps,
        queue,
        shell: (input) => {
          shellRuns += 1;
          return runBrainCommand(input);
        },
        commit: {
          ...deps.commit,
          runExecCommit: async () => {
            commits += 1;
            throw new Error('the refused save must not commit');
          },
        },
      },
      { command: 'echo changed > notes.md', attribution },
    );
    expect(result).toMatchObject({
      kind: 'busy',
      error: { code: 'brain-busy', retryable: true },
    });
    expect(result.kind === 'busy' && result.error.message).toMatch(/Nothing was applied/);
    expect(shellRuns).toBe(1);
    expect(commits).toBe(0);
    holder.release();
    await holder.done;
  });

  test('the exec trace names where the command ran, on main and on a runner', async () => {
    const { tracing, records } = recordingOperations();
    const deps = testExecDeps();
    await withOperationTracing(tracing, async () => {
      await runExecCall(deps, { command: 'cat notes.md', attribution });
      await runExecCall(
        { ...deps, shell: (input) => runBrainCommand(input) },
        { command: 'cat notes.md', attribution },
      );
    });
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => record.attributes['ok.exec_placement']),
    ).toEqual(['main', 'runner']);
  });

  test('each runner exec draws its line matcher mode once, hands it to the shell and names it on its trace', async () => {
    const { tracing, records } = recordingOperations();
    const deps = testExecDeps();
    const draws = ['on', 'off', 'shadow'] as const;
    let drawn = 0;
    const seen: unknown[] = [];
    const shell: RemoteShell = Object.assign(
      async (input: Parameters<RemoteShell>[0], context: Parameters<RemoteShell>[1]) => {
        seen.push(context.lineMatcher);
        return runBrainCommand(input);
      },
      { drawLineMatcher: () => draws[drawn++] ?? 'off' },
    );
    await withOperationTracing(tracing, async () => {
      for (const _ of draws)
        await runExecCall({ ...deps, shell }, { command: 'cat notes.md', attribution });
    });
    expect(drawn).toBe(3);
    expect(seen).toEqual(['on', 'off', 'shadow']);
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => record.attributes['ok.exec_line_matcher']),
    ).toEqual(['on', 'off', 'shadow']);
  });

  test('an exec on main names its search command, no line matcher and the time its search budget counted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { tracing, records } = recordingOperations();
    const deps = testExecDeps(memoryStore({ 'notes.md': 'webhook\n'.repeat(8192) }));
    await withOperationTracing(tracing, async () => {
      await runExecCall(deps, { command: 'grep -c webhook notes.md', attribution });
      await runExecCall(deps, { command: 'cat notes.md', attribution });
    });
    expect(
      records.filter((record) => record.name === 'exec.call').map((record) => record.attributes),
    ).toMatchObject([
      {
        'ok.exec_placement': 'main',
        'ok.exec_search': 'grep',
        'ok.exec_line_matcher': 'off',
        'ok.exec_search_budget_ms': 39,
      },
      {
        'ok.exec_placement': 'main',
        'ok.exec_search': 'none',
        'ok.exec_line_matcher': 'off',
        'ok.exec_search_budget_ms': 0,
      },
    ]);
  });

  test('an exec on main says whether its searches had a literal to prefilter on', async () => {
    const { tracing, records } = recordingOperations();
    const deps = testExecDeps(memoryStore({ 'notes.md': 'webhook\nother\n' }));
    const commands = [
      'grep -c webhook notes.md | rg -c 1',
      "grep -c webhook notes.md; rg -v webhook notes.md; grep 'w.*k' notes.md",
      "rg 'w.*k' notes.md",
      'cat notes.md',
    ];
    await withOperationTracing(tracing, async () => {
      for (const command of commands) await runExecCall(deps, { command, attribution });
    });
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => record.attributes['ok.exec_search_literal']),
    ).toEqual(['all', 'some', 'none', undefined]);
  });

  test('a runner call main refused still names the runner on its exec trace', async () => {
    const { tracing, records } = recordingOperations();
    const denial = new Error('You no longer have access to this project.');
    await withOperationTracing(tracing, () =>
      runExecCall(
        {
          ...testExecDeps(),
          shell: async () => {
            throw denial;
          },
        },
        { command: 'cat notes.md', attribution },
      ).catch(() => undefined),
    );
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => record.attributes['ok.exec_placement']),
    ).toEqual(['runner']);
  });

  test('a main exec that throws still names main on its exec trace', async () => {
    const { tracing, records } = recordingOperations();
    const deps = testExecDeps();
    vi.spyOn(deps.queue, 'enter').mockRejectedValue(new Error('The project store closed.'));
    await withOperationTracing(tracing, () =>
      runExecCall(deps, { command: 'cat notes.md', attribution }).catch(() => undefined),
    );
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => record.attributes['ok.exec_placement']),
    ).toEqual(['main']);
  });

  test('the exec trace counts why a runner call answered busy', async () => {
    const { tracing, records } = recordingOperations();
    const deps = testExecDeps();
    await withOperationTracing(tracing, async () => {
      for (const reason of [undefined, 'read-service', 'reader-retiring', 'unavailable'] as const)
        await runExecCall(
          {
            ...deps,
            shell: async () => {
              throw new RemoteShellBusyError(reason);
            },
          },
          { command: 'cat notes.md', attribution },
        );
    });
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => [record.attributes['ok.outcome'], record.attributes['ok.busy_reason']]),
    ).toEqual([
      ['busy', 'runners'],
      ['busy', 'read-service'],
      ['busy', 'reader-retiring'],
      ['busy', 'unavailable'],
    ]);
  });
});

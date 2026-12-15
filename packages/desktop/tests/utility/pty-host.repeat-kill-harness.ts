import { chmodSync, existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SpawnPty } from '../../src/utility/pty-host.ts';
import { buildInputReadyProbe } from '../smoke/_helpers/terminal-smoke-shell.ts';
import {
  createHarnessReadinessAfterCompletion,
  createHarnessReadinessObserver,
  createPtyHostProbe,
  harnessTimeouts,
  waitForHarnessExit,
} from '../support/pty-readiness.test-helper.ts';

const require = createRequire(import.meta.url);
const pkgDir = dirname(dirname(require.resolve('node-pty')));
const spawnHelper = join(
  pkgDir,
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'spawn-helper',
);
if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755);
const { spawn } = require('node-pty') as { spawn: SpawnPty };

const deadlineAt = performance.now() + harnessTimeouts(process.platform).budgetMs;

async function main(): Promise<void> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pty-repeat-kill-')));
  const host = createPtyHostProbe({ spawn, env: { ...process.env } });
  try {
    const witness = host.streamOf('witness');
    host.send({ type: 'create', ptyId: 'witness', cwd, cols: 80, rows: 24 });
    const before = buildInputReadyProbe();
    await createHarnessReadinessObserver(witness, deadlineAt, deadlineAt).waitForEvaluatedInput(
      (data) => host.send({ type: 'input', ptyId: 'witness', data }),
      { input: `${before.command}\r`, marker: before.marker },
      'witness shell answers before the repeated kill',
    );

    const killed = host.streamOf('killed');
    host.send({ type: 'create', ptyId: 'killed', cwd, cols: 80, rows: 24 });
    const firstOutput = await createHarnessReadinessObserver(
      killed,
      deadlineAt,
      deadlineAt,
    ).waitForCompletion(() => killed.read().length > 0, 'first output of the shell to kill');
    host.send({ type: 'kill', ptyId: 'killed' });
    host.send({ type: 'kill', ptyId: 'killed' });
    const exited = await waitForHarnessExit(
      killed,
      () => host.exitOf('killed'),
      'exit after a repeated kill',
      { after: firstOutput, initialDeadlineAt: deadlineAt, reportDeadlineAt: deadlineAt },
    );

    const after = buildInputReadyProbe();
    await createHarnessReadinessAfterCompletion(witness, {
      after: exited,
      initialDeadlineAt: deadlineAt,
      reportDeadlineAt: deadlineAt,
    }).waitForEvaluatedInput(
      (data) => host.send({ type: 'input', ptyId: 'witness', data }),
      { input: `${after.command}\r`, marker: after.marker },
      'witness shell still answers after the repeated kill',
    );
    console.log('REPEAT_KILL_RESULT ok');
  } finally {
    host.killActive();
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(`REPEAT_KILL_RESULT fail :: ${(error as Error).message}`);
    process.exit(1);
  },
);

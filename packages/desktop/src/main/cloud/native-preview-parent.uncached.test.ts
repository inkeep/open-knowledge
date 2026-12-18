import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { workspaceSlidevToolchain } from './slidev-toolchain.test-helper.ts';

test('the real compiler exits when its held parent IPC channel disconnects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-slidev-parent-test-'));
  const entry = join(root, 'deck.md');
  await writeFile(entry, '---\nslides: true\ntheme: default\n---\n# Parent lifetime\n');
  await writeFile(join(root, 'package.json'), '{"type":"module","private":true}');
  const toolchain = await workspaceSlidevToolchain().resolve();
  if (!toolchain) throw new Error('The workspace Slidev toolchain did not resolve');
  const child = spawn(
    process.execPath,
    [toolchain.runnerScript, entry, '--payload', toolchain.payloadRoot, '--port', '0'],
    {
      cwd: root,
      env: { PATH: process.env.PATH, NODE_ENV: 'test', OK_SLIDEV_COMPILER_TOKEN: '0'.repeat(64) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  child.stdout?.resume();
  let output = '';
  child.stderr?.on('data', (data: Buffer) => {
    output = `${output}${data}`.slice(-2000);
  });
  const exited = once(child, 'exit');
  const messages: unknown[] = [];
  const listening = new Promise<void>((resolve) =>
    child.on('message', (message: { type?: unknown }) => {
      messages.push(message);
      if (message.type === 'ok-slidev-listening/1') resolve();
    }),
  );
  try {
    await Promise.race([
      listening,
      once(child, 'exit', { signal: AbortSignal.timeout(20_000) }).then(() => {
        throw new Error(`Compiler exited before listening: ${output}`);
      }),
    ]);
    expect(messages).toEqual([
      {
        type: 'ok-slidev-checked/1',
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        refusal: null,
      },
      { type: 'ok-slidev-listening/1', port: expect.any(Number) },
    ]);
    const disconnectedExit = once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
    child.disconnect();
    expect(await disconnectedExit).toEqual([0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

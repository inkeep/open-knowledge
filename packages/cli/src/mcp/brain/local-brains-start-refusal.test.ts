import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStartErrorMarker } from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test } from 'vitest';
import { createHolderStop } from '../../background-host/children/brain-server-operation.ts';
import { createBrainSupervisor } from '../../background-host/children/supervisor.ts';
import { createLocalBrains } from './local-brains.ts';

async function callWhileServerRuns(serverScript: string) {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-start-refusal-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const id = 'c1345678-1234-4234-8234-123456789012';
  const descriptor = {
    kind: 'imported' as const,
    scope: 'this-device',
    alias: 'notes',
    projectId: id,
    directory,
    databasePath: join(directory, `${id}.sqlite`),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: directory,
  };
  let serverStarts = 0;
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'stable',
    runtimeVersion: 'test',
    protocolVersion: 1,
    readyTimeoutMs: 5_000,
    home: directory,
    authorityRegistryPath: join(directory, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, _args, options) => {
      serverStarts++;
      return spawn(file, ['-e', serverScript], options);
    },
  });
  onTestFinished(() => supervisor.close());
  const local = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [descriptor],
    startFolder: (brain) => supervisor.startFolder(brain),
  });
  onTestFinished(() => local.close());
  const [target] = await local.list();
  const result = await local.call(target, {
    tool: 'exec',
    readOnly: true,
    arguments: { command: 'pwd' },
    client: undefined,
    signal: new AbortController().signal,
  });
  const [content] = result.content;
  return {
    serverStarts,
    error: JSON.parse(content?.type === 'text' ? content.text : '{}').error,
  };
}

test('an agent call to a brain whose server refuses it for a named reason starts it once and is told an unchanged retry will not help', async () => {
  const marker = formatStartErrorMarker({
    kind: 'project-open-refused',
    message: 'Make sure your account can read the brain file, then open the folder again.',
  });
  const { serverStarts, error } = await callWhileServerRuns(
    `process.stderr.write(${JSON.stringify(marker)}); process.exit(1);`,
  );
  expect(serverStarts).toBe(1);
  expect(error).toEqual({
    code: 'brain-unavailable',
    message: expect.stringContaining('Make sure your account can read the brain file'),
    retryable: false,
  });
}, 30_000);

test('an agent call to a brain whose server exits without naming a reason still retries the start once and stays retryable', async () => {
  const { serverStarts, error } = await callWhileServerRuns('process.exit(1);');
  expect(serverStarts).toBe(2);
  expect(error).toMatchObject({ code: 'brain-unavailable', retryable: true });
}, 30_000);

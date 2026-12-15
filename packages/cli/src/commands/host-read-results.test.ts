import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
} from '@inkeep/openknowledge-core/server';
import { acquireProcessLock } from '@inkeep/openknowledge-server';
import { afterAll, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { brainCliSubprocesses } from '../brain/subprocess.test-helper.ts';

const tempDir = createTempDirFactory(afterAll);
const { runBrainCliProcess } = brainCliSubprocesses();
const canDenyRead = process.platform !== 'win32' && process.geteuid?.() !== 0;

function fixture() {
  const home = tempDir('ok-host-read-');
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const json = (...args: string[]) =>
    runBrainCliProcess(home, [...args, '--format', 'json'], {
      OPENKNOWLEDGE_CHANNEL: 'cloud',
      OK_NO_BACKGROUND_HOST: '0',
      OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
    });
  return { paths, json };
}

test('stop all succeeds with an absent process registry', async () => {
  const { json } = fixture();
  const result = await json('stop', 'all');
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ stopped: true, brains: [] });
});

test.runIf(canDenyRead).for(['entry', 'directory'] as const)(
  'stop all reports an unreadable registry %s',
  async (kind) => {
    const { paths, json } = fixture();
    ensurePrivateRunDir(paths);
    const entry = join(paths.runDir, 'process-42.json');
    writeFileSync(entry, '{}', { mode: 0o600 });
    const directory = kind === 'directory';
    const affected = directory ? paths.runDir : entry;
    chmodSync(affected, directory ? 0o100 : 0o000);
    try {
      expect(directory ? () => readdirSync(affected) : () => readFileSync(affected)).toThrow(
        expect.objectContaining({ code: 'EACCES' }),
      );
      const result = await json('stop', 'all');
      expect(result.code, result.out).toBe(69);
      const report = JSON.parse(result.out);
      expect(report).not.toMatchObject({ stopped: true });
      expect(report.error.code).toBe('brains-stop-incomplete');
      expect(report.readIssues).toEqual([expect.stringContaining(affected)]);
      expect(report.readIssues[0]).toMatch(/EACCES|permission/i);
    } finally {
      chmodSync(affected, directory ? 0o700 : 0o600);
    }
  },
);

test('ps reports no host when its discovery record is absent', async () => {
  const { json } = fixture();
  const result = await json('ps');
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    running: false,
    leftovers: [],
    leftoversScan: 'complete',
  });
});

test.for([
  { mode: 'plain', args: [] },
  { mode: 'verbose', args: ['--verbose'] },
])('ps in $mode mode names a malformed registry entry it could not scan', async ({ args }) => {
  const { paths, json } = fixture();
  ensurePrivateRunDir(paths);
  const entry = join(paths.runDir, 'process-3.json');
  writeFileSync(entry, 'not json', { mode: 0o600 });
  const result = await json('ps', ...args);
  expect(result.code, result.err).toBe(0);
  const report = JSON.parse(result.out);
  expect(report).toMatchObject({ running: false, leftovers: [] });
  expect(report.leftoversScan).toEqual({ undetermined: expect.stringContaining(entry) });
});

test('ps reports no host while a live host has not yet published its address', async () => {
  const { paths, json } = fixture();
  ensurePrivateRunDir(paths);
  const lock = acquireProcessLock({
    lockName: 'gateway',
    lockDir: paths.runDir,
    metadata: {
      port: 0,
      worktreeRoot: paths.stateRoot,
      host: 'cli',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
    },
  });
  try {
    expect(JSON.parse(readFileSync(paths.discoveryPath, 'utf8'))).toMatchObject({
      pid: process.pid,
      port: 0,
    });
    const result = await json('ps');
    expect(result.code, result.out).toBe(0);
    const report = JSON.parse(result.out);
    expect(report).not.toHaveProperty('error');
    expect(report).toMatchObject({ running: false });
  } finally {
    lock.release();
  }
});

test.for([{ url: null }, { url: 'http://127.0.0.1:4000' }])(
  'ps reports a port-zero discovery record that carries url $url',
  async ({ url }) => {
    const { paths, json } = fixture();
    ensurePrivateRunDir(paths);
    const lock = acquireProcessLock({
      lockName: 'gateway',
      lockDir: paths.runDir,
      metadata: {
        port: 0,
        worktreeRoot: paths.stateRoot,
        host: 'cli',
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      },
    });
    try {
      const record = JSON.parse(readFileSync(paths.discoveryPath, 'utf8'));
      expect(record).toMatchObject({ pid: process.pid, port: 0 });
      expect(record).not.toHaveProperty('url');
      writeFileSync(paths.discoveryPath, JSON.stringify({ ...record, url }), { mode: 0o600 });
      expect(JSON.parse(readFileSync(paths.discoveryPath, 'utf8'))).toHaveProperty('url', url);
      const result = await json('ps');
      expect(result.code, result.out).toBe(69);
      const { error } = JSON.parse(result.out);
      expect(error.code).toBe('discovery-unreadable');
      expect(error.message).toContain(paths.discoveryPath);
    } finally {
      lock.release();
    }
  },
);

test('ps reports a malformed discovery record', async () => {
  const { paths, json } = fixture();
  ensurePrivateRunDir(paths);
  writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
  const result = await json('ps');
  expect(result.code, result.out).toBe(69);
  const { error } = JSON.parse(result.out);
  expect(error.code).toBe('discovery-unreadable');
  expect(error.message).toContain(paths.discoveryPath);
  expect(error.message).toMatch(
    /malformed|invalid|corrupt|pars(?:e|ing)|syntax|unexpected (?:token|end)/i,
  );
});

test.runIf(canDenyRead)('ps reports an unreadable discovery record', async () => {
  const { paths, json } = fixture();
  ensurePrivateRunDir(paths);
  writeFileSync(paths.discoveryPath, '{}', { mode: 0o000 });
  expect(() => readFileSync(paths.discoveryPath)).toThrow(
    expect.objectContaining({ code: 'EACCES' }),
  );
  const result = await json('ps');
  expect(result.code, result.out).toBe(69);
  const { error } = JSON.parse(result.out);
  expect(error.code).toBe('discovery-unreadable');
  expect(error.message).toContain(paths.discoveryPath);
  expect(error.message).toMatch(
    /unreadable|not readable|permission denied|EACCES|EPERM|(?:cannot|could not|couldn't|failed to) read/i,
  );
});

test('stop all names a malformed registry entry without printing its contents', async () => {
  const { paths, json } = fixture();
  ensurePrivateRunDir(paths);
  const filename = 'process-73.json';
  const body = 'samplebody';
  writeFileSync(join(paths.runDir, filename), body, { mode: 0o600 });
  const result = await json('stop', 'all');
  expect.soft(result.code).toBe(69);
  const report = JSON.parse(result.out);
  expect.soft(report.error.code).toBe('brains-stop-incomplete');
  expect.soft(report.readIssues).toEqual([expect.stringContaining(join(paths.runDir, filename))]);
  expect(result.out + result.err).not.toContain(body);
});

test('ps names a discovery file with invalid fields without printing its contents', async () => {
  const { paths, json } = fixture();
  ensurePrivateRunDir(paths);
  const field = 'samplefield';
  writeFileSync(paths.discoveryPath, JSON.stringify({ host: field }), { mode: 0o600 });
  const result = await json('ps');
  expect.soft(result.code).toBe(69);
  const { error } = JSON.parse(result.out);
  expect.soft(error.code).toBe('discovery-unreadable');
  expect.soft(error.message).toContain(paths.discoveryPath);
  expect(result.out + result.err).not.toContain(field);
});

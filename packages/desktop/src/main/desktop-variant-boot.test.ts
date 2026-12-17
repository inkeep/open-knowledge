import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  DESKTOP_PRODUCTS,
  INSTALLED_DESKTOP_PRODUCT_NAMES,
  type InstalledDesktopProductName,
} from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { VariantBootObservation } from './desktop-variant-boot.test-helper.ts';

const helperModule = new URL('./desktop-variant-boot.test-helper.ts', import.meta.url).href;

describe('packaged desktop variant main-process bootstrap', () => {
  let compileCache = '';
  const preloadLifetime = new AbortController();
  const preloadCloses: Promise<void>[] = [];

  const bootEnv = (home: string) => ({
    HOME: home,
    USERPROFILE: home,
    NODE_ENV: 'production',
    OPENKNOWLEDGE_LOG_LEVEL: 'error',
    NODE_COMPILE_CACHE: compileCache,
  });

  beforeAll(() => {
    compileCache = mkdtempSync(join(tmpdir(), 'ok-variant-boot-compile-cache-'));
  });

  function warm(...imports: string[]) {
    const execution = promisify(execFile)(
      process.execPath,
      ['--conditions=development', ...imports.flatMap((id) => ['--import', id]), '-e', ''],
      {
        cwd: import.meta.dirname,
        env: bootEnv(compileCache),
        signal: preloadLifetime.signal,
      },
    );
    preloadCloses.push(new Promise((resolve) => execution.child.once('close', () => resolve())));
    return execution;
  }

  beforeAll(() => {
    return warm('@inkeep/openknowledge-core', 'typescript');
  });

  beforeAll(() => {
    return warm('./background/client/app-host.ts', './ipc-handlers.ts');
  });

  afterAll(async () => {
    preloadLifetime.abort();
    await Promise.all(preloadCloses);
    rmSync(compileCache, { recursive: true, force: true });
  });

  test.for(INSTALLED_DESKTOP_PRODUCT_NAMES)(
    '%s starts its background host and installs shell windows and landing without crashing',
    async (variant: InstalledDesktopProductName, { signal, onTestFailed, onTestFinished }) => {
      const home = mkdtempSync(join(tmpdir(), `ok-variant-boot-${variant}-`));
      const lifetime = new AbortController();
      let stdout = '';
      let stderr = '';
      let spawnError: Error | null = null;
      let exitInfo: { code: number | null; terminationSignal: NodeJS.Signals | null } | null = null;
      let joined: Promise<{
        code: number | null;
        terminationSignal: NodeJS.Signals | null;
        spawnError: Error | null;
      }> = Promise.resolve({ code: null, terminationSignal: null, spawnError: null });

      onTestFailed(() => {
        console.error(
          `[desktop-variant-boot] variant=${variant} exit=${JSON.stringify(exitInfo)} spawnError=${spawnError ? spawnError.message : 'none'}\nstdout=${stdout}\nstderr=${stderr}`,
        );
      });
      onTestFinished(async () => {
        lifetime.abort();
        await joined;
        rmSync(home, { recursive: true, force: true });
      });

      const program = `
        const { runDesktopVariantBoot } = await import(${JSON.stringify(helperModule)});
        const observation = await runDesktopVariantBoot(${JSON.stringify(variant)}, process.env.HOME);
        process.stdout.write(JSON.stringify(observation), () => process.exit(0));
      `;

      const child = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', program],
        {
          cwd: home,
          env: bootEnv(home),
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: AbortSignal.any([signal, lifetime.signal]),
          killSignal: 'SIGKILL',
        },
      );

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        spawnError = error;
      });

      joined = new Promise((resolve) => {
        child.once('close', (code, terminationSignal) => {
          exitInfo = { code, terminationSignal };
          resolve({ code, terminationSignal, spawnError });
        });
      });

      expect(await joined, `variant=${variant}\nstderr:\n${stderr}\nstdout:\n${stdout}`).toEqual({
        code: 0,
        terminationSignal: null,
        spawnError: null,
      });

      const observation = JSON.parse(stdout) as VariantBootObservation;
      expect(observation).toEqual({
        variant,
        agentHostCreated: true,
        personalSettingsHasDeviceAuthority: true,
        backgroundHostChannel: variant,
        receiveIconQuitsCalled: true,
        protocolScheme: DESKTOP_PRODUCTS[variant].protocolScheme,
        protocolCloudProjects: true,
        shellWindowMainInstalled: true,
        landingInstalled: true,
      });
    },
    30_000,
  );
});

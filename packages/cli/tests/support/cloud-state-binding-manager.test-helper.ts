import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

declare global {
  var __cloudModeProcessBoundary:
    | Pick<typeof import('node:child_process'), 'execFile' | 'fork'>
    | undefined;
}

const subtree = new URL('../../../../', import.meta.url);
const brainId = '00000000-0000-4000-8000-000000000001';
const brainUrl = `https://cloud.example/projects/${brainId}`;
function folderOf(home: string) {
  const brains = join(home, 'projects');
  mkdirSync(join(brains, 'project'), { recursive: true, mode: 0o700 });
  const linkedBrains = join(home, 'linked-projects');
  symlinkSync(brains, linkedBrains, 'dir');
  return join(linkedBrains, 'project');
}

export async function runBindingManagerCreator(home: string) {
  assert.equal(existsSync(join(home, '.openknowledge-cloud')), false);
  const childProcess = await import('node:child_process');
  const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
  const { DESKTOP_PRODUCTS } = await import('../../../core/src/constants/product.ts');
  const { backgroundHostPaths } = await import('../../../core/src/background-host/paths.ts');
  const url = new URL('packages/cli/src/background-host/sync/sync.ts', subtree).href;
  let forkAttempted = false;
  globalThis.__cloudModeProcessBoundary = {
    execFile: childProcess.execFile,
    fork() {
      forkAttempted = true;
      throw Object.assign(new Error('Fixture has no folder-host executable'), { code: 'ENOENT' });
    },
  };
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === url && specifier === 'node:child_process'
        ? { url: 'cloud-mode-process-boundary:', shortCircuit: true }
        : next(specifier, context);
    },
    load(target, context, next) {
      if (target !== 'cloud-mode-process-boundary:') return next(target, context);
      return {
        format: 'module',
        source: 'export const { execFile, fork } = globalThis.__cloudModeProcessBoundary;',
        shortCircuit: true,
      };
    },
  });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://cloud.example');
    assert.ok(url.pathname.endsWith('/files'));
    return Response.json({ items: [], nextCursor: null, folderRevision: null });
  };
  let running:
    | ReturnType<typeof import('../../src/background-host/sync/sync.ts').startHostSync>
    | undefined;
  try {
    const producer = await import('../../src/background-host/sync/sync.ts');
    running = producer.startHostSync({
      paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home),
      cliEntry: fileURLToPath(new URL('packages/cli/src/cli.ts', subtree)),
      logFd: 'ignore',
      log() {},
      credentials: {
        apiOrigin: () => 'https://cloud.example',
        currentCredential: () => ({
          mode: 'bearer',
          accessToken: 'synthetic',
          expiresAt: 4102444800000,
        }),
        currentPrincipal: () => 'test-principal',
        onAuthState: () => () => {},
        ensure: async () => {},
        close() {},
        refreshFailed: () => false,
        rejected() {},
        brainDeleted() {},
        onBrainDeleted: () => () => {},
      },
      appConnection: () => undefined,
      publish() {},
    });
    await running.start();
    const folder = folderOf(home);
    const canonicalFolder = realpathSync(folder);
    assert.notEqual(folder, canonicalFolder);
    assert.equal(existsSync(join(home, '.openknowledge-cloud')), false);
    const result = await running.manager.bind(brainUrl, 'Cloud project', folder);
    assert.deepEqual(result, {
      ok: false,
      reason: 'not-started',
      folder: canonicalFolder,
      message: 'Fixture has no folder-host executable',
    });
    assert.equal(forkAttempted, true);
    assert.equal(existsSync(bindingStateDir(brainUrl, canonicalFolder)), true);
  } finally {
    await running?.close();
    globalThis.fetch = previousFetch;
    hook.deregister();
    delete globalThis.__cloudModeProcessBoundary;
  }
}

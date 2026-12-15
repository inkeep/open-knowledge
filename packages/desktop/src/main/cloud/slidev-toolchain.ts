import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLogger } from '../desktop-logger.ts';
import { errnoCode } from '../errno-code.ts';
import type { SlidevPlugin, SlidevPluginManifest } from './slidev-plugin.ts';

export interface SlidevToolchainLocation {
  readonly id: string;
  readonly payloadRoot: string;
  readonly runnerScript: string;
}

export interface SlidevToolchainResolver {
  resolve(): Promise<SlidevToolchainLocation | null>;
  suspect(location: SlidevToolchainLocation): void;
}

const WORKSPACE_MANIFEST = '@inkeep/openknowledge-slidev-toolchain/package.json';
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'MODULE_NOT_FOUND']);
const log = getLogger('cloud-slidev-toolchain');

function absent(error: unknown): boolean {
  return ABSENT.has(errnoCode(error) ?? '');
}

function workspaceLocation(): SlidevToolchainLocation | null {
  let manifest: string;
  try {
    manifest = createRequire(import.meta.url).resolve(WORKSPACE_MANIFEST);
  } catch (error) {
    if (!absent(error)) throw error;
    log.warn(
      {
        event: 'cloud.slides.toolchain.unresolved',
        id: 'workspace',
        missing: WORKSPACE_MANIFEST,
      },
      'Slidev toolchain workspace package is not installed',
    );
    return null;
  }
  const payloadRoot = dirname(manifest);
  return {
    id: 'workspace',
    payloadRoot,
    runnerScript: join(payloadRoot, 'runner', 'native-preview.mjs'),
  };
}

async function missingFile(location: SlidevToolchainLocation): Promise<string | undefined> {
  for (const file of [join(location.payloadRoot, 'payload.mjs'), location.runnerScript]) {
    try {
      await access(file);
    } catch (error) {
      if (absent(error)) return file;
      throw error;
    }
  }
  return undefined;
}

async function present(location: SlidevToolchainLocation): Promise<SlidevToolchainLocation | null> {
  const missing = await missingFile(location);
  if (missing === undefined) return location;
  log.warn(
    {
      event: 'cloud.slides.toolchain.unresolved',
      id: location.id,
      payloadRoot: location.payloadRoot,
      runnerScript: location.runnerScript,
      missing,
    },
    'Slidev toolchain location is missing a file',
  );
  return null;
}

export function slidevPluginToolchain(options: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly plugin: Pick<SlidevPlugin, 'payloadRoot' | 'suspect'>;
}): SlidevToolchainResolver {
  return {
    async resolve() {
      const payloadRoot = await options.plugin.payloadRoot();
      if (options.isPackaged)
        return present({
          id: 'plugin',
          payloadRoot,
          runnerScript: join(options.resourcesPath, 'slidev-runner', 'native-preview.mjs'),
        });
      const workspace = workspaceLocation();
      if (!workspace) return null;
      const installed = { ...workspace, id: 'plugin', payloadRoot };
      return (await missingFile(installed)) === undefined ? installed : present(workspace);
    },
    suspect(location) {
      if (location.id !== 'plugin') return;
      void options.plugin.suspect().catch((err: unknown) => {
        log.warn(
          { event: 'cloud.slides.toolchain.suspect-failed', err },
          'Could not check the Slidev plugin after a compiler exited early',
        );
      });
    },
  };
}

export function slidevPluginFiles(options: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly mainDir: string;
}): { readonly manifest: SlidevPluginManifest; readonly verifyScript: string } {
  if (options.isPackaged) {
    const plugin = join(options.resourcesPath, 'slidev-plugin');
    return {
      manifest: {
        packageJson: join(plugin, 'package.json'),
        lockfile: join(plugin, 'package-lock.json'),
        payload: join(plugin, 'payload.mjs'),
      },
      verifyScript: join(options.resourcesPath, 'slidev-runner', 'verify.mjs'),
    };
  }
  const workspace = join(options.mainDir, '..', '..', '..', 'slidev-toolchain');
  return {
    manifest: {
      packageJson: join(workspace, 'plugin', 'package.json'),
      lockfile: join(workspace, 'plugin', 'package-lock.json'),
      payload: join(workspace, 'payload.mjs'),
    },
    verifyScript: join(workspace, 'runner', 'verify.mjs'),
  };
}

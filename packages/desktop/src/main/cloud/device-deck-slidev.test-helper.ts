import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type {
  LocalSlidePreviewResult,
  SlidePreviewCommand,
  SlidePreviewSource,
} from '@inkeep/openknowledge-core/slides-preview';
import { expect, onTestFinished, vi } from 'vitest';
import { type AppWindowId, createAppWindowRegistry } from '../app-windows/registry.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import type { DeviceBrain } from './device-brain.test-helper.ts';
import { LocalCloudSlides, type SlideDeckBrain } from './local-slides.ts';
import { createLocalSlidevStarter } from './local-slidev-starter.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';
import { createCloudSlidesDispatch } from './slides-dispatch.ts';
import {
  createSlidevPlugin,
  installForSender,
  type RunCommand,
  runCommand,
  type SlidevInstallRefusal,
} from './slidev-plugin.ts';
import {
  type SlidevToolchainLocation,
  slidevPluginFiles,
  slidevPluginToolchain,
} from './slidev-toolchain.ts';

const TOOLCHAIN = resolve(import.meta.dirname, '../../../../slidev-toolchain');
const CLOUD: Extract<SlideDeckBrain, { readonly host: 'cloud' }> = {
  host: 'cloud',
  origin: 'https://cloud.example.test',
  projectUrl: 'https://cloud.example.test/projects/project',
  projectId: '0b6f2f4e-8c7d-4f4a-9a43-3a3b9c2b1d10',
  projectName: 'Project',
  issuer: 'https://accounts.example.test',
};

async function offlineRegistryInstall(tree: string): Promise<void> {
  const modules = join(tree, 'node_modules');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(modules);
  for (const name of ['@slidev', 'floating-vue'])
    await symlink(join(TOOLCHAIN, 'node_modules', name), join(modules, name), linkType);
  const cli = await realpath(join(TOOLCHAIN, 'node_modules', '@slidev', 'cli', 'package.json'));
  const esbuild = dirname(createRequire(cli).resolve('esbuild/package.json'));
  await symlink(esbuild, join(modules, 'esbuild'), linkType);
}

interface RegistryInstall {
  readonly runtimeBinDir: string;
  readonly deadlineMs: number;
}

export async function managedSlidevShell(brain: DeviceBrain, registry?: RegistryInstall) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-device-slidev-')));
  const runtimeBin = registry?.runtimeBinDir ?? join(home, 'managed-runtime', 'bin');
  const registryInstalls: (readonly string[])[] = [];
  const run: RunCommand = async (file, args, options) => {
    if (registry === undefined && file === join(runtimeBin, 'node') && args[1] === 'ci') {
      registryInstalls.push(args);
      await offlineRegistryInstall(options.cwd);
      return { exitCode: 0, signal: null, stderr: '' };
    }
    return runCommand(file, args, options);
  };
  const files = slidevPluginFiles({
    isPackaged: false,
    resourcesPath: '',
    mainDir: resolve(import.meta.dirname, '../../../out/main'),
  });
  const pluginRoot = join(home, 'plugins', 'slidev');
  const plugin = createSlidevPlugin({
    manifest: files.manifest,
    root: pluginRoot,
    verifier: { executable: process.execPath, script: files.verifyScript },
    runtimeSupported: () => true,
    ensureRuntime: async () => ({ binDir: runtimeBin }),
    runtimeDownloadMB: async () => 0,
    ...(registry === undefined ? {} : { installDeadlineMs: registry.deadlineMs }),
    run,
  });
  const resolver = slidevPluginToolchain({ isPackaged: false, resourcesPath: '', plugin });
  const compilers: SlidevToolchainLocation[] = [];
  const starter = createLocalSlidevStarter({
    toolchain: {
      resolve: async () => {
        const location = await resolver.resolve();
        if (location) compilers.push(location);
        return location;
      },
      suspect: (location) => resolver.suspect(location),
    },
    isPackaged: false,
    nodeExecutable: process.execPath,
  });
  const cloudDecks = new Map<
    string,
    {
      readonly name: string;
      readonly content: string;
      readonly assets: SlidePreviewSource['assets'];
    }
  >();
  const slides = new LocalCloudSlides({
    workspaceRoot: () => join(home, 'cloud-slides'),
    account: (brainUrl) => (brainUrl === CLOUD.projectUrl ? 'account-a' : null),
    deviceOrigin: (device) => (device.brainId === brain.brainId ? brain.origin : null),
    deviceUnreachable: () => undefined,
    endpoint: async (url) => {
      const requested = url.pathname.match(
        /^\/v1\/brains\/([^/]+)\/documents\/([^/]+)\/slide-source$/,
      );
      const deck =
        requested?.[1] === encodeURIComponent(CLOUD.projectId) && requested[2] !== undefined
          ? cloudDecks.get(decodeURIComponent(requested[2]))
          : undefined;
      if (deck === undefined) return new Response(null, { status: 404 });
      return Response.json({
        subject: 'alice',
        source: {
          projectId: CLOUD.projectId,
          docId: '6d1c6e0a-3f3e-4a55-8d2b-0e9b8e3c4a21',
          epoch: 'cloud-epoch',
          seq: 0,
          name: deck.name,
          content: deck.content,
          assets: deck.assets,
        },
      });
    },
    start: starter,
  });
  onTestFinished(async () => {
    plugin.stop();
    try {
      await slides.close();
      await vi.waitFor(
        async () => expect(await plugin.status()).not.toEqual({ state: 'installing' }),
        { timeout: 10_000, interval: 100 },
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  const windows = createAppWindowRegistry();
  const states = createShellWindowStates();
  const identity = { host: 'device', brainId: brain.brainId } as const;
  const noteBrains = new Map<AppWindowId, typeof identity>();
  const shown = createShownCloudWindows({
    windowByContents: windows.registry.byWebContents,
    view: (id) => states.window(id)?.view,
    showing: states.showing,
    noteBrain: (id) => noteBrains.get(id),
  });
  const dispatch = createCloudSlidesDispatch({
    shown: shown.shown,
    account: () => null,
    onReport: states.onChange,
    preview: slides,
    open: async () => {
      throw new Error('Presentation windows are outside this rig');
    },
  });
  const refusals: SlidevInstallRefusal[] = [];
  let nextId = 10;
  const open = (kind: OkDesktopWindowKind, view: WindowView | null) => {
    const id = nextId++;
    const sender = Object.assign(new EventEmitter(), {
      id: id + 1000,
      mainFrame: { frameTreeNodeId: 1 },
      isDestroyed: () => false,
      getURL: () => `${APP_SHELL_ORIGIN}/`,
      send: () => {},
    });
    const window = windows.add({ id, webContents: sender, isDestroyed: () => false }, kind, null);
    if (view !== null) states.report(window.id, { view, toasts: null });
    if (kind === 'note') noteBrains.set(window.id, identity);
    const main = { sender, senderFrame: sender.mainFrame };
    const preview = async (command: SlidePreviewCommand) => {
      const answer = await dispatch(main, { kind: 'preview', command });
      if (answer.kind !== 'preview') throw new Error('Expected a preview answer');
      return answer.result;
    };
    const installSlidev = () =>
      installForSender(
        { webContentsId: sender.id, isMainFrame: true },
        {
          plugin,
          windowByContents: windows.registry.byWebContents,
          noteBrain: (windowId) => noteBrains.get(windowId),
          refused: (reason) => refusals.push(reason),
        },
      );
    return { preview, installSlidev };
  };
  const cloudPreview = (
    command: SlidePreviewCommand,
    name: string,
    content: string,
    assets: SlidePreviewSource['assets'] = [],
  ) => {
    if (command.operation === 'open') cloudDecks.set(command.documentId, { name, content, assets });
    return slides.request(CLOUD, command, 'renderer:cloud');
  };
  const editCloudDeck = (documentId: string, content: string) => {
    const deck = cloudDecks.get(documentId);
    if (!deck) throw new Error(`No Cloud deck ${documentId} was opened`);
    cloudDecks.set(documentId, { ...deck, content });
  };
  const shows = { kind: 'brain', brain: identity, name: 'Notes' } as const;
  return {
    plugin,
    pluginRoot,
    registryInstalls,
    refusals,
    compilers,
    open,
    shows,
    cloudPreview,
    editCloudDeck,
  };
}

export function sessionUrl(result: LocalSlidePreviewResult): URL {
  if (!result.ok || result.kind !== 'session')
    throw new Error(`Expected a preview session, got ${JSON.stringify(result)}`);
  return new URL(result.session.previewUrl);
}

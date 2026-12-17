import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { accountTokenOrThrow } from '@inkeep/openknowledge-core/cloud-auth';
import type {
  CloudFolderBindResult,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudOpenResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { localStateRootFor } from '@inkeep/openknowledge-core/server';
import { retireLocalServer } from '@inkeep/openknowledge-server';
import type { DesktopLogger } from '../../desktop-logger.ts';
import type { FrontDoorAuth } from '../front-door-auth.ts';
import { getConvertApiToken } from './api-token.ts';
import {
  type CloudConvertCoordinator,
  type CloudConvertCoordinatorDeps,
  type ConvertWindowBrain,
  createCloudConvertCoordinator,
} from './coordinator.ts';
import { type ConvertHostProcess, createConvertHostClient } from './host-client.ts';
import { type ConversionJournal, createConversionJournal } from './journal.ts';

type LocalWindowInfo = Pick<ConvertWindowBrain, 'projectPath' | 'brainId'>;

export interface DesktopConvertInput {
  readonly logger: DesktopLogger;
  readonly frontDoor: FrontDoorAuth;
  readonly cloudOrigin: () => string | undefined;
  readonly localWindow: (webContentsId: number) => LocalWindowInfo | null;
  readonly readServerLock: (
    lockDir: string,
  ) => { readonly port: number; readonly url?: string } | null;
  readonly boundFolders: () => readonly string[];
  readonly otherAppSyncing: CloudConvertCoordinatorDeps['otherAppSyncing'];
  readonly showRecoveredBrain: CloudConvertCoordinatorDeps['showRecoveredBrain'];
  readonly openCloudBrain: (
    brainUrl: string,
    movingWebContentsId: number,
  ) => Promise<CloudOpenResult>;
  readonly bindingTarget: (
    brainUrl: string,
    folder: string,
  ) => Promise<{
    readonly stateDir: string;
    readonly workspaceId: string;
    readonly folder: string;
  }>;
  readonly bindPrepared: (input: {
    readonly projectUrl: string;
    readonly projectName: string;
    readonly folder: string;
    readonly projectDir: string;
    readonly attemptId: string;
    readonly branches?: readonly CloudFolderBranchSelection[];
  }) => Promise<CloudFolderBindResult>;
  readonly branchProposal?: (folder: string) => Promise<CloudFolderBranchProposal | null>;
  readonly closeWindow: (webContentsId: number) => Promise<void>;
  readonly openLocalBrain: (
    brainPath: string,
    origin?: Pick<ConvertWindowBrain, 'windowId' | 'brainId'>,
  ) => Promise<void>;
  readonly forgetLocalRecent: (brainPath: string) => void;
  readonly userDataDir: string;
  readonly forkHost: () => ConvertHostProcess;
}

function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function writeAtomically(path: string, contents: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  renameSync(temporary, path);
}

export function createFileConversionJournal(path: string): ConversionJournal {
  return createConversionJournal({
    read() {
      try {
        return readFileSync(path, 'utf8');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
        throw error;
      }
    },
    write: (contents) => writeAtomically(path, contents),
  });
}

export function createDesktopConvertCoordinator(
  input: DesktopConvertInput,
): CloudConvertCoordinator {
  const knownWindows = new Map<number, ConvertWindowBrain>();

  function windowBrain(webContentsId: number): ConvertWindowBrain | null {
    const local = input.localWindow(webContentsId);
    if (local === null) return knownWindows.get(webContentsId) ?? null;
    const brainDir = resolve(local.projectPath);
    const resolved: ConvertWindowBrain = {
      windowId: webContentsId,
      ...local,
      lockDir: brainLockDir(brainDir, 'folder'),
      project: {
        kind: 'folder',
        projectDir: brainDir,
        contentDir: brainDir,
        name: brainDir.split(/[\\/]/).filter(Boolean).at(-1) ?? 'project',
      },
    };
    knownWindows.set(webContentsId, resolved);
    return resolved;
  }

  const journalPath = join(input.userDataDir, 'cloud-conversions.json');

  return createCloudConvertCoordinator({
    logger: input.logger,
    windowProject: windowBrain,
    holdLocalBrain: async ({ brainId, projectPath }) => {
      const { FolderLock } = await import('@inkeep/openknowledge-daemon');
      return FolderLock.holdBrainLifecycle({
        projectId: brainId,
        stateDir: localStateRootFor(projectPath, process.env),
      });
    },
    shownBrainPath: (webContentsId) => input.localWindow(webContentsId)?.projectPath ?? null,
    cloudOrigin: input.cloudOrigin,
    apiToken: async (origin, interactive) => {
      const token = accountTokenOrThrow(await input.frontDoor.apiToken(origin, { interactive }));
      return (
        token && {
          accessToken: token.accessToken,
          expiresAt: token.expiresAt,
          issuer: token.issuer,
        }
      );
    },
    apiTokenForProject: (brainUrl) =>
      getConvertApiToken({
        projectUrl: brainUrl,
        frontDoor: input.frontDoor,
      }),
    fetch: (url, init) => fetch(url, init),
    host: () =>
      createConvertHostClient({
        fork: input.forkHost,
        nativeBindingRoot: null,
        randomUUID,
      }),
    retire: (lockDir) =>
      retireLocalServer(lockDir, {
        readLock: input.readServerLock,
        readFile: readTextOrNull,
        removeFile: (path) => rmSync(path, { force: true }),
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        now: Date.now,
      }),
    boundFolders: input.boundFolders,
    otherAppSyncing: input.otherAppSyncing,
    realpath: (path) => realpathSync(path),
    showRecoveredBrain: input.showRecoveredBrain,
    openCloudBrain: input.openCloudBrain,
    bindingTarget: input.bindingTarget,
    bindPrepared: input.bindPrepared,
    ...(input.branchProposal === undefined ? {} : { branchProposal: input.branchProposal }),
    closeWindow: input.closeWindow,
    reopenLocalBrain: async (source, recipient) => {
      if (recipient === 'origin') knownWindows.delete(source.windowId);
      await input.openLocalBrain(source.projectPath, recipient === 'origin' ? source : undefined);
    },
    forgetLocalRecent: input.forgetLocalRecent,
    journal: createFileConversionJournal(journalPath),
    readBytes: async (path) => new Uint8Array(await readFile(path)),
    readText: (path) => readFile(path, 'utf8'),
    makeTempDir: () => mkdtemp(join(tmpdir(), 'ok-cloud-convert-')),
    removeDir: (path) => rm(path, { recursive: true, force: true }),
    pathExists: (path) => existsSync(path),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: Date.now,
    randomUUID,
  });
}

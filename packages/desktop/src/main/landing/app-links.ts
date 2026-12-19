import { basename, dirname, relative, sep } from 'node:path';
import {
  type DocumentPath,
  DocumentPathSchema,
  storedDocumentPath,
} from '@inkeep/openknowledge-core/document-path';
import {
  type BrainIdentity,
  type CloudServer,
  type DeviceBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { BrainDestination, WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import type { BrainFileExclusion } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import {
  canonicalizeForCompare,
  isRelativePathOutsideRoot,
  prepareSingleFileOpen,
  SingleFileNotAFileError,
  SingleFileNotFoundError,
  SingleFileNotMarkdownError,
  type SingleFileOpenPlan,
} from '@inkeep/openknowledge-server';
import type { CloudBrainIdentity } from '../cloud/local-render.ts';
import type { SyncedItemResolution } from '../cloud/synced-item-resolver.ts';
import { type AppLink, cloudBrainOfUrl, type ScreenSection } from '../url-scheme.ts';
import type { AccountStatus } from './account-relay.ts';
import type { BrainFileJudgement } from './brain-file-judge-process.ts';
import type { LandingOptions } from './landing.ts';
import { folderNotABrainTarget, folderUnreadableTarget } from './targets.ts';

type HandedFileRefusal = {
  readonly kind: 'refused';
  readonly reason: string;
  readonly cause: unknown;
};

export type HandedFile =
  | { readonly kind: 'file'; readonly file: string; readonly brainFolder: string | null }
  | HandedFileRefusal;

export function classifyHandedFile(path: string): HandedFile {
  let plan: SingleFileOpenPlan;
  try {
    plan = prepareSingleFileOpen(path);
  } catch (cause) {
    return {
      kind: 'refused',
      reason: cause instanceof Error ? cause.message : String(cause),
      cause,
    };
  }
  return {
    kind: 'file',
    file: canonicalizeForCompare(plan.canonicalFilePath),
    brainFolder: plan.mode === 'project' ? canonicalizeForCompare(plan.projectRoot) : null,
  };
}

export type LoneFileOpening =
  | { readonly kind: 'opened' }
  | { readonly kind: 'inside-brain-folder'; readonly folder: string };

export type LoneFilePlan =
  | { readonly kind: 'inside-brain-folder'; readonly folder: string }
  | {
      readonly kind: 'alone';
      readonly plan: Extract<SingleFileOpenPlan, { readonly mode: 'ephemeral' }>;
    };

export function planLoneFile(path: string): LoneFilePlan {
  const plan = prepareSingleFileOpen(path);
  return plan.mode === 'project'
    ? { kind: 'inside-brain-folder', folder: plan.projectRoot }
    : { kind: 'alone', plan };
}

export type MarkdownFileOpening =
  | { readonly kind: 'opened' }
  | {
      readonly kind: 'not-opened';
      readonly reason:
        | 'refused'
        | 'unregistered-brain-folder'
        | 'unreadable-brain-folder'
        | 'app-quitting'
        | 'failed';
    };

type HandedMarkdownFile = Extract<HandedFile, { readonly kind: 'file' }>;

type FileRouting =
  | { readonly kind: 'opened' }
  | { readonly kind: 'folder-not-a-brain'; readonly folder: string }
  | { readonly kind: 'folder-unreadable'; readonly folder: string }
  | { readonly kind: 'app-quitting' }
  | HandedFileRefusal;

type FileNotOpenedAlone = Exclude<FileRouting, { readonly kind: 'opened' }>;

type BrainFileCheck =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'left-out'; readonly by: BrainFileExclusion }
  | { readonly kind: 'app-quitting' };

export interface AppLinkDeps<Id> {
  readonly land: (target: WindowTarget, options?: LandingOptions<Id>) => void;
  readonly openNewWindow: () => void;
  readonly revealApp: () => void;
  readonly cloudServer: () => CloudServer | null;
  readonly refuseCloudLink: (server: CloudServer, configured: CloudServer | null) => void;
  readonly lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>;
  readonly startBrainByFolder: (window: Id, brain: DeviceBrainId, folder: string) => void;
  readonly signedIn: (server: CloudServer) => Promise<AccountStatus>;
  readonly locateSyncedDocument: (
    brainUrl: string,
    path: DocumentPath,
  ) => Promise<SyncedItemResolution>;
  readonly classifyFile: (path: string) => HandedFile;
  readonly judgeBrainFile: (brainFolder: string, file: string) => Promise<BrainFileJudgement>;
  readonly refuseFile: (path: string, reason: string, cause: unknown) => void;
  readonly openLoneFile: (file: string) => Promise<LoneFileOpening>;
  readonly openSettings: (section: ScreenSection | undefined) => void;
  readonly signInAgents: () => boolean;
  readonly reportBug: () => void | Promise<void>;
  readonly signIn: () => void | Promise<void>;
  readonly logger: { warn(record: Record<string, unknown>, message: string): void };
}

export interface AppLinkRouter {
  route(link: AppLink): Promise<void>;
  openMarkdownFile(path: string): Promise<MarkdownFileOpening>;
}

function underFolder(prefix: string, path: string): string {
  return prefix.length === 0 ? path : `${prefix}/${path}`;
}

function relativeName(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

function rebased(
  destination: BrainDestination | undefined,
  root: string,
  asked: string,
): BrainDestination | undefined {
  if (destination === undefined) return undefined;
  const prefix = relativeName(root, asked);
  switch (destination.kind) {
    case 'doc':
      return {
        ...destination,
        path: DocumentPathSchema.parse(underFolder(prefix, destination.path)),
      };
    case 'folder':
      return { ...destination, folder: underFolder(prefix, destination.folder) };
    case 'thread':
    case 'agent-session':
    case 'folder-sync':
      return destination;
  }
}

function brainTarget(
  brain: BrainIdentity,
  destination: BrainDestination | undefined,
): WindowTarget {
  return destination === undefined
    ? { kind: 'brain', brain }
    : { kind: 'brain', brain, destination };
}

function leftOutReason(brainFolder: string): string {
  return `The brain in ${brainFolder} leaves this file out, so OpenKnowledge cannot open it.`;
}

function alwaysSkippedReason(brainFolder: string): string {
  return `${leftOutReason(brainFolder)} OpenKnowledge's own rules skip this file or a folder it is in, and no Git ignore rule can bring it back.`;
}

function gitRuleReason(brainFolder: string): string {
  return `${leftOutReason(brainFolder)} A Git ignore rule matches this file or a folder it is in.`;
}

function gitRuleReasonWithRemedy(brainFolder: string): string {
  return `${gitRuleReason(brainFolder)} Remove that rule to open it.`;
}

function gitRuleReasonWithSyncWarning(brainFolder: string): string {
  return `${gitRuleReason(brainFolder)} This file is in a folder that syncs with a cloud brain, so removing that rule also makes folder sync send it to that brain.`;
}

function unsyncedFileReason(brainFolder: string): string {
  return `Folder sync has not confirmed that this file is in its cloud brain, and because it sits inside the brain folder ${brainFolder}, OpenKnowledge can open it only from that cloud brain.`;
}

function nestedBrainFolderReason(brainFolder: string, outerFolder: string): string {
  return `This file is in the brain folder ${brainFolder}, which is inside the brain folder ${outerFolder}. A brain leaves out the brain folders inside it, and ${brainFolder} isn't a brain on this device, so OpenKnowledge cannot open this file.`;
}

const FILE_OPEN_FAILED_REASON =
  'OpenKnowledge ran into a problem while opening this file, so it did not open.';

function openFailedReason(err: unknown): string {
  return err instanceof SingleFileNotFoundError ||
    err instanceof SingleFileNotAFileError ||
    err instanceof SingleFileNotMarkdownError
    ? err.message
    : FILE_OPEN_FAILED_REASON;
}

function holdsUnrecordedBrainFolder(ownerFolder: string, handed: HandedMarkdownFile): boolean {
  if (handed.brainFolder === null) return false;
  const within = relative(ownerFolder, handed.brainFolder);
  return within !== '' && !isRelativePathOutsideRoot(within, 'native');
}

function fileDocumentPath(
  owner: { readonly folder: string; readonly asked: string },
  file: string,
): DocumentPath {
  return storedDocumentPath(underFolder(relativeName(owner.folder, owner.asked), basename(file)));
}

export function createAppLinkRouter<Id>(deps: AppLinkDeps<Id>): AppLinkRouter {
  const landOnCloud = (server: CloudServer, target: WindowTarget): void => {
    const configured = deps.cloudServer();
    if (configured === server) deps.land(target);
    else {
      if (configured === null) deps.land({ kind: 'home', place: { host: 'device' } });
      deps.refuseCloudLink(server, configured);
    }
  };

  const routeFolder = async (
    folder: string,
    destination: BrainDestination | undefined,
  ): Promise<void> => {
    const owner = await deps.lookupFolderOwner(folder);
    switch (owner.kind) {
      case 'local-brain': {
        const brainId = parseDeviceBrainId(owner.projectId);
        if (brainId === undefined) {
          deps.logger.warn({ folder }, 'the folder question named a brain id that does not parse');
          deps.land(folderUnreadableTarget(folder));
          return;
        }
        deps.land(
          brainTarget({ host: 'device', brainId }, rebased(destination, owner.folder, owner.asked)),
          { beforeHanding: (window) => deps.startBrainByFolder(window, brainId, owner.folder) },
        );
        return;
      }
      case 'cloud-folder': {
        const brain = cloudBrainOfUrl(owner.projectUrl);
        if (brain === null) {
          deps.logger.warn(
            { folder },
            'the folder question named a Cloud address that does not parse',
          );
          deps.land(folderUnreadableTarget(folder));
          return;
        }
        if (brain.server !== deps.cloudServer()) {
          landOnCloud(brain.server, brainTarget(brain, destination));
          return;
        }
        const accountStatus = await deps.signedIn(brain.server);
        deps.land(
          accountStatus === 'signed-out'
            ? {
                kind: 'this-mac-home',
                arrival: { kind: 'folder-needs-sign-in', folder: owner.asked, brain },
              }
            : brainTarget(brain, rebased(destination, owner.folder, owner.asked)),
        );
        return;
      }
      case 'untied':
        deps.land(folderNotABrainTarget(owner.asked));
        return;
      case 'unreadable':
        deps.logger.warn(
          { folder, detail: owner.detail },
          'a folder handed to the app cannot be read',
        );
        deps.land(folderUnreadableTarget(folder));
        return;
      case 'refused':
        deps.logger.warn(
          { folder, detail: owner.message },
          'a folder handed to the app holds a brain this version refused to open',
        );
        deps.land(folderUnreadableTarget(folder));
        return;
    }
  };

  const checkBrainFile = async (brainFolder: string, file: string): Promise<BrainFileCheck> => {
    const judgement = await deps.judgeBrainFile(brainFolder, file);
    switch (judgement.kind) {
      case 'stopped':
        return { kind: 'app-quitting' };
      case 'not-ignored':
        return { kind: 'admitted' };
      case 'ignored':
        return { kind: 'left-out', by: judgement.by };
      case 'undecided':
        deps.logger.warn(
          { file, folder: brainFolder, err: judgement.cause },
          'whether the brain ignores a file handed to the app could not be decided',
        );
        return { kind: 'admitted' };
    }
  };

  const refusedAsLeftOut = (
    brainFolder: string,
    file: string,
    by: BrainFileExclusion,
    gitRuleReasonFor: (brainFolder: string) => string,
  ): HandedFileRefusal => {
    deps.logger.warn(
      { file, folder: brainFolder, by },
      'a file handed to the app is one its brain leaves out; refused',
    );
    return {
      kind: 'refused',
      reason: by === 'git-rule' ? gitRuleReasonFor(brainFolder) : alwaysSkippedReason(brainFolder),
      cause: null,
    };
  };

  const notABrainAt = (brainFolder: string): FileNotOpenedAlone => ({
    kind: 'folder-not-a-brain',
    folder: brainFolder,
  });

  const nestedIn =
    (outerFolder: string, handed: HandedMarkdownFile) =>
    (brainFolder: string): FileNotOpenedAlone => {
      deps.logger.warn(
        { file: handed.file, folder: brainFolder, outerFolder },
        'a file handed to the app sits in a brain folder nested inside another brain folder that this computer has not recorded; refused',
      );
      return {
        kind: 'refused',
        reason: nestedBrainFolderReason(brainFolder, outerFolder),
        cause: null,
      };
    };

  const openAlone = async (
    handed: HandedMarkdownFile,
    syncedFolder: string | null,
    insideBrainFolder: (brainFolder: string) => FileNotOpenedAlone,
  ): Promise<FileRouting> => {
    if (handed.brainFolder !== null) {
      const check = await checkBrainFile(handed.brainFolder, handed.file);
      if (check.kind === 'app-quitting') return check;
      if (check.kind === 'left-out')
        return refusedAsLeftOut(
          handed.brainFolder,
          handed.file,
          check.by,
          syncedFolder !== null && !holdsUnrecordedBrainFolder(syncedFolder, handed)
            ? gitRuleReasonWithSyncWarning
            : gitRuleReason,
        );
    }
    const opening = await deps.openLoneFile(handed.file);
    switch (opening.kind) {
      case 'opened':
        return opening;
      case 'inside-brain-folder':
        return insideBrainFolder(opening.folder);
    }
  };

  const unreadableAt = (handed: HandedMarkdownFile) => (): FileNotOpenedAlone => ({
    kind: 'folder-unreadable',
    folder: dirname(handed.file),
  });

  const routeSyncedFile = async (
    owner: Extract<FolderOwnerLookup, { readonly kind: 'cloud-folder' }>,
    brain: CloudBrainIdentity,
    handed: HandedMarkdownFile,
  ): Promise<FileRouting> => {
    const { file } = handed;
    const path = fileDocumentPath(owner, file);
    const located = await deps.locateSyncedDocument(owner.projectUrl, path);
    if (located.kind === 'synced' && located.relPath === relativeName(owner.folder, file)) {
      deps.land(brainTarget(brain, { kind: 'doc', path }));
      return { kind: 'opened' };
    }
    if (located.kind === 'refused' && located.reason !== 'not-in-folder') {
      deps.logger.warn(
        { file, reason: located.reason },
        'a file handed to the app sits in a synced folder that folder sync could not answer for',
      );
    }
    if (holdsUnrecordedBrainFolder(owner.folder, handed))
      return openAlone(handed, owner.folder, nestedIn(owner.folder, handed));
    return openAlone(handed, owner.folder, (brainFolder) => {
      deps.logger.warn(
        { file, folder: brainFolder, folderSync: located },
        'a file handed to the app sits in a synced brain folder, and folder sync has not confirmed it holds the file; refused',
      );
      return { kind: 'refused', reason: unsyncedFileReason(brainFolder), cause: null };
    });
  };

  const routeFile = async (path: string): Promise<FileRouting> => {
    const handed = deps.classifyFile(path);
    if (handed.kind === 'refused') return handed;
    const owner = await deps.lookupFolderOwner(dirname(handed.file));
    switch (owner.kind) {
      case 'local-brain': {
        const brainId = parseDeviceBrainId(owner.projectId);
        if (brainId === undefined) {
          deps.logger.warn(
            { file: handed.file },
            'a file handed to the app sits in a brain whose id does not parse',
          );
          return openAlone(handed, null, unreadableAt(handed));
        }
        if (holdsUnrecordedBrainFolder(owner.folder, handed))
          return openAlone(handed, null, nestedIn(owner.folder, handed));
        const check = await checkBrainFile(owner.folder, handed.file);
        if (check.kind === 'app-quitting') return check;
        if (check.kind === 'left-out')
          return refusedAsLeftOut(owner.folder, handed.file, check.by, gitRuleReasonWithRemedy);
        deps.land(
          brainTarget(
            { host: 'device', brainId },
            { kind: 'doc', path: fileDocumentPath(owner, handed.file) },
          ),
          { beforeHanding: (window) => deps.startBrainByFolder(window, brainId, owner.folder) },
        );
        return { kind: 'opened' };
      }
      case 'cloud-folder': {
        const brain = cloudBrainOfUrl(owner.projectUrl);
        if (brain === null) {
          deps.logger.warn(
            { file: handed.file },
            'a file handed to the app sits in a synced folder whose Cloud address does not parse',
          );
          return openAlone(handed, owner.folder, unreadableAt(handed));
        }
        if (brain.server !== deps.cloudServer()) {
          landOnCloud(brain.server, brainTarget(brain, undefined));
          return { kind: 'opened' };
        }
        return routeSyncedFile(owner, brain, handed);
      }
      case 'untied':
        return openAlone(handed, null, notABrainAt);
      case 'unreadable':
        deps.logger.warn(
          { file: handed.file, detail: owner.detail },
          'the folder of a file handed to the app cannot be read',
        );
        return openAlone(handed, null, unreadableAt(handed));
      case 'refused':
        deps.logger.warn(
          { file: handed.file, detail: owner.message },
          'a file handed to the app sits in a brain this version refused to open',
        );
        return openAlone(handed, null, unreadableAt(handed));
    }
  };

  const notOpened = (
    reason: Extract<MarkdownFileOpening, { kind: 'not-opened' }>['reason'],
  ): MarkdownFileOpening => ({ kind: 'not-opened', reason });

  return {
    async route(link) {
      switch (link.kind) {
        case 'cloud-brain':
          landOnCloud(link.brain.server, brainTarget(link.brain, link.destination));
          return;
        case 'cloud-page':
          landOnCloud(link.server, link);
          return;
        case 'home': {
          const target = {
            kind: 'home',
            place: link.place,
            destination: link.destination,
          } as const;
          if (link.place.host === 'cloud') landOnCloud(link.place.account.server, target);
          else deps.land(target);
          return;
        }
        case 'folder':
          await routeFolder(link.folder, link.destination);
          return;
        case 'file': {
          let routed: FileRouting;
          try {
            routed = await routeFile(link.path);
          } catch (err) {
            deps.logger.warn(
              { file: link.path, err },
              'a file handed to the app could not be opened; refused',
            );
            deps.refuseFile(link.path, openFailedReason(err), err);
            return;
          }
          switch (routed.kind) {
            case 'opened':
              return;
            case 'app-quitting':
              deps.logger.warn(
                { file: link.path },
                'the app began quitting before a file handed to it could be opened; not opened',
              );
              return;
            case 'refused':
              deps.refuseFile(link.path, routed.reason, routed.cause);
              return;
            case 'folder-not-a-brain':
              deps.land(folderNotABrainTarget(routed.folder));
              return;
            case 'folder-unreadable':
              deps.land(folderUnreadableTarget(routed.folder));
              return;
            default: {
              const exhaustive: never = routed;
              return exhaustive;
            }
          }
        }
        case 'settings':
          deps.openSettings(link.section);
          return;
        case 'report-bug':
          await deps.reportBug();
          return;
        case 'sign-in':
          await deps.signIn();
          return;
        case 'agent-sign-in':
          if (!deps.signInAgents()) deps.revealApp();
          return;
        case 'reveal':
          deps.revealApp();
          return;
        case 'new-window':
          deps.openNewWindow();
          return;
      }
    },
    async openMarkdownFile(path) {
      try {
        const routed = await routeFile(path);
        switch (routed.kind) {
          case 'opened':
            return { kind: 'opened' };
          case 'refused':
            return notOpened('refused');
          case 'folder-not-a-brain':
            return notOpened('unregistered-brain-folder');
          case 'folder-unreadable':
            return notOpened('unreadable-brain-folder');
          case 'app-quitting':
            return notOpened('app-quitting');
        }
      } catch (error) {
        deps.logger.warn({ err: error }, 'a file opened for a link could not be opened');
        return notOpened('failed');
      }
    },
  };
}

import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  CLOUD_FOLDER_FRESH_COPY_GUIDE_URL,
  type CloudFolderSyncStateProblem,
  isCloudFolderSyncStateProblem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { commandWord } from './folder-sync-running.ts';

export interface FolderSyncRecordsProblem {
  readonly kind: CloudFolderSyncStateProblem;
  readonly backup: string | null;
}

export interface FolderSyncRecordsGuidance extends FolderSyncRecordsProblem {
  readonly title: string;
  readonly explanation: string;
  readonly steps: readonly string[];
  readonly originalFolder: string;
  readonly helpUrl: string;
}

const PROBLEM_TEXT = {
  'sync-state-outdated': {
    title: 'This folder needs a fresh copy from the cloud.',
    explanation:
      "An older beta last synced this folder, and this version can't continue from there. Folder sync is off. The files in this folder haven't changed.",
  },
  'sync-state-damaged': {
    title: "This folder's sync records are damaged.",
    explanation: "Folder sync is off. The files in this folder haven't changed.",
  },
} as const satisfies Record<
  CloudFolderSyncStateProblem,
  Pick<FolderSyncRecordsGuidance, 'title' | 'explanation'>
>;

export function folderSyncRecordsProblem(state: {
  readonly pauseReason?: string | null | undefined;
  readonly syncStateBackup?: string | undefined;
}): FolderSyncRecordsProblem | null {
  const kind = state.pauseReason ?? null;
  return isCloudFolderSyncStateProblem(kind)
    ? { kind, backup: state.syncStateBackup ?? null }
    : null;
}

export function folderSyncRecordsGuidance(
  problem: FolderSyncRecordsProblem,
  {
    brainUrl,
    folder,
    cliCommand,
  }: { readonly brainUrl: string; readonly folder: string; readonly cliCommand: string },
): FolderSyncRecordsGuidance {
  const brain = `--brain ${commandWord(parseCloudBrainUrl(brainUrl)?.projectId ?? brainUrl)}`;
  return {
    ...problem,
    ...PROBLEM_TEXT[problem.kind],
    steps: [
      `Run \`${cliCommand} folder-sync off ${brain}\`, then \`${cliCommand} brains bind_folder ${brain} --op.folder <new folder>\` with a new, empty folder. OpenKnowledge downloads the cloud copy there. In the app, Choose new folder does both.`,
      'Compare the two folders and copy over edits and new files that are missing. Make renames and deletions again if they never reached the cloud.',
    ],
    originalFolder: folder,
    helpUrl: CLOUD_FOLDER_FRESH_COPY_GUIDE_URL,
  };
}

export function folderSyncRecordsText(guidance: FolderSyncRecordsGuidance): string[] {
  return [
    guidance.title,
    guidance.explanation,
    ...guidance.steps.map((step, index) => `  ${index + 1}. ${step}`),
    `Original folder: ${guidance.originalFolder}`,
    ...(guidance.backup === null ? [] : [`Backup of the sync records: ${guidance.backup}`]),
    `Guide: ${guidance.helpUrl}`,
  ];
}

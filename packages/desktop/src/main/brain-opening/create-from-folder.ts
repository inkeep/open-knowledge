import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  type CreateBrainFromFolderReply,
  CreateBrainFromFolderReplySchema,
  type FolderSyncRefusalCode,
} from '@inkeep/openknowledge-core/server';
import type {
  CreateFromFolderAnswer,
  CreateFromFolderRefusal,
} from '@inkeep/openknowledge-core/shell-bridge';

export const CREATE_FROM_FOLDER_WAIT_MS = 20_000;

const REFUSALS: Readonly<Record<FolderSyncRefusalCode, CreateFromFolderRefusal>> = {
  'invalid-arguments': 'try-again',
  'folder-not-absolute': 'folder-gone',
  'folder-missing': 'folder-gone',
  'folder-unreadable': 'folder-not-supported',
  'not-a-folder': 'folder-gone',
  'unsafe-location': 'folder-not-supported',
  'inside-brain': 'folder-in-use',
  'already-bound': 'folder-in-use',
  'non-empty': 'try-again',
  'unsupported-project-filesystem': 'folder-not-supported',
  'upload-consent-required': 'try-again',
  'git-branches-required': 'git-branches',
  'not-bound': 'try-again',
  'workspace-required': 'no-permission',
  'cloud-brain-required': 'try-again',
  'cloud-cli-sign-in-required': 'sign-in',
  'cloud-sign-in-required': 'sign-in',
  'app-account-owns-sync': 'sign-in',
  'alias-taken': 'try-again',
  'brain-action-permission': 'no-permission',
  'brain-create-failed': 'try-again',
  'cloud-unavailable': 'try-again',
  'client-outdated': 'update-app',
};

function refusalFor(code: string): CreateFromFolderRefusal {
  return Object.hasOwn(REFUSALS, code) ? REFUSALS[code as FolderSyncRefusalCode] : 'try-again';
}

function answerFor(reply: CreateBrainFromFolderReply): CreateFromFolderAnswer | undefined {
  if (reply.kind === 'refused') {
    const { files, bytes, countComplete } = reply;
    if (
      reply.code === 'upload-consent-required' &&
      files !== undefined &&
      bytes !== undefined &&
      countComplete !== undefined
    )
      return { kind: 'consent-needed', files, bytes, countComplete };
    return { kind: 'refused', reason: refusalFor(reply.code) };
  }
  const { report } = reply;
  if (report.result === 'created-not-synced')
    return { kind: 'made-not-syncing', reason: refusalFor(report.failure.code) };
  const server = parseCloudServer(report.brain.url);
  const brainId = parseCloudBrainId(report.brain.id);
  if (server === undefined || brainId === undefined) return undefined;
  return { kind: 'created', brain: { host: 'cloud', server, brainId } };
}

function hostFields(reply: CreateBrainFromFolderReply): Readonly<Record<string, string>> {
  if (reply.kind === 'refused') return { code: reply.code };
  const { report } = reply;
  return {
    result: report.result,
    brainId: report.brain.id,
    ...(report.result === 'created-not-synced' ? { failureCode: report.failure.code } : {}),
  };
}

export interface CreateFromFolderRead {
  readonly answer: CreateFromFolderAnswer;
  readonly host: Readonly<Record<string, string>>;
}

export function readCreateFromFolderReply(reply: unknown): CreateFromFolderRead | undefined {
  const parsed = CreateBrainFromFolderReplySchema.safeParse(reply);
  if (!parsed.success) return undefined;
  const answer = answerFor(parsed.data);
  return answer === undefined ? undefined : { answer, host: hostFields(parsed.data) };
}

import { type CloudServer, parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { can, readBrainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { BrainUnavailableReason } from '@/lib/brain-admission';
import { brainCan } from '@/lib/brain-capabilities';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import type { BrainAccessClassification, SavedBrainAccess, SettingUpAccess } from './brain-access';
import type { FileAccess } from './file-access';

interface AccessAnswer {
  readonly answer: 'definitive' | 'provisional';
  readonly admitsCollaboration: boolean;
}

interface AccessPresentation extends AccessAnswer {
  readonly view: 'brain' | 'signing-in' | BrainUnavailableReason;
}

type AccessPresentationTable = {
  readonly [K in BrainAccessClassification['kind']]: K extends 'file' | 'setting-up'
    ? AccessAnswer
    : AccessPresentation;
};

const BRAIN_ACCESS_PRESENTATION = {
  member: { answer: 'definitive', admitsCollaboration: true, view: 'brain' },
  pending: { answer: 'definitive', admitsCollaboration: false, view: 'brain' },
  saved: { answer: 'provisional', admitsCollaboration: false, view: 'brain' },
  'setting-up': { answer: 'definitive', admitsCollaboration: false },
  file: { answer: 'definitive', admitsCollaboration: true },
  none: { answer: 'definitive', admitsCollaboration: false, view: 'refused' },
  'signed-out': { answer: 'definitive', admitsCollaboration: false, view: 'signing-in' },
  unavailable: { answer: 'provisional', admitsCollaboration: false, view: 'could-not-connect' },
  offline: { answer: 'provisional', admitsCollaboration: true, view: 'brain' },
} as const satisfies AccessPresentationTable;

export function accessPresentation(access: BrainAccessClassification): AccessAnswer {
  return BRAIN_ACCESS_PRESENTATION[access.kind];
}

export function accessSubject(access: BrainAccessClassification): {
  readonly principalId: string;
  readonly workspaceId: string;
  readonly brainId: string;
} | null {
  switch (access.kind) {
    case 'member':
      return {
        principalId: access.principalId,
        workspaceId: access.brain.workspaceId,
        brainId: access.brain.id,
      };
    case 'pending':
      return {
        principalId: access.principalId,
        workspaceId: access.record.workspaceId,
        brainId: access.record.brainId,
      };
    case 'file':
      return {
        principalId: access.principalId,
        workspaceId: access.workspaceId,
        brainId: access.brainId,
      };
    case 'saved':
      return {
        principalId: access.brain.account.accountId,
        workspaceId: access.brain.workspaceId,
        brainId: access.brain.brainId,
      };
    case 'setting-up':
    case 'none':
    case 'signed-out':
    case 'unavailable':
    case 'offline':
      return null;
  }
}

export interface AnsweredCloudBrain {
  readonly brain: CloudBrainRef;
  readonly name: string;
}

export function answeredCloudBrain(
  access: BrainAccessClassification,
  server: CloudServer,
): AnsweredCloudBrain | null {
  const brainOf = (accountId: string, workspaceId: string, rawBrainId: string) => {
    const brainId = parseCloudBrainId(rawBrainId);
    return brainId === undefined
      ? null
      : { host: 'cloud' as const, account: { server, accountId }, workspaceId, brainId };
  };
  switch (access.kind) {
    case 'member':
    case 'setting-up': {
      const brain = brainOf(access.principalId, access.brain.workspaceId, access.brain.id);
      return brain === null ? null : { brain, name: access.brain.name };
    }
    case 'pending': {
      const brain = brainOf(access.principalId, access.record.workspaceId, access.record.brainId);
      return brain === null ? null : { brain, name: access.record.name };
    }
    case 'saved':
      return { brain: access.brain, name: access.name };
    case 'file':
    case 'none':
    case 'signed-out':
    case 'unavailable':
    case 'offline':
      return null;
  }
}

function identityKind(
  kind: BrainAccessClassification['kind'],
): Exclude<BrainAccessClassification['kind'], 'pending' | 'saved'> {
  return kind === 'pending' || kind === 'saved' ? 'member' : kind;
}

export function accessIdentity(access: BrainAccessClassification): string {
  const subject = accessSubject(access);
  return subject === null
    ? access.kind
    : `${subject.principalId}/${identityKind(access.kind)}/${subject.brainId}`;
}

export function shownAccessAfter(
  shown: BrainAccessClassification | null,
  answered: BrainAccessClassification,
): BrainAccessClassification {
  return accessPresentation(answered).answer === 'provisional' &&
    shown !== null &&
    accessSubject(shown) !== null
    ? shown
    : answered;
}

export function refusesSavedBrain(
  shown: BrainAccessClassification,
  answered: BrainAccessClassification,
): boolean {
  return shown.kind === 'saved' && (answered.kind === 'none' || answered.kind === 'file');
}

export type AccessChangeNotice = 'viewer' | 'file' | null;

type NoticeAccess = Extract<BrainAccessClassification, { readonly kind: 'member' | 'file' }>;

type NoticeBaseline = NoticeAccess | SavedBrainAccess;

function noticeBaseline(access: BrainAccessClassification): NoticeBaseline | null {
  switch (access.kind) {
    case 'member':
    case 'file':
    case 'saved':
      return access;
    case 'pending':
    case 'setting-up':
    case 'none':
    case 'signed-out':
    case 'unavailable':
    case 'offline':
      return null;
  }
}

function noticeAccess(access: BrainAccessClassification): NoticeAccess | null {
  return access.kind === 'member' || access.kind === 'file' ? access : null;
}

function baselineCouldEdit(baseline: NoticeBaseline): boolean {
  switch (baseline.kind) {
    case 'member':
      return can(readBrainCapabilities(baseline.brain.capabilities), 'edit');
    case 'file':
      return false;
    case 'saved':
      return brainCan(baseline.principal.capabilities, 'edit');
  }
}

function sameSubject(last: NoticeBaseline, next: NoticeAccess): boolean {
  const before = accessSubject(last);
  const after = accessSubject(next);
  return (
    before !== null &&
    after !== null &&
    before.principalId === after.principalId &&
    before.brainId === after.brainId
  );
}

export function accessChangeNotice(
  notice: AccessChangeNotice,
  previous: BrainAccessClassification | null,
  presented: BrainAccessClassification,
): AccessChangeNotice {
  const last = previous === null ? null : noticeBaseline(previous);
  const next = noticeAccess(presented);
  if (last === null || next === null || !sameSubject(last, next)) return null;
  if (next.kind === 'file') return last.kind === 'file' ? notice : 'file';
  if (can(readBrainCapabilities(next.brain.capabilities), 'edit')) return null;
  return last.kind === 'file' || baselineCouldEdit(last) ? 'viewer' : notice;
}

export type BrainEntryView =
  | { readonly kind: 'brain' }
  | { readonly kind: 'setting-up'; readonly access: SettingUpAccess }
  | { readonly kind: 'file'; readonly access: FileAccess }
  | { readonly kind: 'signing-in' }
  | { readonly kind: 'unavailable'; readonly reason: BrainUnavailableReason };

export function brainEntryView(access: BrainAccessClassification): BrainEntryView {
  if (access.kind === 'file') return { kind: 'file', access };
  if (access.kind === 'setting-up') return { kind: 'setting-up', access };
  const { view } = BRAIN_ACCESS_PRESENTATION[access.kind];
  switch (view) {
    case 'brain':
    case 'signing-in':
      return { kind: view };
    case 'refused':
    case 'could-not-connect':
      return { kind: 'unavailable', reason: view };
  }
}

export interface BrainEntryAnswers {
  readonly lastEntered: string | null;
  readonly generation: number;
}

export const NO_BRAIN_ENTRY_ANSWERS: BrainEntryAnswers = { lastEntered: null, generation: 0 };

export function enterBrain(
  answers: BrainEntryAnswers,
  brainPath: string,
): { readonly answers: BrainEntryAnswers; readonly reuse: boolean } {
  return answers.lastEntered === brainPath
    ? { answers, reuse: true }
    : { answers: { ...answers, lastEntered: brainPath }, reuse: false };
}

export function forgetBrainEntry(answers: BrainEntryAnswers): BrainEntryAnswers {
  return { ...answers, generation: answers.generation + 1 };
}

export type EntryInterruption =
  | 'page-account-changed'
  | 'page-bound-to-another-account'
  | 'session-changed';

export function afterEntryInterrupted(
  interruption: EntryInterruption,
  now: { readonly sessionEnded: boolean; readonly stillWanted: boolean },
): 'check-again' | 'unavailable' {
  return interruption === 'session-changed' && !now.sessionEnded && now.stillWanted
    ? 'check-again'
    : 'unavailable';
}

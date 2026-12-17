import { msg, t } from '@lingui/core/macro';
import { renderEntityName } from '@/components/entity-name';
import type {
  FailedPendingBrain,
  PendingBrainRecord,
  WritingCarryTarget,
} from '@/lib/pending-brain-record';
import { moveFailedWritingInto } from '@/lib/pending-brain-recovery';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { isNoticeActive, type Notice, toast, toastId } from '@/lib/toast';
import {
  runWritingMove,
  type WritingMoveFailure,
  type WritingMoveOutcome,
} from '@/lib/writing-move-outcome';
import { downloadWritingLeftOnDevice, showWritingReload } from './pending-writing-download';
import { accountApiOf } from './shell-data';
import type { ShellBrain } from './shell-lists';

export type WritingAwaitingMove = FailedPendingBrain & { readonly carriedTo: WritingCarryTarget };

export type WritingMoveEligibility =
  | {
      readonly kind: 'move';
      readonly writing: WritingAwaitingMove;
      readonly target: WritingCarryTarget;
    }
  | { readonly kind: 'deciding' }
  | { readonly kind: 'create' };

export function writingMoveEligibility(
  writing: FailedPendingBrain | undefined,
  records: readonly PendingBrainRecord[],
  listed: readonly ShellBrain[] | undefined,
  workspaceAlias: string,
): WritingMoveEligibility {
  const carriedTo = writing?.carriedTo;
  if (writing === undefined || carriedTo === undefined) return { kind: 'create' };
  const awaiting: WritingAwaitingMove = { ...writing, carriedTo };
  const { brainId } = carriedTo;
  const settingUp = records.find(
    (record) =>
      record.brainId === brainId && (record.phase === 'accepted' || record.phase === 'ready'),
  );
  if (settingUp !== undefined)
    return {
      kind: 'move',
      writing: awaiting,
      target: {
        brainId,
        workspaceAlias: settingUp.workspaceAlias,
        alias: settingUp.alias,
        name: settingUp.name,
      },
    };
  if (listed === undefined) return { kind: 'deciding' };
  const ready = listed.find((brain) => brain.brainId === brainId && brain.availability === 'ready');
  return ready === undefined
    ? { kind: 'create' }
    : {
        kind: 'move',
        writing: awaiting,
        target: { brainId, workspaceAlias, alias: ready.alias, name: ready.name },
      };
}

function assertNeverFailure(failure: never): never {
  throw new Error(`Unhandled writing move failure: ${JSON.stringify(failure)}`);
}

function whyNotMoved(
  failure: Exclude<WritingMoveFailure, 'reload-required'>,
  name: string,
): Notice['title'] {
  switch (failure) {
    case 'transient':
      return renderLocalizedMessage(
        msg({
          message:
            "Your writing couldn't be moved into {name}. It's still on this device. Try again.",
        }),
        { name: renderEntityName(name) },
      );
    case 'busy':
      return renderLocalizedMessage(
        msg({ message: "{name} is busy, so your writing wasn't moved. Try again shortly." }),
        { name: renderEntityName(name) },
      );
    case 'out-of-storage':
      return renderLocalizedMessage(
        msg({
          message:
            "{name} is out of storage, so your writing wasn't moved. Free up space in {name}, then try again.",
        }),
        { name: renderEntityName(name) },
      );
    case 'name-taken':
      return renderLocalizedMessage(
        msg({
          message:
            "{name} already has a different page with the same name, so your writing can't be moved there. Download it, or discard it from the brain that couldn't be set up.",
        }),
        { name: renderEntityName(name) },
      );
    case 'too-large':
      return renderLocalizedMessage(
        msg({
          message:
            "Your writing is too large for {name}, so it can't be moved there. Download it, or discard it from the brain that couldn't be set up.",
        }),
        { name: renderEntityName(name) },
      );
    case 'refused':
      return renderLocalizedMessage(
        msg({
          message:
            "{name} can't take your writing, so it can't be moved there. Download it, or discard it from the brain that couldn't be set up.",
        }),
        { name: renderEntityName(name) },
      );
    case 'unreadable':
      return t`Some of your writing can't be read on this device, so it wasn't moved. Download what can be read, or discard it from the brain that couldn't be set up.`;
    default:
      return assertNeverFailure(failure);
  }
}

export interface WritingStayed {
  readonly accountId: string;
  readonly fromBrainId: string;
  readonly writingName: string;
}

function writingMoveToastId(fromBrainId: string) {
  return toastId(`pending-writing-move:${fromBrainId}`);
}

function writingDownloadOffer({ accountId, fromBrainId, writingName }: WritingStayed) {
  return {
    lifetime: { kind: 'until-closed' },
    actions: {
      main: {
        kind: 'act',
        label: t`Download`,
        onSelect: () => downloadWritingLeftOnDevice(accountId, fromBrainId, writingName),
      },
    },
  } satisfies Pick<Notice, 'actions' | 'lifetime'>;
}

export function tellWritingStayed(
  stayed: WritingStayed,
  title: Notice['title'],
  description?: Notice['description'],
): void {
  toast.show({
    id: writingMoveToastId(stayed.fromBrainId),
    tone: 'error',
    title,
    description,
    ...writingDownloadOffer(stayed),
  });
}

function assertNeverOutcome(outcome: never): never {
  throw new Error(`Unhandled writing move outcome: ${JSON.stringify(outcome)}`);
}

export function presentWritingMove(
  outcome: WritingMoveOutcome,
  stayed: WritingStayed,
  targetName: string,
): void {
  const id = writingMoveToastId(stayed.fromBrainId);
  const name = targetName;
  switch (outcome.kind) {
    case 'moved':
      toast.show({
        id,
        tone: 'success',
        title: renderLocalizedMessage(msg({ message: 'Moved your writing into {name}.' }), {
          name: renderEntityName(name),
        }),
      });
      return;
    case 'old-copy-kept':
      toast.show({
        id,
        tone: 'warning',
        title: renderLocalizedMessage(
          msg({
            message:
              "Your writing is in {name}, but its old copy couldn't be removed from this device.",
          }),
          { name: renderEntityName(name) },
        ),
        ...(isNoticeActive(id, 'until-closed') ? writingDownloadOffer(stayed) : {}),
      });
      return;
    case 'partly-moved': {
      const progress = renderLocalizedMessage(
        msg({
          message:
            '{0, plural, one {# page reached {name}. The rest is still on this device.} other {# pages reached {name}. The rest is still on this device.}}',
        }),
        { 0: outcome.pages.length, name: renderEntityName(name) },
      );
      if (outcome.failure === 'reload-required') showWritingReload(progress);
      else tellWritingStayed(stayed, progress, whyNotMoved(outcome.failure, name));
      return;
    }
    case 'not-moved':
      if (outcome.failure === 'reload-required') showWritingReload();
      else tellWritingStayed(stayed, whyNotMoved(outcome.failure, name));
      return;
    default:
      assertNeverOutcome(outcome);
  }
}

export async function moveSetupWriting(
  accountId: string,
  writing: WritingAwaitingMove,
  target: WritingCarryTarget,
): Promise<WritingMoveOutcome> {
  const outcome = await runWritingMove(() =>
    moveFailedWritingInto(accountId, writing.brainId, target, accountApiOf(accountId)),
  );
  presentWritingMove(
    outcome,
    { accountId, fromBrainId: writing.brainId, writingName: writing.name },
    target.name,
  );
  return outcome;
}

import {
  BRAIN_TRANSFER_EFFECTS,
  type BrainAudience,
  type BrainTransferEffect,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { knownBrainAudience } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { firstCreated } from '@/lib/created-earlier';
import type { KnownWorkspace } from '@/lib/data/settings-reads';

type TransferPreviewRead = PublicApiOutputs['brains']['previewTransfer'];

export type TransferPreview = Omit<TransferPreviewRead, 'affected' | 'audience'> & {
  readonly affected: readonly BrainTransferEffect[];
  readonly audience: BrainAudience;
};

export function understoodTransferPreview(read: TransferPreviewRead): TransferPreview | null {
  const audience = knownBrainAudience(read.audience);
  const affected = read.affected.flatMap((effect) => {
    const known = BRAIN_TRANSFER_EFFECTS.find((entry) => entry === effect);
    return known === undefined ? [] : [known];
  });
  if (audience === undefined || affected.length !== read.affected.length) return null;
  return { ...read, audience, affected };
}

export type TransferRow = 'everyone_in_target' | 'everyone_keeps' | BrainTransferEffect;

const LOSES = {
  keeps_role: false,
  keeps_documents: false,
  loses_access: true,
  loses_workspace_access: true,
  loses_documents: true,
} as const satisfies Record<BrainTransferEffect, boolean>;

export function transferRowLoses(row: TransferRow): boolean {
  return row === 'everyone_in_target' || row === 'everyone_keeps' ? false : LOSES[row];
}

export function transferLosesAccess(preview: Pick<TransferPreview, 'affected'>): boolean {
  return preview.affected.some(transferRowLoses);
}

export function transferRows(
  preview: Pick<TransferPreview, 'affected' | 'audience'>,
): TransferRow[] {
  if (!transferLosesAccess(preview)) return ['everyone_keeps'];
  if (preview.audience === 'restricted') return [...preview.affected];
  const wholeSourceLoses = preview.affected.includes('loses_workspace_access');
  return [
    'everyone_in_target',
    ...preview.affected.filter(
      (effect) => LOSES[effect] && !(wholeSourceLoses && effect === 'loses_access'),
    ),
  ];
}

export type TransferWorkspace = KnownWorkspace;

export type TransferDestination =
  | { readonly kind: 'none' }
  | { readonly kind: 'pinned'; readonly workspace: TransferWorkspace };

export type TransferDestinationView =
  | { readonly kind: 'available'; readonly workspace: TransferWorkspace }
  | { readonly kind: 'held'; readonly workspace: TransferWorkspace }
  | { readonly kind: 'nowhere'; readonly lost: TransferWorkspace | null };

export function transferDestinationView(
  destination: TransferDestination,
  targets: readonly TransferWorkspace[],
): TransferDestinationView {
  const first = firstCreated(targets);
  if (destination.kind === 'none')
    return first === undefined
      ? { kind: 'nowhere', lost: null }
      : { kind: 'available', workspace: first };
  const { workspace } = destination;
  const current = targets.find((target) => target.id === workspace.id);
  if (current !== undefined) return { kind: 'available', workspace: current };
  return first === undefined ? { kind: 'nowhere', lost: workspace } : { kind: 'held', workspace };
}

export function transferAudienceFor(
  workspace: TransferWorkspace,
  audience: BrainAudience,
): BrainAudience {
  return workspace.kind === 'team' ? audience : 'restricted';
}

export type TodayTransferAudience = BrainAudience | 'unknown';

export function todayTransferAudience(audience: string | undefined): TodayTransferAudience {
  return audience === undefined ? 'team' : (knownBrainAudience(audience) ?? 'unknown');
}

export type TransferAlias =
  | { readonly kind: 'current' }
  | { readonly kind: 'edited'; readonly value: string }
  | { readonly kind: 'taken'; readonly value: string; readonly taken: string };

export function takenAlias(sent: string, currentAlias: string): TransferAlias {
  return { kind: 'taken', value: sent === currentAlias ? `${currentAlias}-2` : sent, taken: sent };
}

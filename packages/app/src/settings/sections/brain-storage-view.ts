import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import type {
  BrainMeasureId,
  BrainUsage,
  PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import type { BrainSpaceItem, BrainSpaceItemKind } from '@/lib/data/settings-reads';
import { hashFromAssetPath, hashFromDocPath } from '@/lib/doc-hash';
import type { SettingsMeterSegment } from '@/settings/kit/settings-stacked-meter-row';
import type { StorageAmount } from '@/settings/kit/settings-storage-meter-row';

type BrainSpaceBreakdown = NonNullable<PublicApiOutputs['brains']['space']['get']['breakdown']>;

export const SPACE_SEGMENTS = [
  {
    key: 'files',
    field: 'textBytes',
    label: msg`Documents`,
    description: msg`Pages and other editable files`,
    color: 'bg-primary',
  },
  {
    key: 'history',
    field: 'historyBytes',
    label: msg`History`,
    description: msg`Earlier versions of files`,
    color: 'bg-primary/40',
  },
  {
    key: 'trash',
    field: 'trashBytes',
    label: msg`Trash`,
    description: msg`Deleted files and their history`,
    color: 'bg-muted-foreground/70',
  },
  {
    key: 'other',
    field: 'otherBytes',
    label: msg`Other`,
    description: msg`Comments, links, search and other brain data`,
    color: 'bg-muted-foreground/45',
  },
] as const satisfies readonly {
  readonly key: string;
  readonly field: keyof BrainSpaceBreakdown;
  readonly label: MessageDescriptor;
  readonly description: MessageDescriptor;
  readonly color: string;
}[];

export type SpaceSegmentKey = (typeof SPACE_SEGMENTS)[number]['key'];

export interface SpaceSegment {
  readonly key: SpaceSegmentKey;
  readonly label: MessageDescriptor;
  readonly description: MessageDescriptor;
  readonly color: string;
  readonly bytes: number;
}

export function spaceSegments(breakdown: BrainSpaceBreakdown): readonly SpaceSegment[] {
  return SPACE_SEGMENTS.map(({ field, ...segment }) => ({ ...segment, bytes: breakdown[field] }));
}

export interface StorageItemRow {
  readonly path: string;
  readonly title: string;
  readonly bytes: number;
  readonly target: { readonly kind: 'file' | 'asset'; readonly id: string; readonly path: string };
  readonly hash: string;
}

const PATH_KIND = {
  documents: 'file',
  assets: 'asset',
} as const satisfies Readonly<Record<BrainSpaceItemKind, 'file' | 'asset'>>;

function titleOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function storageItemRows(
  kind: BrainSpaceItemKind,
  items: readonly BrainSpaceItem[],
): readonly StorageItemRow[] {
  return items.map(({ id, path, bytes, historyBytes }) => ({
    path,
    title: titleOf(path),
    bytes: bytes + historyBytes,
    target: { kind: PATH_KIND[kind], id, path },
    hash:
      kind === 'documents'
        ? hashFromDocPath(DocumentPathSchema.parse(path))
        : hashFromAssetPath(path),
  }));
}

export type BrainShare =
  | { readonly status: 'known'; readonly bytes: number }
  | { readonly status: 'unknown' };

export function brainShare(usage: BrainUsage | undefined, measure: BrainMeasureId): BrainShare {
  if (usage === undefined) return { status: 'unknown' };
  return { status: 'known', bytes: usage[measure].used };
}

const BRAIN_SHARE_COLOR = 'bg-primary';
const OTHER_BRAINS_COLOR = 'bg-muted-foreground/45';

export interface WorkspaceShareLegendItem {
  readonly key: 'brain' | 'rest';
  readonly label: string;
  readonly bytes: number;
  readonly color: string;
}

export interface WorkspaceShareView {
  readonly amount: string;
  readonly overage: string | null;
  readonly meter: {
    readonly max: number;
    readonly segments: readonly SettingsMeterSegment[];
  } | null;
  readonly legend: readonly WorkspaceShareLegendItem[];
  readonly valueText: string;
}

export function workspaceShareView(
  i18n: I18n,
  amount: StorageAmount,
  brain: BrainShare,
): WorkspaceShareView {
  const used = formatLocalizedDecimalByteSize(amount.usedBytes);
  const { limitBytes } = amount;
  const over = limitBytes !== null && amount.usedBytes > limitBytes;
  const overage = over ? formatLocalizedDecimalByteSize(amount.usedBytes - limitBytes) : null;
  const limit = limitBytes === null ? null : formatLocalizedDecimalByteSize(limitBytes);
  const shown = limit === null ? i18n._(msg`${used} used`) : i18n._(msg`${used} of ${limit}`);
  const workspaceText =
    limit === null
      ? i18n._(msg`${used} used, no limit`)
      : overage === null
        ? i18n._(msg`${used} of ${limit}`)
        : i18n._(msg`${used} of ${limit}, ${overage} over the plan`);
  const restColor = over ? 'bg-destructive' : OTHER_BRAINS_COLOR;
  if (brain.status === 'unknown' || limitBytes === null)
    return {
      amount: shown,
      overage,
      meter:
        limitBytes === null
          ? null
          : {
              max: limitBytes,
              segments: [{ key: 'rest', value: amount.usedBytes, className: restColor }],
            },
      legend: [],
      valueText: workspaceText,
    };
  const restBytes = Math.max(amount.usedBytes - brain.bytes, 0);
  const legend: readonly WorkspaceShareLegendItem[] = [
    { key: 'brain', label: i18n._(msg`This brain`), bytes: brain.bytes, color: BRAIN_SHARE_COLOR },
    {
      key: 'rest',
      label: i18n._(msg`Other brains`),
      bytes: restBytes,
      color: restColor,
    },
  ];
  const brainSize = formatLocalizedDecimalByteSize(brain.bytes);
  const restSize = formatLocalizedDecimalByteSize(restBytes);
  return {
    amount: shown,
    overage,
    meter: {
      max: limitBytes,
      segments: legend.map((item) => ({ key: item.key, value: item.bytes, className: item.color })),
    },
    legend,
    valueText: i18n._(msg`${workspaceText}, this brain ${brainSize}, other brains ${restSize}`),
  };
}

import { CLOUD_FOLDER_REACHABLE_PHASES } from '../../desktop-bridge.ts';
import { SYNC_GRAY_AFTER_MS, SYNC_GREEN_SHOWN_MS, SYNC_RED_AFTER_MS } from '../../sync-tone.ts';
import type { MenuFolderSync, MenuGitPause, MenuModelFacts } from './model.ts';

export const MENU_NEED_KINDS = [
  'host-too-old',
  'sign-in',
  'folder-missing',
  'sync-state-outdated',
  'sync-state-damaged',
  'sync-stopped',
  'git-paused',
  'review-changes',
  'disk-full',
  'storage-full',
  'cap',
  'locked',
  'port-in-use',
] as const;

export type MenuNeedKind = (typeof MENU_NEED_KINDS)[number];

export interface MenuNeed {
  readonly kind: MenuNeedKind;
  readonly folder: { readonly id: string; readonly name: string } | null;
  readonly pause?: MenuGitPause;
}

export type MenuSignal =
  | { readonly tone: 'none' }
  | { readonly tone: 'gray' }
  | {
      readonly tone: 'red';
      readonly needs: readonly [MenuNeed, ...MenuNeed[]];
      readonly offline: boolean;
    };

export type MenuAttention = MenuSignal | { readonly tone: 'green' };

type MenuCondition =
  | { readonly tone: 'red'; readonly need: MenuNeed; readonly key: string }
  | { readonly tone: 'gray' };

interface KeyedNeed {
  readonly need: MenuNeed;
  readonly key: string;
}

const NONE: MenuAttention = { tone: 'none' };
const GREEN: MenuAttention = { tone: 'green' };

const STORAGE_REASONS: ReadonlySet<string> = new Set([
  'project-storage-full',
  'page-storage-limit',
]);

function folderNeed(sync: MenuFolderSync): MenuNeedKind | null {
  if (sync.stopped === true) return 'sync-stopped';
  if (sync.phase === 'paused' && sync.connecting !== true) {
    const holds = sync.holds ?? [];
    switch (sync.pauseReason) {
      case 'signed-out':
      case 'auth':
        return 'sign-in';
      case 'folder-missing':
      case 'disk-full':
      case 'cap':
      case 'locked':
      case 'host-too-old':
      case 'sync-state-outdated':
      case 'sync-state-damaged':
        return sync.pauseReason;
      case 'crashed':
      case null:
        break;
    }
    if (holds.includes('root-missing')) return 'folder-missing';
    if (holds.includes('protocol-upgrade-required')) return 'host-too-old';
    if (sync.gitPause !== undefined && sync.gitPause.kind !== 'busy') return 'git-paused';
    if (holds.includes('bulk-review-required')) return 'review-changes';
  }
  return (sync.stuck ?? []).some((file) => file.reason !== null && STORAGE_REASONS.has(file.reason))
    ? 'storage-full'
    : null;
}

const NEEDS_CLOUD: ReadonlySet<MenuNeedKind> = new Set(['sign-in', 'storage-full', 'host-too-old']);

const NEED_RANK: Readonly<Record<MenuNeedKind, number>> = Object.fromEntries(
  MENU_NEED_KINDS.map((kind, rank) => [kind, rank]),
) as Record<MenuNeedKind, number>;

function menuConditions(model: MenuModelFacts): MenuCondition[] {
  const accountNeed = (kind: MenuNeedKind): KeyedNeed => ({
    need: { kind, folder: null },
    key: `${kind}:`,
  });
  const needs: KeyedNeed[] = [
    ...(model.cloud.outdated === true ? [accountNeed('host-too-old')] : []),
    ...(model.cloud.signedOut === true ? [accountNeed('sign-in')] : []),
    ...(model.mcp?.state === 'port-in-use' ? [accountNeed('port-in-use')] : []),
    ...model.folders.flatMap((binding): KeyedNeed[] => {
      const kind = binding.sync === null ? null : folderNeed(binding.sync);
      if (kind === null) return [];
      if (kind === 'sign-in' || kind === 'host-too-old') return [accountNeed(kind)];
      const pause = kind === 'git-paused' ? binding.sync?.gitPause : undefined;
      return [
        {
          need: {
            kind,
            folder: { id: binding.id, name: binding.name },
            ...(pause === undefined ? {} : { pause }),
          },
          key: `${kind}:${binding.folder}`,
        },
      ];
    }),
  ];
  const offline = model.cloud.reach === 'offline';
  const byKey = new Map<string, KeyedNeed>();
  for (const keyed of needs)
    if (!(offline && NEEDS_CLOUD.has(keyed.need.kind))) byKey.set(keyed.key, keyed);
  return [
    ...[...byKey.values()]
      .sort((a, b) => NEED_RANK[a.need.kind] - NEED_RANK[b.need.kind])
      .map(({ need, key }): MenuCondition => ({ tone: 'red', need, key })),
    ...(offline ? [{ tone: 'gray' } as const] : []),
  ];
}

function signalOf(conditions: readonly MenuCondition[]): MenuSignal {
  const [first, ...rest] = conditions.flatMap((condition) =>
    condition.tone === 'red' ? [condition.need] : [],
  );
  const offline = conditions.some((condition) => condition.tone === 'gray');
  if (first !== undefined) return { tone: 'red', needs: [first, ...rest], offline };
  return offline ? { tone: 'gray' } : { tone: 'none' };
}

export function menuSignal(model: MenuModelFacts): MenuSignal {
  return signalOf(menuConditions(model));
}

const reachedCloud = (model: MenuModelFacts): boolean =>
  model.cloud.reach === 'online' ||
  model.folders.some(
    (binding) => binding.sync !== null && CLOUD_FOLDER_REACHABLE_PHASES.has(binding.sync.phase),
  );

const conditionKey = (condition: MenuCondition): string =>
  condition.tone === 'red' ? `red:${condition.key}` : condition.tone;

export interface MenuAttentionClock {
  observe(model: MenuModelFacts, now: number): MenuAttention;
  nextAt(): number | null;
}

export function createMenuAttentionClock(redAfterMs = SYNC_RED_AFTER_MS): MenuAttentionClock {
  const shownAfterMs: Readonly<Record<MenuCondition['tone'], number>> = {
    gray: SYNC_GRAY_AFTER_MS,
    red: redAfterMs,
  };
  let firstSeen = new Map<string, number>();
  let shown: MenuAttention = NONE;
  let due: number | null = null;
  let owesGreen = false;
  let greenUntil: number | null = null;
  return {
    observe(model, now) {
      const conditions = menuConditions(model);
      const seen = new Map<string, number>();
      const pending: number[] = [];
      const lasted = conditions.filter((condition) => {
        const key = conditionKey(condition);
        const since = firstSeen.get(key) ?? now;
        seen.set(key, since);
        const shownAt = since + shownAfterMs[condition.tone];
        if (now >= shownAt) return true;
        pending.push(shownAt);
        return false;
      });
      firstSeen = seen;
      due = pending.length === 0 ? null : Math.min(...pending);
      const signal = signalOf(lasted);
      if (signal.tone !== 'none') {
        greenUntil = null;
        owesGreen = signal.tone === 'gray' || signal.offline;
        shown = signal;
        return shown;
      }
      if (
        owesGreen &&
        reachedCloud(model) &&
        !conditions.some((condition) => condition.tone === 'gray')
      ) {
        owesGreen = false;
        greenUntil = now + SYNC_GREEN_SHOWN_MS;
      }
      if (greenUntil !== null && now >= greenUntil) greenUntil = null;
      shown = greenUntil === null || conditions.length > 0 ? NONE : GREEN;
      return shown;
    },
    nextAt() {
      const instants = [due, greenUntil].filter((at): at is number => at !== null);
      return instants.length === 0 ? null : Math.min(...instants);
    },
  };
}

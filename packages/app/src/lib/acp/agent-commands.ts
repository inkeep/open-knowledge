import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { storageName } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { SlashCommandItem } from '@/editor/composer-mention/composer-slash-command';
import { shownHome } from '@/lib/acp/agent-host';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { getShownBrain, registerBrainScopeReset, type ShownBrain } from '@/lib/brain-scope';
import {
  type BrowserStorageScope,
  localItem,
  type StoredItem,
} from '@/lib/browser-storage/web-storage';
import { brainStorageScope, shownBrainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

const SCOPED_BASE = 'acp-agent-commands-v1';
const THIS_COMPUTER_HOME_NAME = 'ok-acp-home-agent-commands-v1';
const THIS_COMPUTER_HOME_SCOPE: BrowserStorageScope = {
  per: 'app',
  because:
    "chats on this computer's Home run in a temporary folder outside every brain, so the commands they announce belong to no brain",
};

const commandSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  input: z.object({ hint: z.string() }).nullish(),
});

type SavedCommands = Readonly<Record<string, SlashCommandItem[]>>;
type ListChanges = Readonly<Record<string, SlashCommandItem[] | null>>;

interface CommandsPlace {
  readonly name: string;
  readonly item: StoredItem;
}

export function agentCommandsScope(
  shown: ShownBrain | null = getShownBrain(),
  view: WindowView | null = appliedWindowView(),
): BrowserStorageScope | undefined {
  if (shown !== null) return shown.kind === 'lone-file' ? undefined : shownBrainStorageScope(shown);
  const home = shownHome(null, view);
  if (home === undefined) return brainStorageScope();
  return home.host === 'cloud' ? { per: 'workspace', workspace: home } : THIS_COMPUTER_HOME_SCOPE;
}

function placeOf(scope: BrowserStorageScope | undefined): CommandsPlace | undefined {
  if (scope === undefined) return undefined;
  const base = scope.per === 'app' ? THIS_COMPUTER_HOME_NAME : SCOPED_BASE;
  const name = storageName(base, scope);
  const item = localItem(base, scope);
  return name === undefined || item === undefined ? undefined : { name, item };
}

function storedRecord(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function decodeCommands(value: unknown): SlashCommandItem[] {
  return (Array.isArray(value) ? value : []).flatMap((command: unknown) => {
    const parsed = commandSchema.safeParse(command);
    return parsed.success ? [parsed.data] : [];
  });
}

// precedent #project-scope-as-one-unit app-wide: per agent, the command lists storage refused to keep, under the storage name that carries each list's brain or Home
const unsaved = new Map<string, ListChanges>();
let view: { raw: string | null; unsaved: ListChanges | undefined; saved: SavedCommands } | null =
  null;
const listeners = new Set<() => void>();

registerBrainScopeReset(() => {
  view = null;
});

function withLists(
  record: Record<string, unknown>,
  lists: ListChanges | undefined,
): Record<string, unknown> {
  const next = { ...record };
  for (const [agentId, commands] of Object.entries(lists ?? {})) {
    if (commands === null) delete next[agentId];
    else next[agentId] = commands;
  }
  return next;
}

function snapshot(): SavedCommands {
  const place = placeOf(agentCommandsScope());
  const raw = place?.item.read() ?? null;
  const lists = place === undefined ? undefined : unsaved.get(place.name);
  if (view !== null && view.raw === raw && view.unsaved === lists) return view.saved;
  const previous = view?.saved ?? {};
  const saved = Object.fromEntries(
    Object.entries(withLists(storedRecord(raw), lists)).flatMap(([agentId, value]) => {
      const commands = decodeCommands(value);
      if (commands.length === 0) return [];
      const kept = previous[agentId];
      const same = kept !== undefined && JSON.stringify(kept) === JSON.stringify(commands);
      return [[agentId, same ? kept : commands] as const];
    }),
  );
  view = { raw, unsaved: lists, saved };
  return saved;
}

function watchCurrentPlace(listener: () => void): () => void {
  return placeOf(agentCommandsScope())?.item.watch(listener) ?? (() => {});
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  let unwatch = watchCurrentPlace(listener);
  const rewatch = () => {
    unwatch();
    unwatch = watchCurrentPlace(listener);
    listener();
  };
  const stopBrain = subscribePageBrain(rewatch);
  const stopView = subscribeAppliedWindowView(rewatch);
  return () => {
    listeners.delete(listener);
    stopBrain();
    stopView();
    unwatch();
  };
}

function sameCommands(
  before: ThreadInfo['availableCommands'],
  after: ThreadInfo['availableCommands'],
): boolean {
  return JSON.stringify(before ?? null) === JSON.stringify(after ?? null);
}

export interface ThreadInfoUpdate {
  readonly previous: ThreadInfo | undefined;
  readonly info: ThreadInfo;
}

function announces(update: ThreadInfoUpdate, record: Record<string, unknown>): boolean {
  const announced = update.info.availableCommands;
  if (announced == null) return false;
  if (update.previous === undefined) return record[update.info.agent.id] === undefined;
  return !sameCommands(update.previous.availableCommands, announced);
}

export function rememberAnnouncedCommands(
  scope: BrowserStorageScope | undefined,
  updates: readonly ThreadInfoUpdate[],
): void {
  if (!updates.some((update) => update.info.availableCommands != null)) return;
  const place = placeOf(scope);
  if (place === undefined) return;
  const stored = storedRecord(place.item.read());
  const refused = unsaved.get(place.name);
  const record = withLists(stored, refused);
  const latest = new Map<string, ThreadInfo>();
  for (const update of updates) {
    if (!announces(update, record)) continue;
    const kept = latest.get(update.info.agent.id);
    if (kept === undefined || update.info.lastActivityAt >= kept.lastActivityAt)
      latest.set(update.info.agent.id, update.info);
  }
  if (latest.size === 0) return;
  const changes = Object.fromEntries(
    [...latest].map(([agentId, info]) => {
      const commands = decodeCommands(info.availableCommands);
      return [agentId, commands.length === 0 ? null : commands];
    }),
  );
  if (place.item.write(JSON.stringify(withLists(stored, changes)))) {
    const left = Object.fromEntries(
      Object.entries(refused ?? {}).filter(([agentId]) => !Object.hasOwn(changes, agentId)),
    );
    if (Object.keys(left).length === 0) unsaved.delete(place.name);
    else unsaved.set(place.name, left);
  } else unsaved.set(place.name, { ...refused, ...changes });
  for (const listener of listeners) listener();
}

export function useAgentCommands(agentId: string | null): SlashCommandItem[] | null {
  const read = () => (agentId === null ? null : (snapshot()[agentId] ?? null));
  return useSyncExternalStore(subscribe, read, read);
}

import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { accountKey } from '@inkeep/openknowledge-core/names';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { subscribeAccountSession } from '@/lib/page-account';
import { pageAccountForStorage, subscribePageBrain } from '@/lib/storage-scope';

const SIGNED_IN_BASE = 'acp-agent-chat-values-v1';
const SIGNED_OUT_NAME = 'ok-acp-agent-chat-values-v1';

const reportedValueSchema = z.object({ value: z.union([z.string(), z.boolean()]), at: z.number() });
const reportedModeSchema = z.object({ value: z.string().min(1), at: z.number() });

const chatValuesSchema = z.object({
  configOptions: z.record(z.string(), reportedValueSchema).catch({}),
  mode: reportedModeSchema.optional().catch(undefined),
  forgotten: z
    .object({
      all: z.number().optional(),
      configOptions: z.record(z.string(), z.number()).optional(),
      mode: z.number().optional(),
    })
    .optional()
    .catch(undefined),
  savedSeen: z
    .object({ configOptions: z.array(z.string()), mode: z.boolean() })
    .optional()
    .catch(undefined),
});

type StoredChatValues = z.output<typeof chatValuesSchema>;
type Stored = Readonly<Record<string, StoredChatValues>>;

export interface AgentChatValues {
  readonly configOptions: Readonly<Record<string, string | boolean>>;
  readonly mode?: string;
}

export interface SavedChoices {
  readonly configOptions: readonly string[];
  readonly mode: boolean;
}

type Forgotten = { readonly configOptions?: readonly string[]; readonly mode?: boolean };

const NO_VALUES: AgentChatValues = { configOptions: {} };

interface ChatValuesPlace {
  readonly owner: string;
  readonly item: StoredItem;
}

function currentPlace(): ChatValuesPlace | null {
  const page = pageAccountForStorage();
  if (page === undefined) return null;
  const item = page.signedIn
    ? localItem(SIGNED_IN_BASE, { per: 'account', account: page.account })
    : localItem(SIGNED_OUT_NAME, {
        per: 'app',
        because: 'values of chats run while signed out belong to no account',
      });
  if (item === undefined) return null;
  return { owner: page.signedIn ? accountKey(page.account) : SIGNED_OUT_NAME, item };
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

function decodeAll(raw: string | null): Stored {
  return Object.fromEntries(
    Object.entries(storedRecord(raw)).flatMap(([agentId, value]) => {
      const parsed = chatValuesSchema.safeParse(value);
      return parsed.success ? [[agentId, parsed.data] as const] : [];
    }),
  );
}

function shownValues(source: StoredChatValues): AgentChatValues {
  return {
    configOptions: Object.fromEntries(
      Object.entries(source.configOptions).map(([optionId, reported]) => [
        optionId,
        reported.value,
      ]),
    ),
    ...(source.mode === undefined ? {} : { mode: source.mode.value }),
  };
}

interface View {
  readonly owner: string | null;
  readonly raw: string | null;
  readonly unsaved: Stored | undefined;
  readonly saved: Stored;
  readonly shown: Readonly<Record<string, AgentChatValues>>;
}

// precedent #62 app-wide: per storage owner (an account, or signed out), the chat values storage refused to keep
const unsaved = new Map<string, Stored>();
// precedent #62 app-wide: the last decoded read of the chat values item of the page's account
let view: View | null = null;
const listeners = new Set<() => void>();

function currentView(): View {
  const place = currentPlace();
  const owner = place?.owner ?? null;
  const raw = place?.item.read() ?? null;
  const ownUnsaved = owner === null ? undefined : unsaved.get(owner);
  if (view === null || view.owner !== owner || view.raw !== raw || view.unsaved !== ownUnsaved) {
    const saved = place === null ? {} : { ...decodeAll(raw), ...ownUnsaved };
    view = {
      owner,
      raw,
      unsaved: ownUnsaved,
      saved,
      shown: Object.fromEntries(
        Object.entries(saved).map(([agentId, source]) => [agentId, shownValues(source)]),
      ),
    };
  }
  return view;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  let stopWatching = () => {};
  const watchCurrentPlace = () => {
    stopWatching();
    stopWatching = currentPlace()?.item.watch(listener) ?? (() => {});
  };
  const scopeChanged = () => {
    watchCurrentPlace();
    listener();
  };
  watchCurrentPlace();
  const stopAccount = subscribeAccountSession(scopeChanged);
  const stopBrain = subscribePageBrain(scopeChanged);
  return () => {
    listeners.delete(listener);
    stopWatching();
    stopAccount();
    stopBrain();
  };
}

function keep(agentId: string, next: StoredChatValues): void {
  const place = currentPlace();
  if (place === null) return;
  const { [agentId]: _replaced, ...otherUnsaved } = unsaved.get(place.owner) ?? {};
  const written = place.item.write(
    JSON.stringify({ ...storedRecord(place.item.read()), [agentId]: next }),
  );
  unsaved.set(place.owner, written ? otherUnsaved : { ...otherUnsaved, [agentId]: next });
  for (const listener of listeners) listener();
}

function reportedValue(value: unknown): string | boolean | undefined {
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function reportedMode(info: ThreadInfo): string | undefined {
  const modes = info.modes;
  if (!modes || modes.currentModeId === '' || modes.availableModes.length < 2) return undefined;
  return modes.currentModeId;
}

export function rememberChatValues(info: ThreadInfo): void {
  const reported = (info.configOptions ?? []).flatMap((option) => {
    const value = reportedValue(option.currentValue);
    return value === undefined ? [] : [{ optionId: option.id, value }];
  });
  const modeId = reportedMode(info);
  if (reported.length === 0 && modeId === undefined) return;
  const agentId = info.agent.id;
  const known = currentView().saved[agentId];
  const forgotten = known?.forgotten;
  const at = info.lastActivityAt;
  const startedMs = info.createdAt;
  const startedBeforeForgetting = (forgottenMs: number | undefined) =>
    startedMs <= Math.max(forgotten?.all ?? -Infinity, forgottenMs ?? -Infinity);
  const configOptions = { ...known?.configOptions };
  for (const { optionId, value } of reported) {
    if (startedBeforeForgetting(forgotten?.configOptions?.[optionId])) continue;
    const previous = configOptions[optionId];
    if (previous !== undefined && previous.at > at) continue;
    configOptions[optionId] = { value, at };
  }
  let mode = known?.mode;
  if (
    modeId !== undefined &&
    !startedBeforeForgetting(forgotten?.mode) &&
    (mode === undefined || mode.at <= at)
  )
    mode = { value: modeId, at };
  const next: StoredChatValues = {
    ...known,
    configOptions,
    ...(mode === undefined ? {} : { mode }),
  };
  if (JSON.stringify(known) === JSON.stringify(next)) return;
  keep(agentId, next);
}

function withForgotten(
  known: StoredChatValues | undefined,
  which: Forgotten,
  at: number,
): StoredChatValues {
  const optionIds = which.configOptions ?? [];
  const { mode, ...rest } = known ?? { configOptions: {} };
  return {
    ...rest,
    configOptions: Object.fromEntries(
      Object.entries(known?.configOptions ?? {}).filter(
        ([optionId]) => !optionIds.includes(optionId),
      ),
    ),
    ...(which.mode === true || mode === undefined ? {} : { mode }),
    forgotten: {
      ...known?.forgotten,
      configOptions: {
        ...known?.forgotten?.configOptions,
        ...Object.fromEntries(optionIds.map((optionId) => [optionId, at])),
      },
      ...(which.mode === true ? { mode: at } : {}),
    },
  };
}

export function forgetChatValues(
  agentId: string,
  which: 'all' | Forgotten,
  at: number = Date.now(),
): void {
  const known = currentView().saved[agentId];
  if (which === 'all') {
    keep(agentId, {
      configOptions: {},
      forgotten: { all: at },
      ...(known?.savedSeen === undefined ? {} : { savedSeen: known.savedSeen }),
    });
    return;
  }
  keep(agentId, withForgotten(known, which, at));
}

export function noteSavedChoices(
  agentId: string,
  saved: SavedChoices,
  at: number = Date.now(),
): void {
  const known = currentView().saved[agentId];
  const seen = known?.savedSeen;
  const savedSeen = { configOptions: [...saved.configOptions].sort(), mode: saved.mode };
  if (JSON.stringify(seen) === JSON.stringify(savedSeen)) return;
  const cleared: Forgotten = {
    configOptions: (seen?.configOptions ?? []).filter(
      (optionId) => !saved.configOptions.includes(optionId),
    ),
    mode: seen?.mode === true && !saved.mode,
  };
  const anyCleared = (cleared.configOptions ?? []).length > 0 || cleared.mode === true;
  const record = anyCleared ? withForgotten(known, cleared, at) : (known ?? { configOptions: {} });
  keep(agentId, { ...record, savedSeen });
}

export function useAgentChatValues(agentId: string): AgentChatValues {
  const read = () => currentView().shown[agentId] ?? NO_VALUES;
  return useSyncExternalStore(subscribe, read, read);
}

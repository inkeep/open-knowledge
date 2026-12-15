import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { localItem } from '@/lib/browser-storage/web-storage';

const stored = localItem('ok-acp-agent-offers-v1', {
  per: 'app',
  because:
    'the choices an agent offers describe the agent installed on this computer, not a person or a brain',
});

const offeredValueSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullish(),
});

const offeredValuesSchema = z.union([
  z.array(offeredValueSchema).min(1),
  z
    .array(z.object({ group: z.string(), name: z.string(), options: z.array(offeredValueSchema) }))
    .refine((groups) => groups.some((group) => group.options.length > 0)),
]);

const offeredOptionFields = {
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  category: z.string().nullish(),
};

const offeredOptionSchema = z.discriminatedUnion('type', [
  z.object({ ...offeredOptionFields, type: z.literal('select'), options: offeredValuesSchema }),
  z.object({ ...offeredOptionFields, type: z.literal('boolean') }),
]);

const offeredModesSchema = z.object({
  availableModes: z
    .array(z.object({ id: z.string(), name: z.string(), description: z.string().nullish() }))
    .min(2),
});

export type OfferedOption = z.output<typeof offeredOptionSchema>;

export interface AgentOffer {
  readonly configOptions: readonly OfferedOption[];
  readonly modes?: z.output<typeof offeredModesSchema>;
}

type Offers = Readonly<Record<string, AgentOffer>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function decodeOffer(value: unknown): AgentOffer | null {
  if (!isRecord(value)) return null;
  const configOptions = (Array.isArray(value.configOptions) ? value.configOptions : []).flatMap(
    (option: unknown) => {
      const parsed = offeredOptionSchema.safeParse(option);
      return parsed.success ? [parsed.data] : [];
    },
  );
  const modes = offeredModesSchema.safeParse(value.modes);
  if (configOptions.length === 0 && !modes.success) return null;
  return { configOptions, modes: modes.success ? modes.data : undefined };
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function storedRecord(raw: string | null): Record<string, unknown> {
  const parsed = parse(raw ?? '{}');
  return isRecord(parsed) && !Array.isArray(parsed) ? parsed : {};
}

function decodeAll(raw: string | null): Offers {
  return Object.fromEntries(
    Object.entries(storedRecord(raw)).flatMap(([agentId, value]) => {
      const offer = decodeOffer(value);
      return offer === null ? [] : [[agentId, offer] as const];
    }),
  );
}

// precedent #project-scope-as-one-unit app-wide: offers storage refused to keep, which describe this computer's agents, not the open brain
let unsaved: Offers = {};
// precedent #project-scope-as-one-unit app-wide: the last decoded read of the app-wide offers item
let view: { raw: string | null; unsaved: Offers; offers: Offers } | null = null;
const listeners = new Set<() => void>();

function snapshot(): Offers {
  const raw = stored.read();
  if (view === null || view.raw !== raw || view.unsaved !== unsaved) {
    view = { raw, unsaved, offers: { ...decodeAll(raw), ...unsaved } };
  }
  return view.offers;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const unwatch = stored.watch(listener);
  return () => {
    listeners.delete(listener);
    unwatch();
  };
}

export function rememberAgentOffer(info: ThreadInfo): void {
  const offer = decodeOffer({ configOptions: info.configOptions, modes: info.modes });
  if (offer === null) return;
  const agentId = info.agent.id;
  if (JSON.stringify(snapshot()[agentId]) === JSON.stringify(offer)) return;
  const { [agentId]: _replaced, ...otherUnsaved } = unsaved;
  const saved = stored.write(JSON.stringify({ ...storedRecord(stored.read()), [agentId]: offer }));
  unsaved = saved ? otherUnsaved : { ...otherUnsaved, [agentId]: offer };
  for (const listener of listeners) listener();
}

export function getAgentOffer(agentId: string): AgentOffer | null {
  return snapshot()[agentId] ?? null;
}

export function useAgentOffer(agentId: string): AgentOffer | null {
  const read = () => getAgentOffer(agentId);
  return useSyncExternalStore(subscribe, read, read);
}

export function forgetAgentOffersForTests(): void {
  unsaved = {};
  view = null;
}

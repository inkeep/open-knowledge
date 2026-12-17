import { currentCloudBrainUrl } from '@inkeep/openknowledge-core';
import { IdempotencyKeySchema } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import { ConvertProblemError } from './errors.ts';
import { ConvertDestinationSchema, sameDestination } from './leftover-state.ts';

const BrainRefSchema = z.strictObject({
  kind: z.enum(['folder', 'app-only']),
  projectDir: z.string().min(1),
  contentDir: z.string().min(1).nullable(),
  name: z.string(),
});

const JournalEntrySchema = z.strictObject({
  attemptId: z.string().min(1),
  state: z.enum(['converting', 'sealed', 'converted', 'clearing']),
  projectPath: z.string().min(1),
  project: BrainRefSchema,
  projectUrl: z.string().min(1),
  cloudProjectId: z.string().min(1),
  projectName: z.string(),
  at: z.number(),
});

const StoredJournalSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()),
  clearing: z.array(z.string()).default([]),
});

const PendingCreateSchema = z.strictObject({
  state: z.literal('creating'),
  attemptId: z.string().min(1),
  idempotencyKey: IdempotencyKeySchema,
  request: ConvertDestinationSchema,
});

const StoredEntrySchema = z.discriminatedUnion('state', [JournalEntrySchema, PendingCreateSchema]);
type PendingCreate = z.infer<typeof PendingCreateSchema>;
type StoredEntry = z.infer<typeof StoredEntrySchema>;

export type ConversionJournalEntry = z.infer<typeof JournalEntrySchema>;

export function awaitingClear(entry: ConversionJournalEntry, at: number): ConversionJournalEntry {
  return { ...entry, state: 'clearing', at };
}

export interface ConversionJournalStore {
  readonly read: () => string | null;
  readonly write: (contents: string) => void;
}

export interface ConversionJournal {
  list(): readonly ConversionJournalEntry[];
  pendingCreates(): readonly PendingCreate[];
  beginCreate(entry: PendingCreate): string;
  upsert(entry: ConversionJournalEntry): void;
  remove(attemptId: string): void;
  findConverted(brainUrl: string): ConversionJournalEntry | null;
}

export function createConversionJournal(store: ConversionJournalStore): ConversionJournal {
  function load(): StoredEntry[] {
    let stored: z.infer<typeof StoredJournalSchema>;
    try {
      const raw = store.read();
      if (raw === null) return [];
      stored = StoredJournalSchema.parse(JSON.parse(raw));
    } catch (cause) {
      throw new ConvertProblemError('journal-unreadable', 'Cannot read the conversion journal.', {
        cause,
      });
    }
    return stored.entries.flatMap<StoredEntry>((candidate) => {
      const entry = StoredEntrySchema.safeParse(candidate);
      if (!entry.success) return [];
      if (entry.data.state === 'creating') return [entry.data];
      const state =
        entry.data.state === 'sealed' && stored.clearing.includes(entry.data.attemptId)
          ? 'clearing'
          : entry.data.state;
      return [{ ...entry.data, state, projectUrl: currentCloudBrainUrl(entry.data.projectUrl) }];
    });
  }

  function save(records: readonly StoredEntry[]): void {
    const clearing: string[] = [];
    const entries = records.map((entry) => {
      if (entry.state !== 'clearing') return entry;
      clearing.push(entry.attemptId);
      return { ...entry, state: 'sealed' };
    });
    store.write(`${JSON.stringify({ version: 1, entries, clearing }, null, 2)}\n`);
  }

  function list() {
    return load().filter((entry) => entry.state !== 'creating');
  }

  return {
    list,
    pendingCreates: () => load().filter((entry) => entry.state === 'creating'),
    beginCreate(entry) {
      const entries = load();
      const pending = entries.find(
        (existing): existing is PendingCreate =>
          existing.state === 'creating' && sameDestination(existing.request, entry.request, true),
      );
      const idempotencyKey = pending?.idempotencyKey ?? entry.idempotencyKey;
      save([...entries.filter((existing) => existing !== pending), { ...entry, idempotencyKey }]);
      return idempotencyKey;
    },
    upsert(entry) {
      const entries = load().filter(
        (existing) =>
          existing.attemptId !== entry.attemptId &&
          (existing.state === 'creating' || existing.projectUrl !== entry.projectUrl),
      );
      entries.push(entry);
      save(entries);
    },
    remove(attemptId) {
      const entries = load();
      const kept = entries.filter((entry) => entry.attemptId !== attemptId);
      if (kept.length !== entries.length) save(kept);
    },
    findConverted(brainUrl) {
      return (
        list().find((entry) => entry.state === 'converted' && entry.projectUrl === brainUrl) ?? null
      );
    },
  };
}

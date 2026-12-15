import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { z } from 'zod';

const PendingFolderBrainSchema = z.looseObject({
  folder: z.string(),
  origin: z.string(),
  workspaceId: z.string(),
  workspaceAlias: z.string(),
  name: z.string(),
  alias: z.string(),
  idempotencyKey: z.string(),
  brainId: z.string().nullable(),
});

export type PendingFolderBrain = z.infer<typeof PendingFolderBrainSchema>;

const FolderUploadDestinationSchema = z.looseObject({
  folder: z.string(),
  origin: z.string(),
  workspaceId: z.string(),
  nameRequired: z.boolean(),
  asked: z.string(),
});

export type FolderUploadDestination = z.infer<typeof FolderUploadDestinationSchema>;

const PendingFileSchema = z.object({
  version: z.literal(1),
  records: z.record(z.string(), z.unknown()),
  destinations: z.record(z.string(), z.unknown()).optional(),
});

type PendingFile = {
  readonly records: Record<string, unknown>;
  readonly destinations: Record<string, unknown>;
};

export interface PendingFolderBrains {
  get(folder: string): PendingFolderBrain | null;
  put(record: PendingFolderBrain): void;
  drop(folder: string): void;
  destination(folder: string): FolderUploadDestination | null;
  setDestination(destination: FolderUploadDestination): void;
  forgetDestination(folder: string): void;
}

export function pendingFolderBrainsPath(dataDir: string): string {
  return join(dataDir, 'pending-folder-brains.json');
}

export function pendingFolderBrains(dataDir: string): PendingFolderBrains {
  const path = pendingFolderBrainsPath(dataDir);
  const empty: PendingFile = { records: {}, destinations: {} };
  const read = (): PendingFile => {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return empty;
    }
    const parsed = PendingFileSchema.safeParse(raw);
    return parsed.success
      ? { records: parsed.data.records, destinations: parsed.data.destinations ?? {} }
      : empty;
  };
  const write = (file: PendingFile) => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(
      path,
      `${JSON.stringify({ version: 1, records: file.records, destinations: file.destinations }, null, 2)}\n`,
      { mode: 0o600 },
    );
  };
  return {
    get: (folder) => {
      const parsed = PendingFolderBrainSchema.safeParse(read().records[folder]);
      return parsed.success ? parsed.data : null;
    },
    put: (record) => {
      const file = read();
      write({ ...file, records: { ...file.records, [record.folder]: record } });
    },
    drop: (folder) => {
      const file = read();
      const { [folder]: _dropped, ...records } = file.records;
      write({ ...file, records });
    },
    destination: (folder) => {
      const parsed = FolderUploadDestinationSchema.safeParse(read().destinations[folder]);
      return parsed.success ? parsed.data : null;
    },
    setDestination: (destination) => {
      const file = read();
      write({
        ...file,
        destinations: { ...file.destinations, [destination.folder]: destination },
      });
    },
    forgetDestination: (folder) => {
      const file = read();
      if (!(folder in file.destinations)) return;
      const { [folder]: _forgotten, ...destinations } = file.destinations;
      write({ ...file, destinations });
    },
  };
}

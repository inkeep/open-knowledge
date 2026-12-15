import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  carryLocalPrincipalId,
  localBrainsFolder,
  NAMED_BRAIN_PRINCIPAL_FILE,
  openKnowledgeUserHomeDir,
  type Principal,
  principalCreatedAtOf,
  StoredPrincipalIdentitySchema,
} from '@inkeep/openknowledge-core/brain-discovery';
import { ResourceIdSchemas } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';

export const NamedBrainConversionSchema = z.object({
  state: z.enum(['converting', 'converted']),
  projectUrl: z.string().min(1).max(4096),
  cloudProjectId: z.string().min(1).max(4096),
  attemptId: z.string().min(1).max(4096),
  at: z.string().min(1).max(4096),
});

export const BrainMetadataSchema = z.discriminatedUnion('version', [
  z.object({
    version: z.literal(1),
    name: z.string(),
    projectId: ResourceIdSchemas.brain,
  }),
  z.object({
    version: z.literal(2),
    name: z.string(),
    projectId: ResourceIdSchemas.brain,
    conversion: NamedBrainConversionSchema,
  }),
]);

export type NamedBrainConversion = z.infer<typeof NamedBrainConversionSchema>;

export interface NamedBrainConversionTarget {
  readonly projectUrl: string;
  readonly cloudProjectId: string;
  readonly attemptId: string;
}

export const BRAIN_METADATA_FILE = 'project.json';
export const BRAIN_DATABASE_FILE = 'project.sqlite';

export interface NamedBrain {
  readonly name: string;
  readonly brainId: string;
  readonly directory: string;
  readonly databasePath: string;
  readonly principal: Principal;
  readonly lockDir: string;
}

export interface NamedBrainOptions {
  readonly brainsRoot?: string;
}

export interface OpenNamedBrainOptions extends NamedBrainOptions {
  readonly allowConverting?: boolean;
}

export type BrainMetadata = z.infer<typeof BrainMetadataSchema>;

export class NamedBrainNotFoundError extends Error {
  constructor(name: string) {
    super(`SQLite brain '${name}' does not exist.`);
  }
}

export class NamedBrainInvalidError extends Error {}

export class NamedBrainConvertedError extends Error {
  readonly code = 'project-converted';
  readonly brainName: string;
  readonly directory: string;
  readonly conversion: NamedBrainConversion;

  constructor(brainName: string, directory: string, conversion: NamedBrainConversion) {
    super(
      conversion.state === 'converted'
        ? `SQLite brain '${brainName}' moved to OpenKnowledge Cloud (${conversion.projectUrl}); it no longer opens as a local brain.`
        : `SQLite brain '${brainName}' is moving to OpenKnowledge Cloud (${conversion.projectUrl}); it cannot open until the move finishes or is undone.`,
    );
    this.name = 'NamedProjectConvertedError';
    this.brainName = brainName;
    this.directory = directory;
    this.conversion = conversion;
  }
}

export async function readMetadata(name: string, options: NamedBrainOptions) {
  const directory = brainDirectory(name, options);
  const metadataPath = join(directory, BRAIN_METADATA_FILE);
  let raw: string;
  try {
    raw = await readFile(metadataPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NamedBrainNotFoundError(name);
    throw error;
  }
  return { directory, metadataPath, metadata: parseMetadata(raw, name) };
}

export async function readNamedBrainMetadata(
  name: string,
  options: OpenNamedBrainOptions = {},
): Promise<NamedBrain> {
  const { directory, metadata } = await readMetadata(name, options);
  if (
    metadata.version === 2 &&
    !(metadata.conversion.state === 'converting' && options.allowConverting === true)
  )
    throw new NamedBrainConvertedError(name, directory, metadata.conversion);
  try {
    if (!(await stat(join(directory, BRAIN_DATABASE_FILE))).isFile()) throw new Error('Not a file');
  } catch {
    throw new NamedBrainInvalidError(`SQLite brain '${name}' has no database.`);
  }
  const principal = await readStoredPrincipal(join(directory, NAMED_BRAIN_PRINCIPAL_FILE));
  return {
    name: metadata.name,
    brainId: metadata.projectId,
    directory,
    databasePath: join(directory, BRAIN_DATABASE_FILE),
    principal,
    lockDir: directory,
  };
}

export async function readNamedBrainConversion(
  name: string,
  options: NamedBrainOptions = {},
): Promise<NamedBrainConversion | null> {
  const { metadata } = await readMetadata(name, options);
  return metadata.version === 2 ? metadata.conversion : null;
}

export function namedBrainsRoot(options: NamedBrainOptions = {}): string {
  return resolve(options.brainsRoot ?? localBrainsFolder(openKnowledgeUserHomeDir()));
}

export function brainDirectory(name: string, options: NamedBrainOptions): string {
  assertBrainName(name);
  return join(namedBrainsRoot(options), name);
}

function assertBrainName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name))
    throw new NamedBrainInvalidError('SQLite brain names must be one safe path component.');
}

function parseMetadata(raw: string, name: string): BrainMetadata {
  try {
    const metadata = BrainMetadataSchema.parse(JSON.parse(raw));
    if (metadata.name !== name) throw new Error('Brain name mismatch');
    return metadata;
  } catch {
    throw new NamedBrainInvalidError(`SQLite brain '${name}' has invalid metadata.`);
  }
}

async function readStoredPrincipal(path: string): Promise<Principal> {
  try {
    const { created_at, ...stored } = StoredPrincipalIdentitySchema.parse(
      JSON.parse(await readFile(path, 'utf8')),
    );
    const id = carryLocalPrincipalId(stored.id);
    if (id === null) throw new Error('Not a machine-local principal');
    return {
      ...stored,
      id,
      createdAt: principalCreatedAtOf(created_at),
    };
  } catch {
    throw new NamedBrainInvalidError('SQLite brain has no valid local principal.');
  }
}

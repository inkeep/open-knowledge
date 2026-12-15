import { CLOUD_FOLDER_UNSAFE_LOCATIONS } from '@inkeep/openknowledge-core/desktop-bridge';
import { ResourceIdSchemas } from '@inkeep/openknowledge-core/resource-ids';
import type {
  BackfillLocalBrainsResult,
  BrainConversionStatus,
  BrainDirectoryComparison,
  CheckedImport,
  LocalBrainEntry,
  LocalBrainFolderCheck,
  LocalBrainLookup,
  LocalBrainNameCandidate,
  LocalBrainRecord,
} from '@inkeep/openknowledge-local-brain';
import { z } from 'zod';
import type { StartingPlace } from '../mcp/brain/starting-place.ts';
import type { FolderMade, FolderPreparation } from './brain-folder-preparation.ts';
import type { FirstImportStatus } from './first-import.ts';

const DiscoverySchema = z.object({
  stateRoot: z.string(),
  nativeBindingRoot: z.string().optional(),
});

export type BrainCheckDiscovery = z.infer<typeof DiscoverySchema>;

const withKind = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { kind?: unknown }).kind === 'string';

const EntrySchema = z.custom<LocalBrainEntry>(withKind);

const BindingSchema = z.object({
  bindingId: z.string(),
  projectId: ResourceIdSchemas.brain,
  generation: z.string(),
  state: z.enum(['preparing', 'active', 'paused']),
  rootPath: z.string(),
}) satisfies z.ZodType<CheckedImport['binding']>;

const RejectionReasonSchema = z.enum([
  'symlink-escape',
  'unreadable',
  ...CLOUD_FOLDER_UNSAFE_LOCATIONS,
]);

const MadeSchema = z.object({
  firstMade: z.string().nullable(),
  setUp: z.string().nullable(),
}) satisfies z.ZodType<FolderMade>;

export const BrainQuestionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('records'), discovery: DiscoverySchema }),
  z.object({ kind: z.literal('entry'), discovery: DiscoverySchema, name: z.string() }),
  z.object({ kind: z.literal('lookup'), discovery: DiscoverySchema, brainId: z.string() }),
  z.object({ kind: z.literal('folder'), discovery: DiscoverySchema, brainId: z.string() }),
  z.object({ kind: z.literal('place'), folder: z.string(), discovery: DiscoverySchema }),
  z.object({ kind: z.literal('real-path'), path: z.string() }),
  z.object({ kind: z.literal('name-candidates'), discovery: DiscoverySchema }),
  z.object({
    kind: z.literal('name-brains'),
    discovery: DiscoverySchema,
    checked: z.array(z.object({ entry: EntrySchema, binding: BindingSchema })),
  }),
  z.object({ kind: z.literal('starting-place'), cwd: z.string(), stateRoot: z.string() }),
  z.object({
    kind: z.literal('prepare-folder'),
    folder: z.string(),
    source: z.enum(['new', 'existing']),
    discovery: DiscoverySchema,
  }),
  z.object({ kind: z.literal('undo-folder'), folder: z.string(), made: MadeSchema }),
]);

export type BrainQuestion = z.infer<typeof BrainQuestionSchema>;
export type BrainQuestionKind = BrainQuestion['kind'];

export type FolderPlace =
  | {
      readonly kind: 'found';
      readonly projectRoot: string;
      readonly lockDir: string;
      readonly brainId?: string | undefined;
    }
  | { readonly kind: 'failed'; readonly missing: boolean; readonly detail: string };

export type FolderCheckAnswer =
  | (Extract<LocalBrainFolderCheck, { kind: 'present' }> & {
      readonly place: FolderPlace;
      readonly conversion: BrainConversionStatus | null;
    })
  | {
      readonly kind: 'missing' | 'changed';
      readonly contentRoot: string;
      readonly conversion: BrainConversionStatus | null;
    }
  | {
      readonly kind: 'unreadable';
      readonly contentRoot: string;
      readonly detail: string;
      readonly conversion: BrainConversionStatus | null;
    }
  | { readonly kind: 'no-folder' };

export interface CheckedBrain {
  readonly entry: LocalBrainEntry;
  readonly firstImport?: FirstImportStatus;
}

export interface BrainAnswers {
  readonly records: {
    readonly records: readonly LocalBrainRecord[];
    readonly bindingRefusal?: string;
  };
  readonly entry: {
    readonly checked: CheckedBrain | null;
    readonly binding?: CheckedImport['binding'];
  };
  readonly lookup: LocalBrainLookup;
  readonly folder: FolderCheckAnswer;
  readonly place: FolderPlace;
  readonly 'real-path': { readonly path: string | null };
  readonly 'name-candidates': {
    readonly candidates: readonly LocalBrainNameCandidate[];
    readonly bindingRefusal?: string;
  };
  readonly 'name-brains': {
    readonly result: BackfillLocalBrainsResult;
    readonly bindingRefusal?: string;
  };
  readonly 'starting-place': StartingPlace;
  readonly 'prepare-folder': FolderPreparation;
  readonly 'undo-folder': { readonly undone: boolean };
}

export type BrainAnswer<Kind extends BrainQuestionKind> = BrainAnswers[Kind];

const PlaceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('found'),
    projectRoot: z.string(),
    lockDir: z.string(),
    brainId: z.string().optional(),
  }),
  z.object({ kind: z.literal('failed'), missing: z.boolean(), detail: z.string() }),
]);

const ConversionSchema = z.custom<BrainConversionStatus>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { projectUrl?: unknown }).projectUrl === 'string',
);

const FirstImportSchema = z.enum(['running', 'not-running', 'unreadable']);

const DIRECTORY_COMPARISONS = {
  'full-match': 'full-match',
  'same-without-second-part': 'same-without-second-part',
  different: 'different',
  'cannot-tell': 'cannot-tell',
} as const satisfies { readonly [Comparison in BrainDirectoryComparison]: Comparison };

const CheckedSchema = z.object({
  entry: EntrySchema,
  firstImport: FirstImportSchema.optional(),
});

export const BRAIN_ANSWER_SCHEMAS: {
  readonly [Kind in BrainQuestionKind]: z.ZodType<BrainAnswers[Kind]>;
} = {
  records: z.object({
    records: z.array(z.custom<LocalBrainRecord>(withKind)),
    bindingRefusal: z.string().optional(),
  }),
  entry: z.object({ checked: CheckedSchema.nullable(), binding: BindingSchema.optional() }),
  lookup: z.custom<LocalBrainLookup>(withKind),
  folder: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('present'),
      contentRoot: z.string(),
      directoryIdentity: z.enum(DIRECTORY_COMPARISONS),
      identity: z.object({ device: z.string(), inode: z.string(), birth: z.string() }),
      place: PlaceSchema,
      conversion: ConversionSchema.nullable(),
    }),
    z.object({
      kind: z.enum(['missing', 'changed']),
      contentRoot: z.string(),
      conversion: ConversionSchema.nullable(),
    }),
    z.object({
      kind: z.literal('unreadable'),
      contentRoot: z.string(),
      detail: z.string(),
      conversion: ConversionSchema.nullable(),
    }),
    z.object({ kind: z.literal('no-folder') }),
  ]),
  place: PlaceSchema,
  'real-path': z.object({ path: z.string().nullable() }),
  'name-candidates': z.object({
    candidates: z.array(z.object({ projectId: ResourceIdSchemas.brain, rootPath: z.string() })),
    bindingRefusal: z.string().optional(),
  }),
  'name-brains': z.object({
    result: z.object({
      named: z.number(),
      failed: z.array(
        z.object({
          projectId: ResourceIdSchemas.brain,
          message: z.string(),
          code: z.string().optional(),
        }),
      ),
    }),
    bindingRefusal: z.string().optional(),
  }),
  'starting-place': z.object({
    cwd: z.string(),
    unimported: z.string().optional(),
    synced: z
      .object({ projectUrl: z.string(), projectId: z.string(), folder: z.string() })
      .optional(),
  }),
  'prepare-folder': z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('not-a-folder') }),
    z.object({ kind: z.literal('missing') }),
    z.object({ kind: z.literal('not-empty') }),
    z.object({ kind: z.literal('unreadable'), detail: z.string() }),
    z.object({ kind: z.literal('owner-unreadable'), detail: z.string() }),
    z.object({ kind: z.literal('not-created'), detail: z.string() }),
    z.object({ kind: z.literal('setup-failed'), detail: z.string(), undone: z.boolean() }),
    z.object({ kind: z.literal('brain'), brainId: z.string(), projectRoot: z.string() }),
    z.object({ kind: z.literal('cloud-folder'), folder: z.string(), projectUrl: z.string() }),
    z.object({ kind: z.literal('inside-brain'), projectDir: z.string() }),
    z.object({ kind: z.literal('unsafe'), reason: RejectionReasonSchema }),
    z.object({ kind: z.literal('ready'), projectRoot: z.string(), made: MadeSchema }),
  ]),
  'undo-folder': z.object({ undone: z.boolean() }),
};

export const AskedSchema = z.object({ id: z.number().int(), question: BrainQuestionSchema });

export const AnsweredSchema = z.union([
  z.object({ id: z.number().int(), failed: z.literal(true) }),
  z.object({ id: z.number().int(), answer: z.unknown() }),
]);

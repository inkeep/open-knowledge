import * as z from 'zod';
import { MANAGED_ARTIFACT_SCOPES } from '../../constants/cc1.ts';
import {
  SKILL_MOVE_STATE_CODES,
  SKILL_RETENTION_LEDGER_CODES,
  SKILL_SOURCE_STATE_CODES,
} from '../../public-api/errors/causes/skill-move-fields.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { readSnakeCaseEnumValue, responseEnum } from '../../public-api/response-enum.ts';
import { NextCursorSchema } from '../../public-api/schemas.ts';
import { WarningSchema, warningsField } from '../../public-api/warnings.ts';
import { SkillUserTargetEditorSchema } from '../../skill-targets/schema.ts';
import { SkillCompanionBytesSchema } from '../../skills-catalog/companion-bytes.ts';
import {
  SKILL_COMPANION_TEXT_MAX_BYTES,
  SKILL_UNSERVABLE_REASONS,
} from '../../skills-catalog/served-skill.ts';
import { SkillCostTiersSchema } from '../../skills-catalog/skill-cost.ts';
import { isMarkdownSkillFilePath } from '../../util/skill-file-path.ts';
import { refuseRepeatedEntries } from '../collection-changes.ts';
import {
  agentContentField,
  agentIdentityFields,
  checkAgentContent,
  summaryField,
} from './_shared.ts';
import { agentWriteOutcomeWireFields } from './agent-write-outcome.ts';
import { DocNoticeWireSchema } from './doc-notices.ts';
import { LinkedDocumentFields } from './document-read.ts';

export const TagSummaryEntrySchema = z
  .object({
    name: z.string().min(1).meta({
      description: 'Tag name without a leading `#`, such as `guides` or `guides/setup`.',
    }),
    count: z.number().int().nonnegative().meta({
      description: 'Number of documents with this tag or any of its child tags.',
    }),
    isLeaf: z.boolean().meta({
      description:
        'True if no child tags exist under this tag; false for parent-only or branching tags.',
    }),
  })
  .loose();
export type TagSummaryEntry = z.infer<typeof TagSummaryEntrySchema>;

export const TagsListSuccessSchema = z
  .object({
    items: z.array(TagSummaryEntrySchema).meta({
      description:
        'Tags from frontmatter and document text, with the number of documents for each tag. Includes parent tags.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .loose();
export type TagsListSuccess = z.infer<typeof TagsListSuccessSchema>;

export const TagsDocEntrySchema = z
  .object({
    ...LinkedDocumentFields,
    matchingTags: z.array(z.string().min(1)).meta({
      description: 'Tags on this document that match the requested tag or one of its child tags.',
    }),
  })
  .loose();
export type TagsDocEntry = z.infer<typeof TagsDocEntrySchema>;

export const TagsForNameSuccessSchema = z
  .object({
    items: z.array(TagsDocEntrySchema).meta({
      description:
        'Documents with the requested tag or one of its child tags, sorted by path. Each entry lists the matching tags.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .loose();
export type TagsForNameSuccess = z.infer<typeof TagsForNameSuccessSchema>;

export const SkillScopeSchema = z.enum(MANAGED_ARTIFACT_SCOPES);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export { SKILL_NAME_REGEX } from '../../constants/skill-name.ts';

const XML_TAG_REGEX = /<\/?[A-Za-z][^>]*>/;
export function containsXmlTag(s: string): boolean {
  return XML_TAG_REGEX.test(s);
}

export const SkillFrontmatterSchema = z
  .object({
    name: z.string().meta({ description: 'Skill name; the same as the skill folder name.' }),
    description: z
      .string()
      .meta({ description: 'What the skill does and when an agent should use it.' }),
    metadata: z
      .object({
        pack: z.string().meta({ description: 'The group the source skill declares.' }),
      })
      .strict()
      .optional()
      .meta({ description: 'Optional grouping metadata supplied by the skill source.' }),
  })
  .strict();
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export const SkillPayloadSchema = z
  .object({
    name: z.string().min(1),
    scope: SkillScopeSchema,
    path: z.string().min(1),
    frontmatter: SkillFrontmatterSchema,
    body: z.string(),
    files: z
      .array(
        z.object({
          path: z.string().min(1),
          text: z.string().nullable(),
        }),
      )
      .optional(),
    managed: z.boolean().optional(),
  })
  .strict();
export type SkillPayload = z.infer<typeof SkillPayloadSchema>;

export const SkillGetSuccessSchema = z
  .object({
    skill: SkillPayloadSchema,
  })
  .strict();
export type SkillGetSuccess = z.infer<typeof SkillGetSuccessSchema>;

export const SkillOriginSchema = z
  .object({
    source: z.string().min(1).meta({ description: 'The source the skill was imported from.' }),
    publisher: z
      .string()
      .nullable()
      .meta({ description: 'Who publishes the source, or `null` when not recorded.' }),
    skill: z
      .string()
      .nullable()
      .meta({ description: "The skill's name in its source, or `null` when not recorded." }),
    marketplaceUrl: z
      .url()
      .optional()
      .meta({
        description:
          "Web address of the plugin marketplace's repository, for a skill that came from one.",
        examples: ['https://github.com/acme/team-skills'],
      }),
    importedAt: z.string().min(1).meta({ description: 'When the skill was imported.' }),
    autoUpdate: z.boolean().nullable().meta({
      description: 'Whether the skill updates from its source, or `null` when not recorded.',
    }),
  })
  .strict();
export type SkillOrigin = z.infer<typeof SkillOriginSchema>;

export const SkillPluginIdentitySchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Plugin name.' }),
    marketplace: z.string().min(1).meta({ description: 'The marketplace the plugin comes from.' }),
    provider: z
      .string()
      .min(1)
      .meta({ description: 'The agent whose plugin it is, such as `claude`.' }),
    url: z
      .string()
      .nullable()
      .meta({
        description: "Web address of the plugin's repository, or `null` when not known.",
        examples: ['https://github.com/acme/team-skills'],
      }),
  })
  .strict();
export type SkillPluginIdentity = z.infer<typeof SkillPluginIdentitySchema>;

export const SkillsListEntrySchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    scope: SkillScopeSchema,
    path: z.string().min(1),
    canonicalPath: z.string().min(1).optional(),
    filePaths: z.array(z.string()).optional(),
    absolutePath: z.string().min(1).optional(),
    installed: z.boolean(),
    hosts: z.array(z.string()),
    hostQualifier: z.string().optional().meta({
      description:
        'Set on a GLOBAL entry that shares its name with a distinct-content bundle in another host dir AND is not the by-name default: the host id whose root holds THIS bundle. Doc-name builders append it (`__skill__/global/<name>@<host>`) so each same-named bundle keeps its own tab and its own write-back path; the default bundle keeps the stable unqualified name.',
    }),
    driftPaths: z.array(z.string()).optional().meta({
      description:
        'Recorded locations whose on-disk form (copy vs symlink) no longer matches what OpenKnowledge last wrote there — evidence another tool rewrote the path.',
    }),
    hostAliases: z.record(z.string(), z.string()).optional().meta({
      description:
        "Host skills roots that are symlink ALIASES of another location (host id → base-relative target root). An aliased folder is a derived view — no menu row, never a write target; the host's icon rides the target root's row.",
    }),
    conflictHosts: z.array(z.string()).optional().meta({
      description:
        'Hosts whose dir holds a DIFFERENT same-name skill (fork/conflict) — occupied, not this skill.',
    }),
    symlinkedHosts: z.array(z.string()).optional(),
    installableEditors: z.array(z.string()).optional(),
    hubOffered: z.boolean().optional().meta({
      description:
        'Whether the vendor-neutral `.agents/skills` hub is a live destination at this scope on THIS machine, computed by the server. True when the brain already uses the hub OR a host that reads it is installed (`HUB_READER_EDITORS`).',
    }),
    linkMode: z.boolean().optional(),
    customPlacements: z
      .array(z.object({ path: z.string(), mode: z.enum(['copy', 'link']) }).strict())
      .optional(),
    plugin: SkillPluginIdentitySchema.optional(),
    managed: z.boolean().optional(),
    managedVersion: z.string().min(1).optional().meta({
      description:
        'Set on a managed skill in a brain store: the OpenKnowledge version that installed this copy. Absent when the copy carries no version.',
    }),
    managedHash: z.string().min(1).optional().meta({
      description:
        'Set on a managed skill in a brain store: the hash of the skill text OpenKnowledge shipped when it wrote this copy. Absent when the copy records none.',
    }),
    managedContentHash: z.string().min(1).optional().meta({
      description:
        "Set on a managed skill in a brain store: the same hash computed over this copy's current files. It differs from `managedHash` when the copy was edited.",
    }),
    origin: SkillOriginSchema.optional(),
    pack: z.string().optional(),
    modified: z.boolean().optional(),
    revertable: z.boolean().optional(),
    ignored: z.boolean().optional(),
    size: SkillCostTiersSchema.optional(),
    unservableReason: z.enum(SKILL_UNSERVABLE_REASONS).optional().meta({
      description:
        'Set only on a skill the brain MCP will not serve (SEP-2640 naming, size or content rules, or an openknowledge or open-knowledge copy that OpenKnowledge did not install): why agents connected over MCP cannot load it.',
    }),
  })
  .strict();
export type SkillsListEntry = z.infer<typeof SkillsListEntrySchema>;

export const SkillsListSuccessSchema = z
  .object({
    skills: z.array(SkillsListEntrySchema),
    truncated: z.boolean(),
    revision: z.string().min(1).optional(),
  })
  .strict();
export type SkillsListSuccess = z.infer<typeof SkillsListSuccessSchema>;

export const SkillPutRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    name: z.string().meta({ description: 'Managed skill name to create or update.' }),
    host: z.string().min(1).optional(),
    body: agentContentField.optional().meta({
      description:
        'Markdown after the frontmatter in `SKILL.md`. Omit this field to update only the frontmatter.',
    }),
    frontmatter: SkillFrontmatterSchema.meta({
      description: 'SKILL.md frontmatter, written as YAML at the top of the file.',
    }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillPutRequest = z.infer<typeof SkillPutRequestSchema>;

export const SKILL_AUTHORING_WARNING_CODES = [
  'skill_name_vendor_word',
  'skill_body_too_long',
] as const;
export type SkillAuthoringWarningCode = (typeof SKILL_AUTHORING_WARNING_CODES)[number];
const authoringWarningCodesField = z.array(responseEnum(SKILL_AUTHORING_WARNING_CODES)).meta({
  description:
    'Machine-readable codes aligned 1:1 with `warnings` (`warnings[i]` is the display text for `warningCodes[i]`).',
});

const SKILL_HISTORY_WARNING_CODES = ['skill_baseline_not_recorded'] as const;
export const SKILL_IMPORT_WARNING_CODES = [
  ...SKILL_AUTHORING_WARNING_CODES,
  ...SKILL_HISTORY_WARNING_CODES,
] as const;
export type SkillImportWarningCode = (typeof SKILL_IMPORT_WARNING_CODES)[number];
const IMPORT_WARNING_CODES_DESCRIPTION =
  'Machine-readable codes aligned 1:1 with `warnings` (`warnings[i]` is the display text for `warningCodes[i]`). `skill_name_vendor_word` and `skill_body_too_long` describe the imported SKILL.md. `skill_baseline_not_recorded` is about the brain history, not the SKILL.md: the import or update succeeded, but the version it installed was not recorded, so the skill cannot be reverted to that version, and its warning names the step that records it, if one does.';
const importWarningCodesResponseField = z
  .array(responseEnum(SKILL_IMPORT_WARNING_CODES))
  .meta({ description: IMPORT_WARNING_CODES_DESCRIPTION });

const SKILL_IMPORT_PLACEMENT_WARNING_CODES = ['name_conflict', 'linked_folder'] as const;
const SKILL_IMPORT_RECORD_WARNING_CODES = [
  'skill_source_not_recorded',
  'skill_frontmatter_keys_dropped',
  'skill_frontmatter_not_updated',
] as const;
const importedWarningCodesField = z
  .array(
    responseEnum([
      ...SKILL_IMPORT_WARNING_CODES,
      ...SKILL_IMPORT_PLACEMENT_WARNING_CODES,
      ...SKILL_IMPORT_RECORD_WARNING_CODES,
    ]),
  )
  .meta({
    description: `${IMPORT_WARNING_CODES_DESCRIPTION} \`name_conflict\` and \`linked_folder\` come from placing copies of a newly imported skill in the brain's AI tool folders, and mean what they mean for an install: a folder already held a different skill of that name, or a link was on the way to it, so no copy was placed there. Each warning names the folder or the link. \`skill_source_not_recorded\` says where the skill came from could not be recorded, so it cannot be updated from its source; \`skill_frontmatter_keys_dropped\` and \`skill_frontmatter_not_updated\` say the source's SKILL.md frontmatter could not be kept as it was.`,
  });

export const SkillPutSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    path: z.string().min(1).meta({
      description: 'Path of the written SKILL.md; brain-relative for a brain skill.',
    }),
    created: z.boolean().meta({
      description: 'True when this call created the skill; false when it updated an existing one.',
    }),
    warnings: z.array(z.string()).meta({
      description:
        'Non-fatal authoring warnings, such as a vendor word in the name or a body that is too long.',
    }),
    warningCodes: authoringWarningCodesField,
  })
  .strict();
export type SkillPutSuccess = z.infer<typeof SkillPutSuccessSchema>;

export const SkillReimportRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    name: z.string(),
    dryRun: z.boolean().optional(),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillReimportRequest = z.infer<typeof SkillReimportRequestSchema>;

export const SkillReimportSuccessSchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Skill name.' }),
    updated: z.boolean().meta({
      description:
        'Whether the skill was updated. In a dry run, `true` means an update is available.',
    }),
    source: z.string().min(1).meta({ description: 'The source recorded at import.' }),
    localBody: z.string().optional().meta({
      description: 'Installed `SKILL.md` body. Included when a dry run finds an update.',
    }),
    upstreamBody: z.string().optional().meta({
      description: '`SKILL.md` body from the source. Included when a dry run finds an update.',
    }),
    gitTracked: z
      .boolean()
      .optional()
      .meta({ description: 'Whether Git tracks the skill folder, if known.' }),
    warnings: warningsField,
  })
  .strict();
export type SkillReimportSuccess = z.input<typeof SkillReimportSuccessSchema>;

export const SkillRevertSuccessSchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Skill name.' }),
    baselineRef: z
      .string()
      .min(1)
      .meta({ description: 'Installed version that OpenKnowledge restored.' }),
    restoredFiles: z
      .array(z.string())
      .meta({ description: 'Paths of restored files relative to the skill folder.' }),
    warnings: warningsField,
  })
  .strict();
export type SkillRevertSuccess = z.input<typeof SkillRevertSuccessSchema>;

const LINKS_LEFT_ALONE_WARNING_CLAUSE =
  'The rename landed, but a page whose links to the renamed path could not be rewritten keeps its old links: one warning per reason names those pages, and a rewrite that did not run or stopped partway says why. Fix those links by hand.';

const BOOKKEEPING_WARNING_CLAUSE =
  'This member also carries the one bookkeeping failure that does not undo the operation: the content change landed, but a state file this server keeps beside it refused to be rewritten because it could not be read, so the install or import records still describe the old state until an operator repairs that file. Empty when there is nothing to report.';

export const SkillDeleteSuccessSchema = z
  .object({
    existed: z.boolean().meta({
      description: 'Whether the skill existed; false when there was nothing to delete.',
    }),
    path: z.string().min(1).meta({ description: 'Path of the deleted skill folder.' }),
    warnings: z.array(z.string()).meta({
      description: `Not empty when this delete removed a folder a retention record ties to a recovery copy an earlier failed move kept, whose source was never verified unchanged — either because this server verified the deleted folder against the copy that record describes, or because it could not read the folder and so could not confirm either way. Each entry says which of the two it is; neither claims more than the check established. ${BOOKKEEPING_WARNING_CLAUSE}`,
    }),
  })
  .strict();
export type SkillDeleteSuccess = z.infer<typeof SkillDeleteSuccessSchema>;

export const SkillMoveRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    fromName: z.string(),
    toName: z.string(),
    host: z.string().min(1).max(64).optional().meta({
      description:
        'Host folder of the skill to act on when skills with this name live in several, such as `claude` for `.claude/skills`.',
    }),
    body: agentContentField.optional().meta({
      description:
        'New SKILL.md body, the markdown after the frontmatter, written with the rename. Omit it to keep the current body.',
    }),
    frontmatter: SkillFrontmatterSchema.optional().meta({
      description:
        'SKILL.md frontmatter to write with the rename; its `description` replaces the current one and `name` is always the new name. Omit it to keep the current description.',
    }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillMoveRequest = z.infer<typeof SkillMoveRequestSchema>;

export const SkillMoveSuccessSchema = z
  .object({
    from: z.string().min(1).meta({ description: 'Path of the skill folder before the rename.' }),
    to: z.string().min(1).meta({ description: 'Path of the skill folder after the rename.' }),
    committed: z.boolean().meta({
      description:
        'On a local brain, true when the skill folder was tracked by git and renamed with `git mv`, false when it was renamed on disk only. Always true on a Cloud brain.',
    }),
    warnings: z.array(z.string()).meta({
      description: `Not empty when the rename itself completed but something beside it did not. ${LINKS_LEFT_ALONE_WARNING_CLAUSE} ${BOOKKEEPING_WARNING_CLAUSE}`,
    }),
  })
  .strict();
export type SkillMoveSuccess = z.infer<typeof SkillMoveSuccessSchema>;

export {
  SKILL_MOVE_STATE_CODES,
  SKILL_RETENTION_LEDGER_CODES,
  SKILL_SOURCE_STATE_CODES,
  SkillMoveStateSchema,
  SkillRetentionLedgerSchema,
} from '../../public-api/errors/causes/skill-move-fields.ts';

export type SkillMoveStateCode = (typeof SKILL_MOVE_STATE_CODES)[number];

export function isSkillMoveStateCode(value: unknown): value is SkillMoveStateCode {
  return typeof value === 'string' && (SKILL_MOVE_STATE_CODES as readonly string[]).includes(value);
}

export type SkillSourceStateCode = (typeof SKILL_SOURCE_STATE_CODES)[number];

export function isSkillSourceStateCode(value: unknown): value is SkillSourceStateCode {
  return (
    typeof value === 'string' && (SKILL_SOURCE_STATE_CODES as readonly string[]).includes(value)
  );
}

export type SkillRetentionLedgerCode = (typeof SKILL_RETENTION_LEDGER_CODES)[number];

export function isSkillRetentionLedgerCode(value: unknown): value is SkillRetentionLedgerCode {
  return (
    typeof value === 'string' && (SKILL_RETENTION_LEDGER_CODES as readonly string[]).includes(value)
  );
}

export const SKILL_MOVE_RETAINED_DESTINATION: Record<SkillMoveStateCode, boolean> = {
  nothing_written: false,
  destination_removed: false,
  destination_stray: false,
  destination_retained: true,
  destination_retained_blocking: true,
  destination_unreadable: false,
  partially_applied: false,
};

export function isSkillMoveRetainedDestinationCode(value: SkillMoveStateCode): boolean {
  return SKILL_MOVE_RETAINED_DESTINATION[value];
}

interface SkillMoveFailureFields {
  moveState?: SkillMoveStateCode;
  sourceState?: SkillSourceStateCode;
  retentionLedger?: SkillRetentionLedgerCode;
}

export type SkillMoveFailureOutcome =
  | ({ kind: 'coherent' } & SkillMoveFailureFields)
  | ({ kind: 'unverified' } & SkillMoveFailureFields);

export function interpretSkillMoveFailure(body: unknown): SkillMoveFailureOutcome {
  const fields: Record<string, unknown> =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const rawMoveState = fields.moveState;
  const rawSourceState = fields.sourceState;
  const rawRetentionLedger = fields.retentionLedger;
  if (
    rawMoveState === undefined &&
    rawSourceState === undefined &&
    rawRetentionLedger === undefined
  ) {
    return { kind: 'coherent' };
  }
  const moveState = readSnakeCaseEnumValue(SKILL_MOVE_STATE_CODES, rawMoveState);
  const sourceState = isSkillSourceStateCode(rawSourceState) ? rawSourceState : undefined;
  const retentionLedger = readSnakeCaseEnumValue(SKILL_RETENTION_LEDGER_CODES, rawRetentionLedger);
  const decoded: SkillMoveFailureFields = {
    ...(moveState !== undefined ? { moveState } : {}),
    ...(sourceState !== undefined ? { sourceState } : {}),
    ...(retentionLedger !== undefined ? { retentionLedger } : {}),
  };
  const unrecognized =
    (rawMoveState !== undefined && moveState === undefined) ||
    (rawSourceState !== undefined && sourceState === undefined) ||
    (rawRetentionLedger !== undefined && retentionLedger === undefined);
  if (unrecognized || moveState === undefined) return { kind: 'unverified', ...decoded };
  const coherent = isSkillMoveRetainedDestinationCode(moveState)
    ? sourceState !== undefined && retentionLedger === undefined
    : moveState === 'nothing_written'
      ? sourceState === undefined
      : sourceState === undefined && retentionLedger === undefined;
  return coherent ? { kind: 'coherent', ...decoded } : { kind: 'unverified', ...decoded };
}

export const UNREADABLE_WARNINGS_TEXT =
  'The server reported warnings in a shape this build does not recognise; treat this result as unverified.';

function warningText(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  const parsed = WarningSchema.safeParse(entry);
  return parsed.success ? parsed.data.detail : undefined;
}

export function normalizeApiWarnings(value: unknown): string[] {
  if (value === undefined) return [];
  const unreadable = UNREADABLE_WARNINGS_TEXT;
  if (!Array.isArray(value)) return [unreadable];
  const warnings = value.map(warningText).filter((entry) => entry !== undefined);
  return warnings.length === value.length ? warnings : [...warnings, unreadable];
}

export const SkillDuplicateRequestSchema = z
  .object({
    scope: SkillScopeSchema,
    name: z.string(),
    toName: z.string(),
    host: z.string().min(1).max(64).optional().meta({
      description:
        'Host folder of the skill to act on when skills with this name live in several, such as `claude` for `.claude/skills`.',
    }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillDuplicateRequest = z.infer<typeof SkillDuplicateRequestSchema>;

export const SkillDuplicateSuccessSchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Name of the new copy.' }),
  })
  .strict();
export type SkillDuplicateSuccess = z.infer<typeof SkillDuplicateSuccessSchema>;

const SKILL_FILE_KINDS = ['reference', 'script', 'file'] as const;
export const SkillFileKindSchema = z.enum(SKILL_FILE_KINDS);
export type SkillFileKind = z.infer<typeof SkillFileKindSchema>;
const SKILL_FILE_KIND_DESCRIPTION =
  '`reference` for a file under `references/` or SKILL.md itself, `script` for a file under `scripts/`, and `file` for any other file.';
const skillFileKindResponseField = responseEnum(SKILL_FILE_KINDS, {
  description: SKILL_FILE_KIND_DESCRIPTION,
});
const skillFilePathField = z
  .string()
  .min(1)
  .meta({ description: 'Path of the file inside the skill folder.' });

export function refuseSkillFileContentControls(
  value: { readonly path: string; readonly content: string },
  context: z.RefinementCtx,
): void {
  if (isMarkdownSkillFilePath(value.path)) checkAgentContent(value.content, context, ['content']);
}

export const SkillFilePutRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    name: z.string(),
    host: z.string().min(1).optional(),
    path: z.string().min(1),
    content: z
      .string()
      .meta({ description: 'Full text of the file, replacing any current content.' }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict()
  .superRefine(refuseSkillFileContentControls);
export type SkillFilePutRequest = z.infer<typeof SkillFilePutRequestSchema>;

const STORED_COMPANION_TEXT_LIMIT = `${SKILL_COMPANION_TEXT_MAX_BYTES / (1024 * 1024)} MiB`;

const CREATE_ONLY_DESCRIPTION =
  'When true, the write only creates the file: when a file already exists at the path, the write is refused with 409 and problem type `urn:openknowledge:error:document-already-exists`, and that file is left untouched.';

export const BrainSkillFilePutRequestSchema = SkillFilePutRequestSchema.safeExtend({
  base: z
    .string()
    .optional()
    .meta({
      description: `Text of the file when this edit started. When the file has changed since, the save is refused with 409 and writes nothing. A companion kept as a stored file reads back with its UTF-8 text, which is its base. In a cloud brain one over ${STORED_COMPANION_TEXT_LIMIT} reads back with no text, so for it the base is the UTF-8 decoding of a bytes read.`,
    }),
  createOnly: z.boolean().optional().meta({
    description: CREATE_ONLY_DESCRIPTION,
  }),
});
export type BrainSkillFilePutRequest = z.infer<typeof BrainSkillFilePutRequestSchema>;

export const SkillFilePutSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    path: skillFilePathField,
    created: z.boolean().meta({
      description: 'True when this call created the file; false when it replaced an existing one.',
    }),
    kind: skillFileKindResponseField,
    content: z.boolean().meta({
      description:
        'True when the file was written as a brain document, with history and attribution; false when it was written straight to disk.',
    }),
  })
  .strict();
export type SkillFilePutSuccess = z.infer<typeof SkillFilePutSuccessSchema>;

export const MachineSkillFilePutRequestSchema = SkillFilePutRequestSchema.safeExtend({
  base: z.string().optional().meta({
    description:
      'Text of the file when this edit started. When the file has changed since, the outside change is merged in or kept rather than overwritten.',
  }),
  createOnly: z.boolean().optional().meta({
    description: CREATE_ONLY_DESCRIPTION,
  }),
});
export type MachineSkillFilePutRequest = z.infer<typeof MachineSkillFilePutRequestSchema>;

export const MachineSkillFilePutSuccessSchema = SkillFilePutSuccessSchema.extend({
  notice: DocNoticeWireSchema.optional().meta({
    description: 'What happened to a version of the file that changed outside while it was edited.',
  }),
});
export type MachineSkillFilePutSuccess = z.infer<typeof MachineSkillFilePutSuccessSchema>;

export const SkillFileRenameRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    name: z.string(),
    from: z.string().min(1),
    to: z.string().min(1),
    host: z.string().min(1).max(64).optional().meta({
      description:
        'Host folder of the skill to act on when skills with this name live in several, such as `claude` for `.claude/skills`.',
    }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillFileRenameRequest = z.infer<typeof SkillFileRenameRequestSchema>;

export const SkillFileRenameSuccessSchema = z
  .object({
    from: z
      .string()
      .min(1)
      .meta({ description: 'Path of the file inside the skill folder before the move.' }),
    to: z
      .string()
      .min(1)
      .meta({ description: 'Path of the file inside the skill folder after the move.' }),
    fromDocumentPath: z.string().optional().meta({
      description:
        'Brain-relative path of the document before the move, with its extension, such as `.agents/skills/demo/references/a.md`. Sent only when the file is a brain markdown file under `references/`.',
    }),
    toDocumentPath: z.string().optional().meta({
      description:
        'Brain-relative path of the document after the move, with its extension. Sent only when the file is a brain markdown file under `references/`.',
    }),
    warnings: warningsField,
  })
  .strict();
export type SkillFileRenameSuccess = z.input<typeof SkillFileRenameSuccessSchema>;

export const SkillFileGetSuccessSchema = z
  .strictObject({
    path: skillFilePathField,
    kind: skillFileKindResponseField,
    text: z.string().meta({
      description: `Contents decoded as UTF-8. Empty for a companion kept as a stored file whose bytes are not valid UTF-8 or, in a cloud brain, that is over ${STORED_COMPANION_TEXT_LIMIT}.`,
    }),
    asset: z
      .strictObject({
        size: z.number().int().nonnegative(),
        digest: z.string(),
        downloadPath: z.string().meta({
          description:
            'Encoded brain-relative asset path with a leading slash. A local host serves the file at the brain base URL followed by this path. OpenKnowledge Cloud does not: decode the path once, drop the leading slash, URL-encode the result as the `path` query value, and request `GET /v1/brains/{brainId}/assets/download` (`brains_assets_path_download`).',
        }),
      })
      .optional()
      .meta({ description: 'Metadata for a companion kept as a stored file.' }),
    base64: SkillCompanionBytesSchema.shape.base64.optional(),
    sha256: SkillCompanionBytesSchema.shape.sha256.optional(),
  })
  .meta({
    description:
      'One skill file. A companion kept as a stored file carries asset metadata; a bytes read carries the encoded bytes.',
  });
export type SkillFileGetSuccess = z.infer<typeof SkillFileGetSuccessSchema>;

export const MachineSkillFileGetSuccessSchema = SkillFileGetSuccessSchema.extend({
  revision: z.string().min(1).meta({
    description:
      'Hash of `text`. Sent back as the `revision` query parameter, a read answers 204 with no body while the file still has this text.',
  }),
});
export type MachineSkillFileGetSuccess = z.infer<typeof MachineSkillFileGetSuccessSchema>;

export const SkillFileDeleteSuccessSchema = z
  .object({
    path: skillFilePathField,
    existed: z.boolean().meta({
      description: 'Whether the file existed; false when there was nothing to delete.',
    }),
    kind: skillFileKindResponseField,
  })
  .strict();
export type SkillFileDeleteSuccess = z.infer<typeof SkillFileDeleteSuccessSchema>;

export const SkillHostIdArgSchema = z.union([SkillUserTargetEditorSchema, z.literal('agents')]);
export type SkillHostIdArg = z.infer<typeof SkillHostIdArgSchema>;

export const SkillRootPathSchema = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.startsWith('~') && !/^[A-Za-z]:/.test(p), {
    error: 'a custom root is base-relative (e.g. ".tim/skills"), not absolute or ~-prefixed',
  })
  .refine((p) => p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'), {
    error: 'a custom root may not contain "..", "." or empty path segments',
  })
  .refine((p) => p.includes('/'), {
    error: 'a custom root is a path (e.g. ".tim/skills") — bare editor names are host ids',
  });

export const SkillLocationIdSchema = z.union([SkillHostIdArgSchema, SkillRootPathSchema]);
export type SkillLocationId = z.infer<typeof SkillLocationIdSchema>;

interface SkillInstallOperations {
  readonly targets?: unknown;
  readonly add?: unknown;
  readonly remove?: unknown;
  readonly source?: unknown;
  readonly setSource?: unknown;
  readonly place?: unknown;
  readonly unplace?: unknown;
  readonly convert?: unknown;
  readonly fork?: { readonly action: string; readonly toName?: string };
}

export function refuseConflictingSkillInstall(
  b: SkillInstallOperations,
  context: z.RefinementCtx,
): void {
  const refuse = (message: string) => context.addIssue({ code: 'custom', message });
  if (b.targets !== undefined && (b.add !== undefined || b.remove !== undefined))
    refuse('`targets` is set-exact; `add`/`remove` are additive — use one style per call');
  refuseRepeatedEntries(
    context,
    'host',
    ['add', Array.isArray(b.add) ? b.add : []],
    ['remove', Array.isArray(b.remove) ? b.remove : []],
  );
  if (
    b.fork !== undefined &&
    (b.targets !== undefined ||
      b.add !== undefined ||
      b.remove !== undefined ||
      b.source !== undefined ||
      b.setSource !== undefined)
  )
    refuse('`fork` is its own operation — run it in a separate call');
  if (b.fork?.action === 'rename' && b.fork.toName === undefined)
    refuse('`fork.rename` requires `toName`');
  if (b.source !== undefined && (b.add !== undefined || b.remove !== undefined))
    refuse('a `source` move is its own operation — run it in a separate call from `add`/`remove`');
  if (
    [
      b.targets !== undefined || b.add !== undefined || b.remove !== undefined,
      b.place !== undefined,
      b.unplace !== undefined,
      b.convert !== undefined,
      b.source !== undefined || b.setSource !== undefined,
      b.fork !== undefined,
    ].filter(Boolean).length > 1
  )
    refuse(
      'one operation per call — membership (`targets`/`add`/`remove`), `place`, `unplace`, `convert`, `source`, and `fork` are mutually exclusive',
    );
}

export const SkillInstallRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    name: z.string(),
    host: z.string().min(1).optional(),
    targets: z.array(SkillHostIdArgSchema).optional().meta({
      description:
        'SET-EXACT install targets (editor ids, plus "agents" for the .agents hub — in-place skills only): the COMPLETE resulting host set. Omit to use brain-configured editors; pass [] to uninstall everywhere. Stateless callers should prefer `add`/`remove`.',
    }),
    add: z.array(SkillLocationIdSchema).optional().meta({
      description:
        'Locations to ADD the skill to (everything else untouched). Editor ids fan out a managed copy/symlink; a custom root path (".tim/skills") places the bundle there.',
    }),
    remove: z.array(SkillLocationIdSchema).optional().meta({
      description:
        "Locations to REMOVE the skill from (lossless only — a hand-edited fork is refused, never deleted). The skill's real folder cannot be removed.",
    }),
    mode: z.enum(['copy', 'link']).optional().meta({
      description:
        '"link": one real folder (the source); every other location becomes a symlink to it. "copy": independent real folders, refreshed from the source until hand-edited (a hand-edit forks that copy). Converts existing locations losslessly. Omit to follow the form the skill already uses.',
    }),
    source: z.literal('agents').optional().meta({
      description:
        "Moves the skill's real folder into `.agents/skills` and leaves a link at the old path.",
    }),
    linkMode: z.boolean().optional(),
    setSource: z.string().min(1).optional(),
    place: z
      .object({
        dir: z.string().min(1).meta({
          description:
            'Brain-relative directory the bundle dir is created under (e.g. ".windsurf/skills").',
        }),
        mode: z.enum(['copy', 'link']),
      })
      .strict()
      .optional(),
    convert: z
      .object({
        target: SkillLocationIdSchema.meta({
          description:
            'The installed location to convert — an editor id, "agents", or a recorded custom placement path.',
        }),
        mode: z.enum(['copy', 'link']).meta({
          description:
            '"link": replace this location with a symlink to the source. "copy": replace it with an independent real folder.',
        }),
      })
      .strict()
      .optional(),
    unplace: z
      .object({
        path: z.string().min(1).meta({
          description: 'The recorded placement bundle path (e.g. ".windsurf/skills/my-skill").',
        }),
      })
      .strict()
      .optional(),
    ...agentIdentityFields,
    summary: summaryField,
    fork: z
      .object({
        editor: z.string().min(1),
        action: z.enum(['align', 'make-source', 'rename']),
        toName: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine(refuseConflictingSkillInstall);
export type SkillInstallRequest = z.infer<typeof SkillInstallRequestSchema>;

export const SKILL_INSTALL_WARNING_CODES = [
  'no_targets',
  'scripts_present',
  'name_conflict',
  'no_description',
  'skill_fork_name_unpatched',
  'place_path_invalid',
  'place_fork_refused',
  'links_not_permitted',
  'linked_folder',
] as const;
export type SkillInstallWarningCode = (typeof SKILL_INSTALL_WARNING_CODES)[number];

export const SkillInstallSuccessSchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Managed skill name installed or uninstalled.' }),
    hosts: z.array(z.string()).meta({
      description:
        'Editor ids the skill is projected into after the operation; [] is expected after uninstall.',
    }),
    scripts: z.boolean().meta({
      description: 'True when the skill ships executable scripts, projected but never run.',
    }),
    warnings: z
      .array(z.string())
      .meta({ description: 'Non-fatal install/uninstall warnings from target projection.' }),
    warningCodes: z
      .array(responseEnum(SKILL_INSTALL_WARNING_CODES))
      .meta({ description: 'Machine-readable warning codes aligned with `warnings`.' }),
    placedAt: z.string().nullable().meta({
      description:
        'Brain-relative folder the skill was copied or linked into when the request placed it in a folder of its choosing, else `null`.',
    }),
    sourceMovedTo: z.string().nullable().meta({
      description:
        "Folder the skill's source copy moved to, relative to the brain, when the change moved it to another host folder, else `null`.",
    }),
  })
  .strict();
export type SkillInstallSuccess = z.infer<typeof SkillInstallSuccessSchema>;

export type {
  SearchRequest,
  SearchResultEntry,
  SearchScope,
  SearchSuccess,
} from './search.ts';
export {
  SearchRequestSchema,
  SearchResultEntrySchema,
  SearchSuccessSchema,
} from './search.ts';

export const SkillImportRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    source: z.string().min(1).meta({
      description:
        'External skill source: full skills.sh skill-page URL (https://www.skills.sh/<owner>/<repo>/<skill>, or https://www.skills.sh/site/<hostname>/<skill> for a website catalog), GitHub owner/repo[/subpath], git URL, or local/file path.',
    }),
    skill: z
      .string()
      .min(1)
      .optional()
      .meta({ description: 'Specific skill name to import from a multi-skill source.' }),
    install: z.boolean().optional().meta({
      description:
        'Ignored: an import lands only in `.agents/skills` and never links or copies the skill into an agent folder. Install it explicitly afterwards to place it elsewhere.',
    }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillImportRequest = z.infer<typeof SkillImportRequestSchema>;

export const SKILLS_IMPORT_BULK_MAX = 100;

export const SkillsImportBulkRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    source: z.string().min(1).meta({
      description:
        'External skill source: full skills.sh skill-page URL, GitHub owner/repo[/subpath], git URL, or local/file path.',
    }),
    skills: z
      .array(z.string().min(1))
      .min(1)
      .max(SKILLS_IMPORT_BULK_MAX)
      .meta({ description: 'Skill names to import from the source.' }),
    install: z.boolean().optional().meta({
      description:
        'Ignored: an import lands only in `.agents/skills` and never links or copies the skill into an agent folder.',
    }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillsImportBulkRequest = z.infer<typeof SkillsImportBulkRequestSchema>;

export const SkillImportBulkResultSchema = z
  .object({
    requested: z.string(),
    status: z.enum(['imported', 'already-imported', 'not-found', 'failed']),
    name: z.string().optional(),
    warnings: z.array(z.string()),
    warningCodes: importedWarningCodesField,
    error: z.string().optional(),
  })
  .loose();
export type SkillImportBulkResult = z.infer<typeof SkillImportBulkResultSchema>;

export const SkillsImportBulkSuccessSchema = z
  .object({
    results: z.array(SkillImportBulkResultSchema),
    imported: z.number(),
    alreadyImported: z.number(),
    failed: z.number(),
  })
  .loose();
export type SkillsImportBulkSuccess = z.infer<typeof SkillsImportBulkSuccessSchema>;

export const SkillsReimportBulkRequestSchema = z
  .object({
    scope: SkillScopeSchema.default('project'),
    names: z
      .array(z.string().min(1))
      .min(1)
      .max(SKILLS_IMPORT_BULK_MAX)
      .meta({ description: 'Managed skill names to refresh from their recorded upstreams.' }),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .strict();
export type SkillsReimportBulkRequest = z.infer<typeof SkillsReimportBulkRequestSchema>;

export const SkillReimportBulkResultSchema = z
  .object({
    requested: z.string(),
    status: z.enum(['updated', 'up-to-date', 'not-found', 'failed']),
    source: z.string().optional(),
    warnings: z.array(z.string()),
    warningCodes: importWarningCodesResponseField,
    error: z.string().optional(),
  })
  .loose();
export type SkillReimportBulkResult = z.infer<typeof SkillReimportBulkResultSchema>;

export const SkillsReimportBulkSuccessSchema = z
  .object({
    results: z.array(SkillReimportBulkResultSchema),
    updated: z.number(),
    upToDate: z.number(),
    failed: z.number(),
  })
  .loose();
export type SkillsReimportBulkSuccess = z.infer<typeof SkillsReimportBulkSuccessSchema>;

export const SkillImportProvenanceSchema = z
  .object({
    source: z.string(),
    ref: z.string().nullable(),
    contentHash: z.string(),
    publisher: z.string().nullable(),
  })
  .loose();
export type SkillImportProvenance = z.infer<typeof SkillImportProvenanceSchema>;

export const SkillImportSuccessSchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Managed skill name created or matched.' }),
    path: z
      .string()
      .min(1)
      .meta({ description: 'Store-relative path to the imported skill source.' }),
    created: z.boolean().meta({ description: 'True when this request created new source files.' }),
    alreadyImported: z.boolean().meta({
      description: 'True when no files changed because identical content was already present.',
    }),
    collisionRenamedFrom: z.string().nullable().meta({
      description:
        'Always `null`: an import whose name another skill already uses is refused with 409 and writes nothing.',
    }),
    provenance: SkillImportProvenanceSchema.meta({
      description: 'Where the skill was imported from and a hash of its imported files.',
    }),
    warnings: z
      .array(z.string())
      .meta({ description: 'Non-fatal import warnings, such as skipped unsupported files.' }),
    warningCodes: importedWarningCodesField,
  })
  .loose();
export type SkillImportSuccess = z.infer<typeof SkillImportSuccessSchema>;

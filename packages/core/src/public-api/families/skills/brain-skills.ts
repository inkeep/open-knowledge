import * as z from 'zod';
import { FrontmatterListChangesSchema } from '../../../frontmatter/schema.ts';
import { FolderIdSchema } from '../../../schemas/api/file-item-fields.ts';
import {
  containsXmlTag,
  SkillHostIdArgSchema,
  SkillPutRequestSchema,
} from '../../../schemas/api/tags-search.ts';
import {
  AGENT_SKILL_NAME_RE,
  SKILL_SERVE_MAX_BYTES,
  type SkillUnservableReason,
} from '../../../skills-catalog/served-skill.ts';
import { SkillCostTiersSchema } from '../../../skills-catalog/skill-cost.ts';
import { AGENT_IDENTITY_HEADERS } from '../../agent-headers.ts';
import { procedure } from '../../define.ts';
import { causes } from '../../errors/causes/index.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from '../../list-count.ts';
import { bodyNamingAnyOf } from '../../request-body.ts';
import { responseEnum } from '../../response-enum.ts';
import { carryingMeta } from '../../schema-meta.ts';
import {
  booleanQuery,
  CursorSchema,
  detailedInputHeaders,
  LimitSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
} from '../../schemas.ts';
import { PublicTrashEntrySchema } from '../../trash-entries.ts';
import { warningsField } from '../../warnings.ts';
import { PropertyValueSchema } from '../document-edits.ts';
import {
  BrainPathSchema,
  brainBase,
  brainEditAction,
  brainReadPermission,
  brainRef,
  changeSummary,
  fileChangeIdempotencyKey,
  keyedChangeErrors,
  notFoundError,
  operationTooLarge,
  skillFilesAction,
} from '../shared.ts';

export const skillCommitErrors = {
  NOT_FOUND: notFoundError,
  ...operationTooLarge,
  ...causes(
    'RESERVED_DOCUMENT_NAME',
    'PATH_ESCAPE',
    'DOCUMENT_ALREADY_EXISTS',
    'NAME_COLLISION',
    'CONCURRENT_OPERATION',
    'CONCURRENT_OVERWRITE_REFUSED',
    'VERSION_UNREADABLE',
    'HISTORY_UNAVAILABLE',
    'STORAGE_ERROR',
    'STORAGE_FULL',
  ),
} as const;

const skillsBase = `${brainBase}/skills`;
const skillBase = `${skillsBase}/{name}`;

export const SkillNameSchema = z.string().min(1).max(64);
export const WritableSkillNameSchema = SkillNameSchema.regex(AGENT_SKILL_NAME_RE);
export const WRITABLE_NAME_RULE = 'lowercase letters and digits, with single hyphens between them';

export const skillName = SkillNameSchema.meta({
  description: 'Name of the folder that contains `SKILL.md`.',
});
export const writableSkillName = WritableSkillNameSchema.meta({
  description: `Name of the folder that contains \`SKILL.md\`. Use ${WRITABLE_NAME_RULE}.`,
});
const skillRef = { ...brainRef, name: skillName };
const writableSkillRef = { ...brainRef, name: writableSkillName };
const _filePath = BrainPathSchema.meta({
  description: 'Path of the file inside the skill folder.',
});

const WRITE_RULE = 'Changes the copy `brains_skills_get` shows, unless `folderId` names another.';

export const skillCopyField = FolderIdSchema.optional().meta({
  description:
    'Folder ID of the copy to use, such as the `folderId` of one of the skill’s `forks`. Omit it for the listed copy. A folder without this skill answers `404`.',
});

const SkillFrontmatterInputSchema = z
  .object({
    name: WritableSkillNameSchema.optional().meta({
      description: 'If provided, the name must match `name` in the path.',
    }),
    description: z
      .string()
      .max(1024)
      .meta({ description: 'What the skill does and when an agent should use it.' }),
  })
  .catchall(PropertyValueSchema)
  .meta({
    description:
      'All frontmatter for `SKILL.md`. The name defaults to the path name. Omitted properties are removed.',
  });

const BrainSkillFileSchema = z
  .strictObject({
    path: z.string().min(1).meta({
      description:
        'Path of the file, relative to the skill folder. `SKILL.md` is the skill itself.',
    }),
    text: z.string().nullable().meta({
      description:
        'File contents, or `null` for an asset. To get a download link, call `brains_assets_lookup` with the path relative to the brain and `includeDownloadLink: true`.',
    }),
  })
  .meta({ id: 'BrainSkillFile', description: 'A file in a brain skill.' });

const BrainSkillForkSchema = z
  .strictObject({
    host: z.string().min(1).meta({
      description: 'Host ID of the AI tool with a different copy, such as `claude`.',
    }),
    path: z.string().min(1).meta({ description: "Brain-relative path of that copy's SKILL.md." }),
    description: z.string().nullable().meta({
      description: 'The copy’s `description` from frontmatter, or `null` if absent.',
    }),
    folderId: FolderIdSchema.nullable().optional().meta({
      'x-openknowledge-omitted-when': 'not_supported',
      description:
        'Folder ID of that copy, to pass as `folderId` to read or change it, or `null` when the server keeps no folder IDs or the copy moved during the read. Omitted for Global skills, which pick a copy by `host`.',
    }),
  })
  .meta({
    id: 'BrainSkillFork',
    description: 'A copy of a skill with different content in another tool folder.',
  });

type SnakeCase<S extends string> = S extends `${infer Head}-${infer Tail}`
  ? `${Head}_${SnakeCase<Tail>}`
  : S;
export type BrainSkillUnservableReason = SnakeCase<SkillUnservableReason>;

export const BRAIN_SKILL_UNSERVABLE_REASONS = [
  'reserved_name',
  'name_missing',
  'description_missing',
  'name_invalid',
  'name_mismatch',
  'description_too_long',
  'license_invalid',
  'compatibility_invalid',
  'metadata_invalid',
  'allowed_tools_invalid',
  'binary_asset',
  'too_many_files',
  'too_large',
] as const satisfies readonly BrainSkillUnservableReason[];

const BrainSkillOriginSchema = z
  .strictObject({
    source: z.string().min(1).meta({ description: 'The source the skill was imported from.' }),
    publisher: z
      .string()
      .nullable()
      .meta({ description: 'Who publishes the source, or `null` if unrecorded.' }),
    skill: z
      .string()
      .nullable()
      .meta({ description: 'The skill’s name in its source, or `null` if unrecorded.' }),
    marketplaceUrl: z.string().nullable().meta({
      description: 'Plugin marketplace repository URL, or `null` for other sources.',
    }),
    importedAt: z.iso.datetime().meta({ description: 'When the skill was imported.' }),
    autoUpdate: z.boolean().nullable().meta({
      description: 'Whether the skill auto-updates from its source, or `null` if unrecorded.',
    }),
  })
  .meta({
    id: 'BrainSkillOrigin',
    description:
      'Import source, date and update preference. Local brains also report the source for built-in skills and copies of plugin skills. Returns `null` for original skills and skills inside installed plugins.',
  });

export const BrainSkillPluginSchema = z
  .strictObject({
    name: z.string().min(1).meta({ description: 'Plugin name.' }),
    marketplace: z.string().min(1).meta({ description: 'The marketplace the plugin comes from.' }),
    provider: z
      .string()
      .min(1)
      .meta({ description: 'Agent that provides the plugin, such as `claude`.' }),
    url: z
      .string()
      .nullable()
      .meta({ description: 'Repository URL of the plugin, or `null` if unknown.' }),
  })
  .meta({
    id: 'BrainSkillPlugin',
    description:
      'Plugin, marketplace and provider for a skill in an installed plugin or an enabled repository marketplace. Otherwise `null`.',
  });

export const BrainSkillMetadataSchema = z.strictObject({
  name: z.string().min(1).meta({ description: 'Skill name, unique in the brain.' }),
  description: z
    .string()
    .nullable()
    .meta({ description: 'The skill’s `description` from frontmatter, or `null` if absent.' }),
  path: z.string().min(1).meta({
    description: 'Path to `SKILL.md` relative to the brain. Edits apply to this copy.',
  }),
  hosts: z
    .array(z.string())
    .meta({ description: 'Host IDs of the AI tools that have this skill.' }),
  symlinkedHosts: z.array(z.string()).meta({
    description: 'Host IDs of the AI tools that link to the skill.',
  }),
  forks: z.array(BrainSkillForkSchema).meta({
    description:
      'Copies with the same name but different content in other tool folders. Choose which copy to keep with `brains_skills_resolveFork`.',
  }),
  filePaths: z
    .array(z.string())
    .meta({ description: 'Paths relative to the skill folder, excluding `SKILL.md`.' }),
  size: SkillCostTiersSchema.meta({
    id: 'BrainSkillSize',
    description: 'Estimated number of tokens needed to load the skill.',
  })
    .nullable()
    .meta({ description: 'Estimated loading cost, or `null` if unmeasured.' }),
  unservableReason: responseEnum(BRAIN_SKILL_UNSERVABLE_REASONS, {
    description:
      'Why agents cannot load the skill over MCP: naming (`reserved_name`, `name_missing`, `name_invalid`, `name_mismatch`), frontmatter (`description_missing`, `description_too_long`, `license_invalid`, `compatibility_invalid`, `metadata_invalid`, `allowed_tools_invalid`), or bundle limits (`binary_asset`, `too_many_files`, `too_large`).',
  })
    .nullable()
    .meta({
      description:
        'Why agents cannot load the skill over MCP, or `null` if servable: naming (`reserved_name`, `name_missing`, `name_invalid`, `name_mismatch`), frontmatter (`description_missing`, `description_too_long`, `license_invalid`, `compatibility_invalid`, `metadata_invalid`, `allowed_tools_invalid`), or bundle limits (`binary_asset`, `too_many_files`, `too_large`).',
    }),
  managed: z.boolean().meta({
    description: 'Whether this skill is built in and managed automatically by OpenKnowledge.',
  }),
  origin: BrainSkillOriginSchema.nullable().meta({
    description:
      'Recorded import source and date, or `null` for local original skills and installed plugin skills.',
  }),
  modified: z.boolean().meta({
    description:
      'Whether the skill differs from its original import or plugin copy. Always false for built-in skills.',
  }),
  revertable: z.boolean().meta({
    description:
      'Whether `brains_skills_revert` can restore the imported version from the brain’s history.',
  }),
  plugin: BrainSkillPluginSchema.nullable().meta({
    description:
      'Installed plugin or enabled marketplace providing this skill, or `null` if standalone.',
  }),
});

export const BrainSkillSchema = BrainSkillMetadataSchema.extend({
  files: z
    .array(BrainSkillFileSchema)
    .meta({
      description:
        'Files returned with `includeContent`. The first entry is `SKILL.md`, including its frontmatter.',
    })
    .optional()
    .meta({ 'x-openknowledge-omitted-when': 'not_supported' }),
}).meta({
  id: 'BrainSkill',
  description: 'A skill in this brain. Set `includeContent` to retrieve its files.',
});

export type BrainSkill = z.infer<typeof BrainSkillSchema>;

export const BrainSkillSummarySchema = BrainSkillMetadataSchema.meta({
  id: 'BrainSkillSummary',
  description: 'Skill details without file contents.',
});

export const SKILL_CONTENT_LIST_MAX_BYTES = SKILL_SERVE_MAX_BYTES;
const SKILL_CONTENT_LIST_MAX_MIB = SKILL_CONTENT_LIST_MAX_BYTES / (1024 * 1024);

const SKILL_CONTENT = 'the text of every skill file, including `SKILL.md`';

const listedSkills = {
  etag: z.string().min(1).nullable().meta({
    description:
      'Version of the skill folders, files and assets. If this changes between pages, refresh the list. Import preferences such as automatic updates do not affect it. Returns `null` if the server cannot verify a consistent version.',
  }),
  hostAliases: z.record(z.string(), z.string()).meta({
    description: 'Maps each linked tool folder’s host ID to the skills folder it uses.',
  }),
};

const LISTED_ON_PAGE = 'The skills on this page, one entry per skill name, in skill name order.';

export const BrainSkillsListSuccessSchema = z.strictObject({
  items: z.array(BrainSkillSchema).meta({ description: LISTED_ON_PAGE }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
  ...listedSkills,
});

export const BrainSkillsWithoutContentListSchema = z.strictObject({
  items: z.array(BrainSkillSummarySchema).meta({ description: LISTED_ON_PAGE }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
  ...listedSkills,
});

export type BrainSkillsListSuccess = z.infer<typeof BrainSkillsListSuccessSchema>;

export const SkillWriteSuccessSchema = carryingMeta(
  BrainSkillSchema,
  BrainSkillSchema.extend({ warnings: warningsField }),
);

const SkillWrittenSuccessSchema = carryingMeta(
  BrainSkillSummarySchema,
  BrainSkillSummarySchema.extend({ warnings: warningsField }),
);

export const listSkills = procedure(
  {
    method: 'GET',
    path: skillsBase,
    operationId: 'brains_skills_list',
    summary: 'List brain skills',
    description:
      'Lists each skill once by name across tool folders. `forks` lists copies with different content. Pass `nextCursor` as `cursor` for the next page.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [{ field: 'name', direction: 'asc', comparison: 'utf16_code_unit' }],
    },
    permission: brainReadPermission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
    mcp: { omit: ['includeContent'] },
  },
)
  .errors({ NOT_FOUND: notFoundError, ...causes('BRAIN_BUSY') })
  .input(
    z.strictObject({
      ...brainRef,
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
      includeContent: booleanQuery.optional().meta({
        description: `Includes ${SKILL_CONTENT}. If a page exceeds ${SKILL_CONTENT_LIST_MAX_MIB} MiB, the API returns \`400\`. Reduce \`limit\` or fetch content one skill at a time with \`brains_skills_get\`.`,
      }),
    }),
  )
  .output(BrainSkillsListSuccessSchema);

export const getSkill = procedure(
  {
    method: 'GET',
    path: skillBase,
    operationId: 'brains_skills_get',
    summary: 'Get a skill',
    description: 'Returns one skill by name. Pass `includeContent=true` to include its files.',
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: notFoundError, ...causes('BRAIN_BUSY', 'CONCURRENT_OPERATION') })
  .input(
    z.strictObject({
      ...skillRef,
      folderId: skillCopyField,
      includeContent: booleanQuery.optional().meta({
        description: `Includes ${SKILL_CONTENT}.`,
      }),
    }),
  )
  .output(BrainSkillSchema);

export const SkillReplacementInputSchema = z.strictObject({
  name: writableSkillName,
  createOnly: z.boolean().optional().meta({
    description: 'If true, refuse with 409 if the skill already exists.',
  }),
  frontmatter: SkillFrontmatterInputSchema,
  body: SkillPutRequestSchema.shape.body,
});

export const SkillUpdateInputSchema = z
  .strictObject({
    name: writableSkillName,
    frontmatter: SkillFrontmatterInputSchema.partial().optional().meta({
      minProperties: 1,
      description: 'Replaces the value of each supplied property. Other properties stay unchanged.',
    }),
    body: SkillPutRequestSchema.shape.body.optional().meta({
      description: 'Replaces the Markdown after the frontmatter. An empty string clears the body.',
    }),
    listChanges: FrontmatterListChangesSchema.optional().meta({
      minProperties: 1,
      description:
        'Text values to add to or remove from lists such as `tags` without resending the list.',
    }),
  })
  .superRefine(({ frontmatter, body, listChanges }, context) => {
    if (frontmatter === undefined && body === undefined && listChanges === undefined)
      context.addIssue({ code: 'custom', message: 'Send frontmatter, body or listChanges' });
    for (const [field, value] of Object.entries({ frontmatter, listChanges }))
      if (value && Object.keys(value).length === 0)
        context.addIssue({
          code: 'custom',
          path: [field],
          message: `Name at least one property in ${field}`,
        });
    if (frontmatter?.description !== undefined && containsXmlTag(frontmatter.description))
      context.addIssue({
        code: 'custom',
        path: ['frontmatter', 'description'],
        message: 'Skill descriptions cannot contain XML tags.',
      });
    for (const key of Object.keys(listChanges ?? {})) {
      if (key === 'name' || key === 'description')
        context.addIssue({
          code: 'custom',
          path: ['listChanges', key],
          message: `${key} is text, not a list; set it with frontmatter`,
        });
      if (frontmatter && Object.hasOwn(frontmatter, key))
        context.addIssue({
          code: 'custom',
          path: ['listChanges', key],
          message: `${key} is named in both frontmatter and listChanges`,
        });
    }
  });

export const SKILL_UPDATE_FIELDS = ['frontmatter', 'body', 'listChanges'] as const;
export const skillUpdateBody = bodyNamingAnyOf(SKILL_UPDATE_FIELDS);

const brainSkillWriteFields = { ...brainRef, summary: changeSummary, folderId: skillCopyField };

export const putSkill = procedure(
  {
    method: 'PUT',
    path: skillBase,
    operationId: 'brains_skills_replace',
    summary: 'Create or replace a skill',
    description: `Replaces all frontmatter and the body of \`SKILL.md\`. Other files stay unchanged. Creates a missing skill in \`.agents/skills\` (\`201\`). Use \`brains_skills_update\` for partial edits. ${WRITE_RULE}`,
    successResponses: {
      200: { description: 'The replacement skill.' },
      201: { description: 'The new skill.' },
    },
  },
  {
    credentials: 'api-client',
    permission: skillFilesAction,
    stability: 'stable',
    effect: 'update',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .errors({
    ...skillCommitErrors,
    ...causes(
      'FRONTMATTER_MALFORMED',
      'NOT_A_FOLDER',
      'DOCUMENT_IN_CONFLICT',
      'DOCUMENT_REMOVED',
      'OUTSIDE_BRAIN',
      'TOO_MANY_AGENT_SESSIONS',
      'BRAIN_BUSY',
    ),
  })
  .input(SkillReplacementInputSchema.extend(brainSkillWriteFields))
  .output(SkillWrittenSuccessSchema);

export const patchSkill = procedure(
  {
    method: 'PATCH',
    path: skillBase,
    operationId: 'brains_skills_update',
    summary: 'Update a skill',
    description: `Changes an existing \`SKILL.md\`. Send at least one of \`frontmatter\`, \`body\` or \`listChanges\`. Name each property once. Omitted properties and an omitted body stay unchanged. ${WRITE_RULE}`,
  },
  {
    credentials: 'api-client',
    permission: skillFilesAction,
    stability: 'stable',
    effect: 'update',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .meta(skillUpdateBody)
  .errors({
    NOT_FOUND: notFoundError,
    ...operationTooLarge,
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'FRONTMATTER_MALFORMED',
      'DOCUMENT_IN_CONFLICT',
      'CONCURRENT_OPERATION',
      'CONCURRENT_OVERWRITE_REFUSED',
      'DOCUMENT_REMOVED',
      'OUTSIDE_BRAIN',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'TOO_MANY_AGENT_SESSIONS',
      'BRAIN_BUSY',
    ),
  })
  .input(SkillUpdateInputSchema.safeExtend(brainSkillWriteFields))
  .output(SkillWrittenSuccessSchema);

export const SkillDeleteSuccessSchema = z.strictObject({
  existed: z.boolean().meta({
    description:
      'Whether this request deleted anything of the skill, a copy or a link to it. `false` means it deleted nothing; other copies of the skill can still exist.',
  }),
  skill: BrainSkillSummarySchema.nullable().meta({
    description:
      'The selected copy before deletion, or `null` if nothing was deleted or the copy could not be listed.',
  }),
  trashEntry: PublicTrashEntrySchema.nullable().meta({
    description:
      'The trash entry for the deleted skill folder, or null if there is none. Pass its `id` to `brains_trash_restore` to restore the skill.',
  }),
  warnings: warningsField,
});

export const deleteSkill = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: skillBase,
    operationId: 'brains_skills_delete',
    summary: 'Delete a skill',
    description:
      'Moves one copy of the skill to the trash and removes links to it. A skill with more than one copy answers `409` `SKILL_FORKED` unless `folderId` names one: the `folderId` of one of its `forks`, or of any copy in that `409`’s `data.copies`. Other copies stay and appear in `warnings`. If that folder is gone or holds no copy, nothing is deleted and the answer is `existed: false`, or `412` with `If-Match`.',
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'delete',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...causes(
      'PATH_ESCAPE',
      'CONCURRENT_OPERATION',
      'STORAGE_ERROR',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
      'SKILL_FORKED',
    ),
  })
  .input(
    z.strictObject({
      params: z.strictObject(skillRef),
      query: z.strictObject({
        folderId: FolderIdSchema.optional().meta({
          description:
            'ID of the folder of the copy to delete: the `folderId` of one of the skill’s `forks`, or of any copy in a `409`’s `data.copies`. Needed when the skill has more than one copy.',
        }),
      }),
      body: z.undefined().optional(),
      headers: detailedInputHeaders,
    }),
  )
  .output(SkillDeleteSuccessSchema);

export const renameSkill = procedure(
  {
    method: 'POST',
    path: `${skillBase}/rename`,
    operationId: 'brains_skills_rename',
    summary: 'Rename a skill',
    description: `Renames the folder and updates \`name\` in the frontmatter, and returns the skill under its new name. Links follow the new path. Returns \`404\` for a missing skill or \`409\` (\`DOCUMENT_ALREADY_EXISTS\`) if the name is taken. ${WRITE_RULE} Check \`warnings\` for unchanged copies.`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: false,
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'LINKS_NOT_READY',
      'DOCUMENT_ALREADY_EXISTS',
      'NAME_COLLISION',
      'CONCURRENT_OPERATION',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
    ),
  })
  .input(
    z.strictObject({
      ...skillRef,
      toName: WritableSkillNameSchema.meta({
        description: `New skill name: ${WRITABLE_NAME_RULE}.`,
      }),
      folderId: skillCopyField,
    }),
  )
  .output(SkillWrittenSuccessSchema);

export const duplicateSkill = procedure(
  {
    method: 'POST',
    path: `${skillBase}/duplicate`,
    operationId: 'brains_skills_duplicate',
    summary: 'Duplicate a skill',
    description:
      'Copies the skill to a new name in `.agents/skills` and returns the new copy. Copies the copy `brains_skills_get` shows, unless `folderId` names another. A taken name returns `409` `DOCUMENT_ALREADY_EXISTS`. After a lost answer, resend with the same `idempotencyKey` to get the original copy; a key used by another request returns `409` `IDEMPOTENCY_KEY_REUSED`.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: skillFilesAction,
    stability: 'stable',
    effect: 'create',
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors({
    ...skillCommitErrors,
    ...keyedChangeErrors,
    ...causes('ASSET_UPLOADING', 'BRAIN_BUSY'),
  })
  .input(
    z.strictObject({
      ...skillRef,
      toName: WritableSkillNameSchema.meta({
        description: `Name of the copy: ${WRITABLE_NAME_RULE}.`,
      }),
      folderId: FolderIdSchema.optional().meta({
        description:
          'ID of the folder of the copy to duplicate: the `folderId` of one of the skill’s `forks`, or the ID `brains_folders_lookup` returns. Without it, the copy `brains_skills_get` shows is duplicated.',
      }),
      idempotencyKey: fileChangeIdempotencyKey,
    }),
  )
  .output(SkillWrittenSuccessSchema);

const SkillMovedToAgentsSchema = BrainSkillMetadataSchema.extend({
  moved: z.boolean().meta({
    description: 'Whether this request moved the folder.',
  }),
}).meta({
  id: 'SkillMovedToAgents',
  description: 'The skill afterward, as reading it returns it, and whether this request moved it.',
});

export const SkillMoveToAgentsSuccessSchema = carryingMeta(
  SkillMovedToAgentsSchema,
  SkillMovedToAgentsSchema.extend({ warnings: warningsField }),
);

export const moveSkillToAgents = procedure(
  {
    method: 'POST',
    path: `${skillBase}/move-to-agents`,
    operationId: 'brains_skills_moveToAgents',
    summary: 'Move a skill into .agents/skills',
    description:
      'Moves the skill to `.agents/skills` and links the original path to it. Documents and history are preserved. If the skill is already there, `moved` is false and identical copies become links.\n\nDiffering copies answer `409` `SKILL_FORKED`; settle them with `brains_skills_resolveFork`. A link at `.agents` or `.agents/skills` answers `409` `SKILL_FOLDER_LINKED`, and a file there `409` `NOT_A_FOLDER`. A brain without link support returns `400`.',
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: false,
  },
)
  .errors({
    ...skillCommitErrors,
    ...causes(
      'RENAME_TOO_MANY_DOCUMENTS',
      'LINKS_NOT_READY',
      'ASSET_UPLOADING',
      'SKILL_FOLDER_LINKED',
      'SKILL_FORKED',
      'NOT_A_FOLDER',
    ),
  })
  .input(z.strictObject({ ...writableSkillRef }))
  .output(SkillMoveToAgentsSuccessSchema);

export const skillForkKeepField = SkillHostIdArgSchema.meta({
  description:
    'Host ID of the copy to keep. Use `agents` for `.agents/skills` or an ID from `forks`, such as `claude`.',
});

const SkillForkResolvedSchema = BrainSkillMetadataSchema.extend({
  trashEntries: z.array(PublicTrashEntrySchema).meta({
    description:
      'Trash entries holding the discarded copies (restore with `brains_trash_restore`).',
  }),
}).meta({
  id: 'SkillForkResolved',
  description:
    'The skill afterward, as reading it returns it, and the trash entries of the discarded copies.',
});

export const SkillResolveForkSuccessSchema = carryingMeta(
  SkillForkResolvedSchema,
  SkillForkResolvedSchema.extend({ warnings: warningsField }),
);

export const resolveSkillFork = procedure(
  {
    method: 'POST',
    path: `${skillBase}/resolve-fork`,
    operationId: 'brains_skills_resolveFork',
    summary: 'Resolve a skill fork',
    description:
      'Keeps the copy whose folder `folderId` names in `.agents/skills` and trashes all others. Take it from `copies` in a `409` `SKILL_FORKED` answer. Check `warnings` for folders that could not be linked. A file at `.agents` or `.agents/skills` answers `409` `NOT_A_FOLDER` before anything changes. On `503` with `committed: true`, use `trashEntries` to recover discarded copies.',
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: false,
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'DOCUMENT_ALREADY_EXISTS',
      'CONCURRENT_OPERATION',
      'STORAGE_ERROR',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
      'NOT_FORKED',
      'SKILL_FOLDER_LINKED',
      'NOT_A_FOLDER',
    ),
  })
  .input(
    z.strictObject({
      ...writableSkillRef,
      folderId: FolderIdSchema.meta({
        description: 'ID of the folder of the copy to keep.',
      }),
    }),
  )
  .output(SkillResolveForkSuccessSchema);

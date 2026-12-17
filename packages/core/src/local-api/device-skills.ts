import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { problemTypeField } from '../public-api/errors/problem-type-field.ts';
import { BRAIN_WRITE_CAUSE_CODES, writeErrors } from '../public-api/families/shared.ts';
import {
  BrainSkillFrontmatterInputSchema,
  BrainSkillSchema,
  BrainSkillSummarySchema,
  BrainSkillsListSuccessSchema,
  refuseTextListChanges,
  SKILL_CONTENT_LIST_MAX_BYTES,
  SkillDeleteSuccessSchema,
  SkillMoveToAgentsSuccessSchema,
  SkillNameSchema,
  SkillWriteSuccessSchema,
  skillForkKeepField,
  skillListChangesField,
  WRITABLE_NAME_RULE,
  WritableSkillNameSchema,
} from '../public-api/families/skills/brain-skills.ts';
import {
  importedSkillName,
  refuseBadSkillBundle,
  SkillImportSuccessSchema,
  SkillReimportSuccessSchema,
  SkillUpstreamSchema,
  skillImportFields,
} from '../public-api/families/skills/imports.ts';
import { IncludeTotalCountSchema } from '../public-api/list-count.ts';
import {
  booleanQuery,
  CursorSchema,
  LimitSchema,
  NotFoundResourceSchema,
  PAGE_PAGINATION,
} from '../public-api/schemas.ts';
import { warningsField } from '../public-api/warnings.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { SkillPutRequestSchema } from '../schemas/api/tags-search.ts';
import { AGENT_SKILL_NAME_RE } from '../skills-catalog/served-skill.ts';
import { localEndpoint } from './admission.ts';
import {
  DetectedSkillFileRequestSchema,
  DetectedSkillsSchema,
  SkillFileEtagSchema,
  SkillFileSchema,
  skillFilePath,
} from './skills.ts';

export const LOCAL_DEVICE_SKILLS_PATH = '/v1/local/device/skills';

const skillPath = `${LOCAL_DEVICE_SKILLS_PATH}/{name}`;
const filesPath = `${skillPath}/files`;
const tags = ['Device'];
const CONTENT_LIST_MAX_MIB = SKILL_CONTENT_LIST_MAX_BYTES / (1024 * 1024);

const WHERE =
  'Global skills live in the home folder’s AI tool folders, such as `~/.agents/skills`, for every brain on this computer; each `path` is relative to home.';

const WRITE_RULE =
  'It writes the copy `local_device_skills_list` shows for the name, usually in `~/.agents/skills`, and the links to it, never another copy of that name.';

const errors = {
  NOT_FOUND: writeErrors.NOT_FOUND,
  ...causes(...BRAIN_WRITE_CAUSE_CODES, 'REGISTRY_UNREACHABLE'),
} as const;

const read = { permission: localEndpoint(), stability: 'beta', effect: 'read' } as const;

const name = SkillNameSchema.meta({
  description: 'Skill name, the folder name of its SKILL.md.',
});
const writableName = WritableSkillNameSchema.meta({
  description: `Skill name, the folder name of its SKILL.md: ${WRITABLE_NAME_RULE}.`,
});
const includeContent = booleanQuery.optional().meta({
  description:
    'When true, the answer carries `files`, the text of every file of the skill, `SKILL.md` included. Omit it for the skill without its content.',
});

const listLocalDeviceSkills = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_SKILLS_PATH,
    operationId: 'local_device_skills_list',
    summary: 'List Global skills',
    description: `Lists the Global skills, one entry per name; differing copies with that name are its \`forks\`. Pass back \`nextCursor\` as \`cursor\`; a foreign \`cursor\` answers \`400\`. With \`includeContent\`, a page over ${CONTENT_LIST_MAX_MIB} MiB of files answers \`400\`: list without it, then read each skill with \`local_device_skills_get\`. ${WHERE}`,
    tags,
  },
  {
    ...read,
    pagination: PAGE_PAGINATION,
    defaultOrder: {
      kind: 'fields',
      keys: [{ field: 'name', direction: 'asc', comparison: 'utf16_code_unit' }],
    },
  },
)
  .errors(errors)
  .input(
    z.strictObject({
      includeContent,
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(BrainSkillsListSuccessSchema);

const getLocalDeviceSkill = procedure(
  {
    method: 'GET',
    path: skillPath,
    operationId: 'local_device_skills_get',
    summary: 'Get a Global skill',
    description: `Returns one Global skill: the same record \`local_device_skills_list\` lists for it. With \`includeContent\`, it also carries the text of its files, \`SKILL.md\` first and as it is stored; a file that is not text has a null \`text\`. ${WHERE}`,
    tags,
  },
  read,
)
  .errors(errors)
  .input(z.strictObject({ name, includeContent }))
  .output(BrainSkillSchema);

const putLocalDeviceSkill = procedure(
  {
    method: 'PUT',
    path: skillPath,
    operationId: 'local_device_skills_update',
    summary: 'Create or replace a Global skill',
    description: `Writes the skill's SKILL.md frontmatter, and its body when sent, creating the skill in \`~/.agents/skills\` if needed. An omitted \`body\` keeps the current one. A new skill answers \`201\`. To add or remove values of a list property such as \`tags\`, use \`local_device_skills_patch\`. ${WRITE_RULE}`,
    tags,
    successResponses: {
      200: { description: 'The replacement skill.' },
      201: { description: 'The new skill.' },
    },
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'update', idempotent: true },
)
  .errors(errors)
  .input(
    z.strictObject({
      name: writableName,
      frontmatter: BrainSkillFrontmatterInputSchema,
      body: SkillPutRequestSchema.shape.body,
    }),
  )
  .output(SkillWriteSuccessSchema);

const patchLocalDeviceSkill = procedure(
  {
    method: 'PATCH',
    path: skillPath,
    operationId: 'local_device_skills_patch',
    summary: 'Change list values of a Global skill',
    description: `Adds values to and removes values from list properties of the skill's SKILL.md, such as \`tags\`. A skill that does not exist answers \`404\`; \`local_device_skills_update\` creates one. ${WRITE_RULE}`,
    tags,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'update', idempotent: true },
)
  .errors(errors)
  .input(
    z
      .strictObject({ name: writableName, listChanges: skillListChangesField })
      .superRefine(refuseTextListChanges('local_device_skills_update')),
  )
  .output(SkillWriteSuccessSchema);

const deleteLocalDeviceSkill = procedure(
  {
    method: 'DELETE',
    path: skillPath,
    operationId: 'local_device_skills_delete',
    summary: 'Delete a Global skill for good',
    description:
      'Removes the skill folder from the home folder, and the links and identical copies of it in the other AI tool folders. The delete is permanent: the home folder has no trash, so the skill cannot be restored afterwards. A different copy made by hand in another AI tool folder is kept, and the list then shows the skill from that copy. A skill that does not exist answers `existed: false` without `If-Match` and `412` with it.',
    tags,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'delete', idempotent: true },
)
  .errors(errors)
  .input(z.strictObject({ name }))
  .output(SkillDeleteSuccessSchema.omit({ trashEntry: true }));

const moveLocalDeviceSkill = procedure(
  {
    method: 'POST',
    path: `${skillPath}/move`,
    operationId: 'local_device_skills_move',
    summary: 'Move (rename) a Global skill',
    description:
      'Renames the skill folder and its `name` frontmatter. Links that point into the folder follow it. A skill that does not exist answers `404`, and a name another Global skill uses answers `409`.',
    tags,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'action', idempotent: false },
)
  .errors(errors)
  .input(
    z.strictObject({
      name,
      toName: WritableSkillNameSchema.meta({
        description: `New skill name: ${WRITABLE_NAME_RULE}.`,
      }),
    }),
  )
  .output(SkillWriteSuccessSchema);

const duplicateLocalDeviceSkill = procedure(
  {
    method: 'POST',
    path: `${skillPath}/duplicate`,
    operationId: 'local_device_skills_duplicate',
    summary: 'Duplicate a Global skill',
    description: 'Copies the skill to a new name in `~/.agents/skills`.',
    tags,
    successStatus: 201,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'create' },
)
  .errors(errors)
  .input(
    z.strictObject({
      name,
      toName: WritableSkillNameSchema.meta({
        description: `Name of the copy: ${WRITABLE_NAME_RULE}.`,
      }),
    }),
  )
  .output(SkillWriteSuccessSchema);

const moveLocalDeviceSkillToAgents = procedure(
  {
    method: 'POST',
    path: `${skillPath}/move-to-agents`,
    operationId: 'local_device_skills_moveToAgents',
    summary: 'Move a Global skill into ~/.agents/skills',
    description:
      "Moves the skill's folder into `~/.agents/skills`, leaving a link at the old path. If it is already there, `moved` is false and identical copies elsewhere become links to it. If `~/.agents/skills` holds a different skill of that name, `moved` is false and nothing changes; `local_device_skills_resolveFork` settles it. Answers `409` when `~/.agents` or `~/.agents/skills` is a link, or another copy or file of that name is in the way.",
    tags,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'action', idempotent: false },
)
  .errors({ ...errors, ...causes('NOT_FORKED') })
  .input(z.strictObject({ name: writableName }))
  .output(SkillMoveToAgentsSuccessSchema);

const resolveLocalDeviceSkillFork = procedure(
  {
    method: 'POST',
    path: `${skillPath}/resolve-fork`,
    operationId: 'local_device_skills_resolveFork',
    summary: 'Choose which copy of a forked Global skill wins',
    description:
      'Settles a skill whose differing copies the list shows as `forks`. With `keep: agents` the `~/.agents/skills` copy wins; with another host id, that copy moves into `~/.agents/skills`. Every losing copy is replaced by a link to it and removed for good, since the home folder has no trash, even in folders made by hand. Answers `409` `NOT_FORKED` when there is nothing to resolve, and `400` when `keep` names a folder with no copy.',
    tags,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'action', idempotent: false },
)
  .errors({ ...errors, ...causes('NOT_FORKED') })
  .input(z.strictObject({ name: writableName, keep: skillForkKeepField }))
  .output(SkillWriteSuccessSchema);

const importLocalDeviceSkill = procedure(
  {
    method: 'POST',
    path: `${LOCAL_DEVICE_SKILLS_PATH}/import`,
    operationId: 'local_device_skills_import',
    summary: 'Import a Global skill',
    description:
      'Copies a skill into `~/.agents/skills` from skills.sh, a GitHub repository, or the inline `files` bundle, which is how an uploaded folder or archive is imported. A folder path on this computer is not a source and answers `400`. With `replace`, an inline bundle replaces a Global skill of the same name; without it, a name another Global skill already uses answers `409` and nothing is written. `outcome` says what happened; it is never `linked`.',
    tags,
    successResponses: {
      200: {
        description: 'The skill was replaced or unchanged. Check `outcome` for the result.',
      },
      201: { description: 'The new skill.' },
    },
  },
  {
    permission: localEndpoint(),
    stability: 'beta',
    effect: 'create',
    reachesOutside: ['skills.sh', 'github'],
  },
)
  .errors(errors)
  .input(z.strictObject(skillImportFields).superRefine(refuseBadSkillBundle))
  .output(SkillImportSuccessSchema);

const reimportLocalDeviceSkill = procedure(
  {
    method: 'POST',
    path: `${skillPath}/reimport`,
    operationId: 'local_device_skills_reimport',
    summary: 'Update an imported Global skill from its source',
    description:
      'Fetches the skill again from the source recorded at its import and, when the source changed, replaces the skill folder with it: local edits are overwritten and files removed from the source are deleted. `local_device_skills_upstream_get` says whether the source changed without writing anything. A skill with no recorded source answers `400`.',
    tags,
  },
  {
    permission: localEndpoint(),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
    reachesOutside: ['skills.sh', 'github'],
  },
)
  .errors(errors)
  .input(z.strictObject({ name: importedSkillName }))
  .output(SkillReimportSuccessSchema);

const getLocalDeviceSkillUpstream = procedure(
  {
    method: 'GET',
    path: `${skillPath}/upstream`,
    operationId: 'local_device_skills_upstream_get',
    summary: 'Check an imported Global skill against its source',
    description:
      'Fetches the skill from the source recorded at its import and says whether it differs from the Global skill. Nothing is written; `local_device_skills_reimport` applies the update. A skill with no recorded source answers `400`.',
    tags,
  },
  { ...read, reachesOutside: ['skills.sh', 'github'] },
)
  .errors(errors)
  .input(z.strictObject({ name: importedSkillName }))
  .output(SkillUpstreamSchema);

const listLocalDeviceDetectedSkills = procedure(
  {
    method: 'GET',
    path: `${LOCAL_DEVICE_SKILLS_PATH}/detected`,
    operationId: 'local_device_skills_detected_list',
    summary: 'List skills detected outside Global',
    description:
      "Lists the user-level skills a person's agents have on this computer that are not Global skills, mostly from agent plugins, reading the home folder each time. Pass back `nextCursor` as `cursor`; a malformed `cursor` answers `400`. `outsideBrain` is always true. `detected` cannot name a Global skill: creating, importing, duplicating or renaming to it answers `400`.",
    tags,
  },
  {
    ...read,
    pagination: PAGE_PAGINATION,
    defaultOrder: { kind: 'fields', keys: [{ field: 'path', direction: 'asc' }] },
  },
)
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(DetectedSkillsSchema);

const getLocalDeviceDetectedSkillFile = procedure(
  {
    method: 'GET',
    path: `${LOCAL_DEVICE_SKILLS_PATH}/detected/files`,
    operationId: 'local_device_skills_detected_files_get',
    summary: 'Read a file of a skill detected outside Global',
    description:
      'Returns the text and `etag` of one file of a read-only skill copy on this computer: `skillPath` is a skill `local_device_skills_detected_list` lists, or one of the `forks` `local_device_skills_list` lists, read before `local_device_skills_resolveFork`. `path` is `SKILL.md`, one of the `filePaths`, or another file of the fork. Anything those lists do not name now, or a link leaving the skill folder, answers `404`. A file that is not UTF-8 has a null `text`.',
    tags,
  },
  read,
)
  .errors({ NOT_FOUND: errors.NOT_FOUND })
  .input(DetectedSkillFileRequestSchema)
  .output(SkillFileSchema);

const SkillFileRefusalSchema = z
  .strictObject({
    ...problemTypeField,
    etag: SkillFileEtagSchema.meta({
      description:
        'The file’s current `etag`. Read the file again and review the changes before retrying with this tag.',
    }),
  })
  .meta({
    id: 'LocalDeviceSkillFileCurrentEtag',
    description: 'The current `etag` when a conditional save or delete fails on an existing file.',
  });

const fileWriteErrors = {
  ...errors,
  PRECONDITION_FAILED: { data: SkillFileRefusalSchema.optional() },
};

const fileRef = {
  params: z.strictObject({ name: writableName }),
  headers: z
    .record(z.string(), z.union([z.string(), z.array(z.string()), z.undefined()]))
    .optional(),
};

const getLocalDeviceSkillFile = procedure(
  {
    method: 'GET',
    path: filesPath,
    operationId: 'local_device_skills_files_get',
    summary: 'Read a file of a Global skill',
    description:
      'Returns the text of one file of the skill, `SKILL.md` included, with the `etag` to send as `ifMatch` when saving it. A file that is not UTF-8 text answers a null `text`. A skill or a file that does not exist answers `404`.',
    tags,
  },
  read,
)
  .errors(errors)
  .input(z.strictObject({ name, path: skillFilePath }))
  .output(SkillFileSchema);

const putLocalDeviceSkillFile = procedure(
  {
    method: 'PUT',
    path: filesPath,
    operationId: 'local_device_skills_files_update',
    inputStructure: 'detailed',
    summary: 'Save a file of a Global skill',
    description:
      'Writes one file of the skill, creating it and its folders when missing. With `ifMatch`, it saves only if the file still has that `etag`, else answers `412` with the current `etag` (or for a missing file) and writes nothing. With `ifNoneMatch: *` it only creates, answering `412` with the `etag` of an existing file. With neither, it overwrites. It is a plain file write: other programs editing the file are not told. A missing skill answers `404`.',
    successResponses: {
      200: { description: 'The replaced file.' },
      201: { description: 'The new file.' },
    },
    tags,
  },
  {
    permission: localEndpoint(),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
    ifMatch: 'handler',
    headers: [
      {
        name: 'If-Match',
        description:
          'Send the file’s quoted `etag`, a list of acceptable tags or `*` for any existing file. Any body condition still applies.',
      },
    ],
  },
)
  .errors(fileWriteErrors)
  .input(
    z.strictObject({
      ...fileRef,
      query: z.strictObject({ path: skillFilePath }),
      body: z
        .strictObject({
          text: z.string().meta({ description: 'The whole text of the file.' }),
          ifMatch: SkillFileEtagSchema.optional().meta({
            description:
              'Save only when the file still has this `etag`, from your last read or save of it.',
          }),
          ifNoneMatch: z.literal('*').optional().meta({
            description: 'Send `*` to save only when no file exists at the path yet.',
          }),
        })
        .refine((body) => body.ifMatch === undefined || body.ifNoneMatch === undefined, {
          message: 'Send ifMatch or ifNoneMatch, not both.',
          path: ['ifNoneMatch'],
        }),
    }),
  )
  .output(SkillFileSchema);

const skillDeletePath = skillFilePath.meta({
  description:
    'Path of a file or folder inside the skill, such as `references/guide.md` or `references`.',
});

const deleteLocalDeviceSkillFile = procedure(
  {
    method: 'DELETE',
    path: filesPath,
    operationId: 'local_device_skills_files_delete',
    inputStructure: 'detailed',
    summary: 'Delete a file or folder from a Global skill',
    description:
      'Permanently deletes a file or a folder and all its contents. To remove `SKILL.md`, delete the skill. For a folder, omit `If-Match` or send `*`. Other values return `412` without an `etag`. A stale file tag returns `412` with the current tag in `data.etag`. A missing path returns `existed: false` by default. Sending `If-Match` for a missing path returns `412` without an `etag`. A missing skill returns `404`.',
    tags,
  },
  {
    permission: localEndpoint(),
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
    ifMatch: 'handler',
    headers: [
      {
        name: 'If-Match',
        description:
          'Send the file’s quoted `etag`, a list of acceptable tags or `*` for any existing file or folder. Only `*` matches a folder.',
      },
    ],
  },
)
  .errors(fileWriteErrors)
  .input(
    z.strictObject({
      ...fileRef,
      query: z.strictObject({ path: skillDeletePath }),
      body: z.undefined().optional(),
    }),
  )
  .output(
    z.strictObject({
      path: skillDeletePath,
      existed: z.boolean().meta({
        description: 'Whether the file or folder existed before deletion.',
      }),
    }),
  );

const moveLocalDeviceSkillFile = procedure(
  {
    method: 'POST',
    path: `${filesPath}/move`,
    operationId: 'local_device_skills_files_move',
    summary: 'Move (rename) a file of a Global skill',
    description:
      'Renames or moves one file inside the skill folder and answers the file at its new path. `SKILL.md` cannot be moved, and neither path may leave the skill folder. A skill or a file that does not exist answers `404`, and a destination that already exists answers `400`.',
    tags,
  },
  { permission: localEndpoint(), stability: 'beta', effect: 'action', idempotent: false },
)
  .errors(errors)
  .input(
    z.strictObject({
      name: writableName,
      from: skillFilePath.meta({
        description: 'Current path of the file inside the skill folder.',
      }),
      to: skillFilePath.meta({ description: 'New path of the file inside the skill folder.' }),
    }),
  )
  .output(SkillFileSchema);

const SkillPlaceSchema = z
  .discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('brain'),
        brainId: ResourceIdSchemas.brain.meta({
          description:
            'Brain ID only, not an alias: a brain on this computer, as `local_brains_list` lists it, or a Cloud brain the signed-in account can edit.',
        }),
      })
      .meta({ id: 'LocalDeviceSkillBrainPlace', description: 'The skills of one brain.' }),
    z
      .strictObject({ kind: z.literal('global') })
      .meta({ id: 'LocalDeviceSkillGlobalPlace', description: 'The Global skills.' }),
  ])
  .meta({ id: 'LocalDeviceSkillPlace', description: 'Where a skill lives: a brain, or Global.' });

const moveLocalDeviceSkillScope = procedure(
  {
    method: 'POST',
    path: `${LOCAL_DEVICE_SKILLS_PATH}/move-scope`,
    operationId: 'local_device_skills_moveScope',
    summary: 'Move a skill between a brain and Global',
    description:
      "Moves a whole skill folder between a brain's `.agents/skills` and `~/.agents/skills`; `from` and `to` name one brain and Global. It copies and checks the skill, then removes the source (via the trash from a brain, for good from Global). It answers `409` `DOC_ALREADY_EXISTS` when the name is taken, `404` for a missing skill or brain, and `409` `DEVICE_SKILL_MOVE_REFUSED`, whose `copyRemoved` says whether the copy was cleaned up, when the move did not finish.",
    tags,
  },
  {
    permission: localEndpoint(),
    stability: 'beta',
    effect: 'action',
    idempotent: false,
  },
)
  .errors({
    NOT_FOUND: { data: NotFoundResourceSchema.optional() },
    ...causes('DOC_ALREADY_EXISTS', 'DEVICE_SKILL_MOVE_REFUSED'),
  })
  .input(
    z
      .strictObject({
        name: SkillNameSchema.meta({ description: 'Name of the skill at its current home.' }),
        from: SkillPlaceSchema.meta({ description: 'Where the skill is now.' }),
        to: SkillPlaceSchema.meta({ description: 'Where the skill moves to.' }),
        toName: z
          .string()
          .min(1)
          .max(64)
          .regex(AGENT_SKILL_NAME_RE)
          .nullable()
          .optional()
          .meta({
            description: `Name for the skill at the destination: ${WRITABLE_NAME_RULE}. Null or left out keeps \`name\`. The SKILL.md \`name\` frontmatter is rewritten to match.`,
          }),
      })
      .refine((input) => input.from.kind !== input.to.kind, {
        message: 'One of from and to is a brain and the other is global.',
        path: ['to'],
      }),
  )
  .output(
    z.strictObject({
      skill: BrainSkillSummarySchema.meta({
        description: 'The skill at its new home.',
      }),
      warnings: warningsField,
    }),
  );

export const localDeviceSkillsContract = {
  list: listLocalDeviceSkills,
  get: getLocalDeviceSkill,
  update: putLocalDeviceSkill,
  patch: patchLocalDeviceSkill,
  delete: deleteLocalDeviceSkill,
  move: moveLocalDeviceSkill,
  duplicate: duplicateLocalDeviceSkill,
  moveToAgents: moveLocalDeviceSkillToAgents,
  resolveFork: resolveLocalDeviceSkillFork,
  import: importLocalDeviceSkill,
  reimport: reimportLocalDeviceSkill,
  upstream: { get: getLocalDeviceSkillUpstream },
  detected: {
    list: listLocalDeviceDetectedSkills,
    files: { get: getLocalDeviceDetectedSkillFile },
  },
  files: {
    get: getLocalDeviceSkillFile,
    update: putLocalDeviceSkillFile,
    delete: deleteLocalDeviceSkillFile,
    move: moveLocalDeviceSkillFile,
  },
  moveScope: moveLocalDeviceSkillScope,
};

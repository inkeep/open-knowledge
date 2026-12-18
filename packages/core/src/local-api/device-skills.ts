import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { problemTypeField } from '../public-api/errors/problem-type-field.ts';
import {
  fileChangeIdempotencyKey,
  keyedChangeErrors,
  notFoundError,
  operationTooLarge,
} from '../public-api/families/shared.ts';
import {
  BrainSkillFrontmatterInputSchema,
  BrainSkillSchema,
  BrainSkillsListSuccessSchema,
  skillName as name,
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
  writableSkillName as writableName,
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
  detailedInputHeaders,
  LimitSchema,
  NotFoundResourceSchema,
  PAGE_PAGINATION,
} from '../public-api/schemas.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { SkillHostIdArgSchema, SkillPutRequestSchema } from '../schemas/api/tags-search.ts';
import { localEndpoint } from './admission.ts';
import {
  DetectedSkillFileRequestSchema,
  DetectedSkillsRequestSchema,
  DetectedSkillsSchema,
  SkillFileEtagSchema,
  SkillFileSchema,
  skillFilePath,
  skillMoveScopes,
} from './skills.ts';

export const LOCAL_DEVICE_SKILLS_PATH = '/v1/local/device/skills';

const skillPath = `${LOCAL_DEVICE_SKILLS_PATH}/{name}`;
const filesPath = `${skillPath}/files`;
const tags = ['Device'];
const CONTENT_LIST_MAX_MIB = SKILL_CONTENT_LIST_MAX_BYTES / (1024 * 1024);

const WHERE =
  'Global skills live in the home folder’s AI tool folders, such as `~/.agents/skills`, for every brain on this computer; each `path` is relative to home.';

const host = SkillHostIdArgSchema.optional().meta({
  description:
    'Host ID from `hosts` or `forks`, such as `agents` or `claude`. Omit it for the listed copy. Missing copies return `404`. With `If-Match: *`, PUT on a missing copy and PATCH on a copy that disappears mid-write return `412`.',
});

const errors = { NOT_FOUND: notFoundError } as const;

const sourceErrors = { ...errors, ...causes('URL_NOT_ALLOWED', 'REGISTRY_UNREACHABLE') } as const;

const takenErrors = { ...errors, ...causes('DOCUMENT_ALREADY_EXISTS') } as const;

const copyChangeErrors = { ...takenErrors, ...causes('CONCURRENT_OPERATION') } as const;

const agentsMoveErrors = { ...copyChangeErrors, ...causes('SKILL_FOLDER_LINKED') } as const;

const read = { permission: localEndpoint(), stability: 'stable', effect: 'read' } as const;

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
    description: `Returns one Global skill with its other copies in \`forks\`. With \`includeContent\`, it also carries the text of its files, \`SKILL.md\` first and as it is stored. A file that is not text has a null \`text\`. ${WHERE}`,
    tags,
  },
  read,
)
  .errors(errors)
  .input(z.strictObject({ name, host, includeContent }))
  .output(BrainSkillSchema);

const putLocalDeviceSkill = procedure(
  {
    method: 'PUT',
    path: skillPath,
    operationId: 'local_device_skills_replace',
    summary: 'Create or replace a Global skill',
    description:
      'Writes the skill’s SKILL.md frontmatter and its body when sent. Without `host`, a missing skill is created in `~/.agents/skills` and answers `201`. To change list values such as `tags`, use `local_device_skills_update`.',
    tags,
    successResponses: {
      200: { description: 'The replacement skill.' },
      201: { description: 'The new skill.' },
    },
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'update', idempotent: true },
)
  .errors(errors)
  .input(
    z.strictObject({
      name: writableName,
      host,
      frontmatter: BrainSkillFrontmatterInputSchema,
      body: SkillPutRequestSchema.shape.body,
    }),
  )
  .output(SkillWriteSuccessSchema);

const patchLocalDeviceSkill = procedure(
  {
    method: 'PATCH',
    path: skillPath,
    operationId: 'local_device_skills_update',
    summary: 'Change list values of a Global skill',
    description:
      'Adds values to and removes values from list properties of the skill’s SKILL.md, such as `tags`. A missing skill answers `404`. Use `local_device_skills_replace` to create one.',
    tags,
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'update', idempotent: true },
)
  .errors(errors)
  .input(
    z
      .strictObject({ name: writableName, host, listChanges: skillListChangesField })
      .superRefine(refuseTextListChanges('local_device_skills_replace')),
  )
  .output(SkillWriteSuccessSchema);

const deleteLocalDeviceSkill = procedure(
  {
    method: 'DELETE',
    path: skillPath,
    operationId: 'local_device_skills_delete',
    inputStructure: 'detailed',
    summary: 'Delete a Global skill for good',
    description:
      'Removes one copy of the skill from the home folder, with the links and identical copies of it in the other AI tool folders. The delete is permanent: the home folder has no trash, so the skill cannot be restored afterwards. A skill whose copies differ (the list shows them as `forks`) answers `409` `SKILL_FORKED` unless `host` names one. A copy or skill that does not exist answers `existed: false` without `If-Match` and `412` with it.',
    tags,
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'delete', idempotent: true },
)
  .errors({ ...errors, ...causes('SKILL_FORKED') })
  .input(
    z.strictObject({
      params: z.strictObject({ name }),
      query: z.strictObject({
        host: SkillHostIdArgSchema.optional().meta({
          description:
            "Host ID of the copy to delete: `agents` for `~/.agents/skills`, or an AI tool ID such as `claude`. The listed copy's hosts are in `hosts`, and each differing copy's in `forks`. Needed when the skill has differing copies.",
        }),
      }),
      body: z.undefined().optional(),
      headers: detailedInputHeaders,
    }),
  )
  .output(SkillDeleteSuccessSchema.omit({ trashEntry: true }));

const renameLocalDeviceSkill = procedure(
  {
    method: 'POST',
    path: `${skillPath}/rename`,
    operationId: 'local_device_skills_rename',
    summary: 'Rename a Global skill',
    description:
      'Renames the skill folder and its `name` frontmatter. Links that point into the folder follow it. A skill that does not exist answers `404`, and a name another Global skill uses answers `409`.',
    tags,
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'action', idempotent: false },
)
  .errors(copyChangeErrors)
  .input(
    z.strictObject({
      name,
      host,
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
    description:
      'Copies the skill to a new name in `~/.agents/skills`. A taken name answers `409` `DOCUMENT_ALREADY_EXISTS`. After a lost answer, resend with the same `idempotencyKey` to get the original copy; a key used by another request answers `409` `IDEMPOTENCY_KEY_REUSED`. Keys are kept in memory, so a resend after the background process restarts runs again.',
    tags,
    successStatus: 201,
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'create' },
)
  .errors({ ...copyChangeErrors, ...keyedChangeErrors, ...causes('BRAIN_BUSY') })
  .input(
    z.strictObject({
      name,
      host,
      toName: WritableSkillNameSchema.meta({
        description: `Name of the copy: ${WRITABLE_NAME_RULE}.`,
      }),
      idempotencyKey: fileChangeIdempotencyKey,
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
      "Moves the skill's folder into `~/.agents/skills`, leaving a link at the old path. If it is already there, `moved` is false and identical copies elsewhere become links to it. If `~/.agents/skills` holds a different skill of that name, `moved` is false and nothing changes; `local_device_skills_resolveFork` settles it. Answers `409` `SKILL_FOLDER_LINKED` when `~/.agents` or `~/.agents/skills` is a link, and `409` when another copy or file of that name is in the way.",
    tags,
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'action', idempotent: false },
)
  .errors(agentsMoveErrors)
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
  { permission: localEndpoint(), stability: 'stable', effect: 'action', idempotent: false },
)
  .errors({ ...agentsMoveErrors, ...causes('NOT_FORKED', 'STORAGE_ERROR') })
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
    stability: 'stable',
    effect: 'create',
    reachesOutside: ['skills.sh', 'github'],
  },
)
  .errors({ ...sourceErrors, ...causes('DOCUMENT_ALREADY_EXISTS') })
  .input(z.strictObject(skillImportFields).superRefine(refuseBadSkillBundle))
  .output(SkillImportSuccessSchema);

const reimportLocalDeviceSkill = procedure(
  {
    method: 'POST',
    path: `${skillPath}/reimport`,
    operationId: 'local_device_skills_reimport',
    summary: 'Update an imported Global skill from its source',
    description:
      'Replaces the chosen folder from the source recorded for the skill name. This overwrites edits and removes all files absent from the source, including local additions. Preview with `local_device_skills_upstream_get`. A skill with no recorded source answers `400`.',
    tags,
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'action',
    idempotent: true,
    reachesOutside: ['skills.sh', 'github'],
  },
)
  .errors({ ...sourceErrors, ...causes('CONCURRENT_OPERATION') })
  .input(z.strictObject({ name: importedSkillName, host }))
  .output(SkillReimportSuccessSchema);

const getLocalDeviceSkillUpstream = procedure(
  {
    method: 'GET',
    path: `${skillPath}/upstream`,
    operationId: 'local_device_skills_upstream_get',
    summary: 'Check an imported Global skill against its source',
    description:
      'Checks the chosen copy against the source recorded for the skill name without writing anything. Use `local_device_skills_reimport` to apply the update. A skill with no recorded source answers `400`.',
    tags,
  },
  { ...read, reachesOutside: ['skills.sh', 'github'] },
)
  .errors({ ...sourceErrors, ...causes('CONCURRENT_OPERATION') })
  .input(z.strictObject({ name: importedSkillName, host }))
  .output(SkillUpstreamSchema);

const listLocalDeviceDetectedSkills = procedure(
  {
    method: 'GET',
    path: `${LOCAL_DEVICE_SKILLS_PATH}/detected`,
    operationId: 'local_device_skills_detected_list',
    summary: 'List skills the device host detects outside Global',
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
  .input(DetectedSkillsRequestSchema)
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
    operationId: 'local_device_skills_files_replace',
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
    stability: 'stable',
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
    stability: 'stable',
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
      'Renames or moves one file inside the skill folder and answers the file at its new path. `SKILL.md` cannot be moved, and neither path may leave the skill folder. A skill or a file that does not exist answers `404`, and a destination that already exists answers `409` `DOCUMENT_ALREADY_EXISTS`.',
    tags,
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'action', idempotent: false },
)
  .errors(takenErrors)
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

const moveLocalDeviceSkillScope = procedure(
  {
    method: 'POST',
    path: `${skillPath}/move-scope`,
    operationId: 'local_device_skills_moveScope',
    summary: 'Move a skill between a local or Cloud brain and Global on this device',
    description:
      'Use the desktop background process when bootstrap reports `serverSkillMoves: false`. Moves the skill between `brainId` and Global and returns the skill. Brain sources go to trash; Global sources are permanently removed. Import records stay behind. A missing brain or skill returns `404`, a taken name `409 DOCUMENT_ALREADY_EXISTS`. A brain that refuses the copy answers `429 BRAIN_BUSY`, `503 BRAIN_IMPORTING`, `507` or `413`. On `409 DEVICE_SKILL_MOVE_REFUSED`, `copyRemoved` says whether the destination copy was cleaned up.',
    tags,
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'action',
    idempotent: false,
  },
)
  .errors({
    NOT_FOUND: { data: NotFoundResourceSchema.optional() },
    ...operationTooLarge,
    ...causes(
      'DOCUMENT_ALREADY_EXISTS',
      'DEVICE_SKILL_MOVE_REFUSED',
      'BRAIN_BUSY',
      'BRAIN_IMPORTING',
      'STORAGE_FULL',
    ),
  })
  .input(
    z
      .strictObject({
        name: SkillNameSchema.meta({ description: 'Name of the skill at its current home.' }),
        toName: WritableSkillNameSchema.nullable()
          .optional()
          .meta({
            description: `Destination name: ${WRITABLE_NAME_RULE}. Null or omitted keeps \`name\`. Renaming updates the frontmatter in \`SKILL.md\`.`,
          }),
        ...skillMoveScopes,
        brainId: ResourceIdSchemas.brain.meta({
          description:
            'Brain ID only, not an alias: a local brain from `local_brains_list` or a Cloud brain the signed-in account can edit.',
        }),
      })
      .refine((input) => input.fromScope !== input.toScope, {
        message: 'Source and destination scope must differ.',
        path: ['toScope'],
      }),
  )
  .output(SkillWriteSuccessSchema);

export const localDeviceSkillsContract = {
  list: listLocalDeviceSkills,
  get: getLocalDeviceSkill,
  replace: putLocalDeviceSkill,
  update: patchLocalDeviceSkill,
  delete: deleteLocalDeviceSkill,
  rename: renameLocalDeviceSkill,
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
    replace: putLocalDeviceSkillFile,
    delete: deleteLocalDeviceSkillFile,
    move: moveLocalDeviceSkillFile,
  },
  moveScope: moveLocalDeviceSkillScope,
};

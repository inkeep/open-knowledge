import { z } from 'zod';
import { SKILL_SCOPE_NAMES } from '../constants/cc1.ts';
import { AGENT_IDENTITY_HEADERS } from '../public-api/agent-headers.ts';
import { WriteAttributionShape } from '../public-api/brain-request-refusal.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { SKILL_MOVE_FIELDS } from '../public-api/errors/causes/skill-move-fields.ts';
import { BrainSkillPluginSchema } from '../public-api/families/skills/brain-skills.ts';
import { InputValidationIssuesSchema } from '../public-api/input-validation-issues.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from '../public-api/list-count.ts';
import {
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
} from '../public-api/schemas.ts';
import { warningsField } from '../public-api/warnings.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { localServer } from './admission.ts';

const tags = ['Skills'];
const detectedSkillsTags = ['Detected skills'];

const SkillOpenExternalRequestSchema = z.strictObject({
  name: z.string().meta({ description: 'Skill name.' }),
  path: z.string().min(1).meta({ description: 'Absolute path of the skill folder.' }),
});

const SkillOpenExternalSuccessSchema = z.strictObject({
  path: z.string().min(1).meta({
    description:
      "Path of the skill's `SKILL.md`, relative to the brain, such as `tools/handy/SKILL.md`. For a skill outside the brain, the absolute path on this computer.",
  }),
  id: ResourceIdSchemas.document.nullable().meta({
    description: 'Document ID of the `SKILL.md`, or `null` for a skill outside the brain.',
  }),
});

const scopeField = z.enum(SKILL_SCOPE_NAMES);

export const skillMoveScopes = {
  fromScope: scopeField.meta({ description: 'Where the skill is now.' }),
  toScope: scopeField.meta({
    description: 'Where the skill moves to. Must differ from `fromScope`.',
  }),
};

const SkillMoveScopeRequestSchema = z.strictObject({
  name: z.string().meta({ description: 'Name of the skill at its current home.' }),
  toName: z.string().optional().meta({
    description:
      'Skill name after the move. Defaults to `name`. OpenKnowledge updates the `name` in the frontmatter of `SKILL.md` to match.',
  }),
  ...skillMoveScopes,
  summary: WriteAttributionShape.summary,
});

const SkillMoveScopeSuccessSchema = z.strictObject({
  path: z.string().nullable().meta({
    description:
      'Folder of the moved skill, relative to the brain. `null` when the skill moved to the user level.',
  }),
  droppedLocations: z.array(z.string()).meta({
    description:
      'IDs of install locations removed from the original scope, including editor folders and custom paths. The move installs the skill only in `.agents/skills` in the new scope.',
  }),
  warnings: warningsField,
});

const DetectedSkillSchema = z.strictObject({
  name: z.string().meta({ description: 'Skill name.' }),
  description: z
    .string()
    .nullable()
    .meta({ description: "The skill's description, or null when its SKILL.md gives none." }),
  path: z.string().meta({ description: 'Absolute path of the skill folder.' }),
  hosts: z.array(z.string()).meta({
    description:
      'Where the skill was found: the agents whose skill folders hold it, such as `claude`, or `agent-plugins` for a skill from a plugin manifest.',
  }),
  filePaths: z.array(z.string()).meta({
    description:
      "Paths of the skill's scripts and reference files, relative to the skill folder, excluding `SKILL.md`.",
  }),
  plugin: BrainSkillPluginSchema.nullable().meta({
    description: 'The plugin the skill belongs to, or null when it is not part of one.',
  }),
  outsideBrain: z.boolean().meta({
    description:
      "True when the skill folder is outside the brain's folder, so it is read-only here.",
  }),
});

export const DetectedSkillsSchema = z.strictObject({
  items: z.array(DetectedSkillSchema).meta({
    description: 'The detected skills on this page, ordered by `path`.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const skillFilePath = z.string().min(1).max(4096).meta({
  description: 'Path of the file inside the skill folder, such as `references/guide.md`.',
});

export const SkillFileEtagSchema = z.string().min(1).meta({
  description:
    'Quoted tag of the bytes of the file, such as `"sha256-<hex>"`: it changes whenever the file does. Compare it only for equality.',
});

export const SkillFileSchema = z
  .strictObject({
    path: skillFilePath,
    text: z.string().nullable().meta({
      description: 'The text of the file, or null when the file is not UTF-8 text.',
    }),
    etag: SkillFileEtagSchema,
  })
  .meta({ id: 'LocalDeviceSkillFile', description: 'One file of a skill on this computer.' });

export const DetectedSkillFileRequestSchema = z.strictObject({
  skillPath: z.string().min(1).max(4096).meta({
    description:
      'The `path` of the skill, exactly as the list returned it. It is matched against that list and is never opened as a path.',
  }),
  path: skillFilePath.meta({
    description: "`SKILL.md`, or one of the skill's `filePaths` exactly as the list returned it.",
  }),
});

export const DetectedSkillsRequestSchema = z.strictObject({
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
});

const listDetectedSkills = procedure(
  {
    method: 'GET',
    path: '/v1/local/detected-skills',
    operationId: 'local_detectedSkills_list',
    summary: 'List skills the local brain server detects for this brain',
    description:
      'Lists skills found in agent skill folders and plugins for this brain that the brain does not manage. Finding a skill does not mean an agent has loaded it. Plugin files can live outside the brain folder (`outsideBrain: true`). Pass `nextCursor` as `cursor` for the next page. Returns `404` if the brain is not stored in a folder on this computer.',
    tags: detectedSkillsTags,
  },
  {
    defaultOrder: { kind: 'fields', keys: [{ field: 'path', direction: 'asc' }] },
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({ NOT_FOUND: {}, INTERNAL_SERVER_ERROR: {} })
  .input(DetectedSkillsRequestSchema)
  .output(DetectedSkillsSchema);

const editExternalSkill = procedure(
  {
    method: 'POST',
    path: '/v1/local/skills/open-external',
    operationId: 'local_skills_openExternal',
    summary: 'Open a skill outside the brain for editing',
    description:
      'Opens the `SKILL.md` in the folder at `path` and returns its `path` and `id`. For skills inside a local brain, the editor uses the existing document and `id` is its document ID. Otherwise `id` is `null`. An ignored file returns `400` (`EXCLUDED_FROM_BRAIN`). A missing folder returns `404`.',
    tags,
  },
  { permission: localServer('loopback'), stability: 'stable', effect: 'action', idempotent: true },
)
  .errors({ NOT_FOUND: {}, INTERNAL_SERVER_ERROR: {}, ...causes('EXCLUDED_FROM_BRAIN') })
  .input(SkillOpenExternalRequestSchema)
  .output(SkillOpenExternalSuccessSchema);

const moveSkillScope = procedure(
  {
    method: 'POST',
    path: '/v1/local/skills/move-scope',
    operationId: 'local_skills_moveScope',
    summary: 'Move a skill between the local server’s brain folder and Global',
    description:
      'Use the local brain server when bootstrap reports `serverSkillMoves: true`. Moves the skill and lock entry to the destination’s `.agents/skills`. Removes matching copies from the source, including editor folders and custom paths; `droppedLocations` lists lost installs. A taken name returns `409 DOCUMENT_ALREADY_EXISTS`; identical source and destination, `400` (`SAME_STORAGE`). Differing copies also return `409`. Check `warnings` on success and `moveState` on failure.',
    tags,
  },
  {
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors({
    BAD_REQUEST: {
      data: z
        .object({
          ...SKILL_MOVE_FIELDS,
          issues: InputValidationIssuesSchema.shape.issues.optional(),
          contentControlAdmission: InputValidationIssuesSchema.shape.contentControlAdmission,
        })
        .meta({
          id: 'SkillMoveInvalidRequest',
          description: 'The invalid input, or what a refused move left behind.',
        })
        .optional(),
    },
    NOT_FOUND: {
      data: z
        .object(SKILL_MOVE_FIELDS)
        .meta({ id: 'SkillMoveNotFound', description: 'What the failed move left behind.' })
        .optional(),
    },
    INTERNAL_SERVER_ERROR: {},
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'DOCUMENT_ALREADY_EXISTS',
      'NAME_COLLISION',
      'CONCURRENT_OPERATION',
      'CONCURRENT_OVERWRITE_REFUSED',
      'STORAGE_ERROR',
    ),
  })
  .input(SkillMoveScopeRequestSchema)
  .output(SkillMoveScopeSuccessSchema);

const getDetectedSkillFile = procedure(
  {
    method: 'GET',
    path: '/v1/local/detected-skills/files',
    operationId: 'local_detectedSkills_files_get',
    summary: 'Read a file of a skill detected around the brain',
    description:
      'Returns the text and `etag` of one file of a read-only skill `local_detectedSkills_list` lists: `skillPath` is a listed skill’s `path` as it is now, and `path` is `SKILL.md` or one of its `filePaths`. Anything else, or a link leaving the skill folder, answers `404`. A file that is not UTF-8 has a null `text`.',
    tags: detectedSkillsTags,
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'read' },
)
  .errors({ NOT_FOUND: {}, INTERNAL_SERVER_ERROR: {} })
  .input(DetectedSkillFileRequestSchema)
  .output(SkillFileSchema);

export const localDetectedSkillsContract = {
  list: listDetectedSkills,
  files: { get: getDetectedSkillFile },
};

export const localMachineSkillsContract = {
  openExternal: editExternalSkill,
  moveScope: moveSkillScope,
};

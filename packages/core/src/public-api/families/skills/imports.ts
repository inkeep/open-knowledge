import * as z from 'zod';
import { SkillImportRequestSchema } from '../../../schemas/api/tags-search.ts';
import { SkillCompanionBytesSchema } from '../../../skills-catalog/companion-bytes.ts';
import {
  AGENT_SKILL_NAME_RE,
  SKILL_SERVE_MAX_FILES,
} from '../../../skills-catalog/served-skill.ts';
import { AGENT_IDENTITY_HEADERS } from '../../agent-headers.ts';
import { procedure } from '../../define.ts';
import { causes } from '../../errors/causes/index.ts';
import { responseEnum } from '../../response-enum.ts';
import { carryingMeta } from '../../schema-meta.ts';
import { detailedInputHeaders } from '../../schemas.ts';
import { warningsField } from '../../warnings.ts';
import {
  brainBase,
  brainReadPermission,
  brainRef,
  changeSummary,
  notFoundError,
  skillFilesAction,
} from '../shared.ts';
import { BrainSkillMetadataSchema, skillCommitErrors, skillCopyField } from './brain-skills.ts';
import { SkillSourceSchema } from './registry.ts';

const importPath = `${brainBase}/skills/import`;
const importedSkillPath = `${brainBase}/skills/{name}`;

export const skillImportFields = {
  source: SkillSourceSchema.meta({
    description:
      'A registry URL (`https://www.skills.sh/<owner>/<repo>/<skill>` or `https://www.skills.sh/site/<hostname>/<skill>`), a GitHub path (`owner/repo[/subpath]`) or a site hostname with `skill`. Cloud rejects Git URLs, local paths and private hosts (`URL_NOT_ALLOWED`); local folder imports accept local paths and Git URLs.',
  }),
  skill: SkillImportRequestSchema.shape.skill.unwrap().max(200).optional().meta({
    description: 'Name of the skill to import from a collection, or the name of the inline bundle.',
  }),
  replace: z.boolean().optional().meta({
    description:
      'Replaces the entire skill in one change. Files missing from the new version are removed.',
  }),
  companions: z.array(SkillCompanionBytesSchema).max(SKILL_SERVE_MAX_FILES).optional().meta({
    description:
      'Base64-encoded companion files with SHA-256 digests. Include `SKILL.md` in `files`. The combined limit is 512 files and 16 MiB.',
  }),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096).meta({ description: 'Path inside the skill folder.' }),
        text: z.string().meta({ description: 'UTF-8 text contents of the file.' }),
      }),
    )
    .min(1)
    .max(SKILL_SERVE_MAX_FILES)
    .optional()
    .meta({
      description:
        'Inline text files with unique paths. Include `SKILL.md` and set `skill` to the skill name. The server records `source` without fetching it.',
    }),
};

export function refuseBadSkillBundle(
  input: {
    readonly skill?: string | undefined;
    readonly companions?: readonly unknown[] | undefined;
    readonly files?: readonly { readonly path: string }[] | undefined;
  },
  context: z.RefinementCtx,
): void {
  const refuse = (message: string, path: string) =>
    context.addIssue({ code: 'custom', message, path: [path] });
  if (input.companions !== undefined && input.files === undefined)
    refuse('Companions require an inline files bundle.', 'companions');
  if (input.files !== undefined) {
    if (input.skill === undefined) refuse('An inline skill bundle needs a skill name.', 'skill');
    if (!input.files.some((file) => file.path === 'SKILL.md'))
      refuse('An inline skill bundle needs a SKILL.md.', 'files');
    if (new Set(input.files.map((file) => file.path)).size !== input.files.length)
      refuse('Inline skill bundle paths must be unique.', 'files');
  }
}

const SkillImportedSchema = BrainSkillMetadataSchema.extend({
  outcome: responseEnum(['created', 'replaced', 'linked', 'unchanged'], {
    description:
      '`created` means the server added a new skill folder. `replaced` means it overwrote an existing skill. `linked` means it linked to an identical copy in another tool folder. `unchanged` means the server recognized a previous import and wrote nothing.',
  }),
}).meta({
  id: 'SkillImported',
  description: 'The imported skill, as reading it returns it, and the result of the import.',
});

export const SkillImportSuccessSchema = carryingMeta(
  SkillImportedSchema,
  SkillImportedSchema.extend({ warnings: warningsField }),
);

export const importSkill = procedure(
  {
    method: 'POST',
    path: importPath,
    operationId: 'brains_skills_import',
    summary: 'Import a skill',
    description:
      'Imports from skills.sh, GitHub or `files` into `.agents/skills`. A free destination can link to an identical skill in another tool folder. Matching imports are reused. A taken name returns `409` unless you set `replace: true`.',
    successResponses: {
      200: {
        description: 'The skill was replaced, linked or unchanged. Check `outcome` for the result.',
      },
      201: { description: 'The new skill.' },
    },
  },
  {
    credentials: 'api-client',
    permission: skillFilesAction,
    stability: 'stable',
    effect: 'create',
    headers: AGENT_IDENTITY_HEADERS,
    reachesOutside: ['skills.sh', 'github'],
    mcp: { omit: ['files', 'companions'] },
  },
)
  .errors({
    ...skillCommitErrors,
    ...causes(
      'RENAME_TOO_MANY_DOCUMENTS',
      'LINKS_NOT_READY',
      'URL_NOT_ALLOWED',
      'ASSET_UPLOADING',
      'NOT_IMPLEMENTED',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
      'REGISTRY_UNREACHABLE',
      'NOT_A_FOLDER',
    ),
  })
  .input(
    z
      .strictObject({ ...brainRef, ...skillImportFields, summary: changeSummary })
      .superRefine(refuseBadSkillBundle),
  )
  .output(SkillImportSuccessSchema);

export const importedSkillName = z.string().min(1).max(64).regex(AGENT_SKILL_NAME_RE).meta({
  description: 'Name of a skill imported from skills.sh or GitHub.',
});

const importedSkillRef = { ...brainRef, name: importedSkillName };

const ImportedSkillChangeRequestSchema = z
  .strictObject({ summary: changeSummary, folderId: skillCopyField })
  .meta({
    id: 'ImportedSkillChangeRequest',
    description: 'How to record the change, and which copy.',
  });

const importedSkillChangeInput = z.strictObject({
  params: z.strictObject(importedSkillRef),
  query: z.strictObject({}).optional(),
  body: ImportedSkillChangeRequestSchema.optional(),
  headers: detailedInputHeaders,
});

const SkillReimportedSchema = BrainSkillMetadataSchema.extend({
  updated: z
    .boolean()
    .meta({ description: 'Whether this request updated the selected skill’s files.' }),
  source: z.string().min(1).meta({ description: 'The source recorded at import.' }),
}).meta({
  id: 'SkillReimported',
  description:
    'The skill afterward, as reading it returns it, whether it was updated, and the source it was checked against.',
});

export const SkillReimportSuccessSchema = carryingMeta(
  SkillReimportedSchema,
  SkillReimportedSchema.extend({ warnings: warningsField }),
);

export const reimportSkill = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${importedSkillPath}/reimport`,
    operationId: 'brains_skills_reimport',
    summary: 'Update an imported skill from its source',
    description:
      'Updates the listed copy when its source changes, overwriting edits and deleting files removed upstream. For a different copy selected by `folderId`, only files present upstream are overwritten or added. A file and folder at the same path block that update with `409`. Preview with `brains_skills_upstream_get`.',
  },
  {
    credentials: 'api-client',
    permission: skillFilesAction,
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
    reachesOutside: ['skills.sh', 'github'],
  },
)
  .errors({
    ...skillCommitErrors,
    ...causes(
      'URL_NOT_ALLOWED',
      'ASSET_UPLOADING',
      'NOT_IMPLEMENTED',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
      'REGISTRY_UNREACHABLE',
    ),
  })
  .input(importedSkillChangeInput)
  .output(SkillReimportSuccessSchema);

export const SkillUpstreamSchema = z.strictObject({
  updateAvailable: z
    .boolean()
    .meta({ description: 'Whether the source differs from the skill in the brain.' }),
  source: z.string().min(1).meta({ description: 'The source recorded at import.' }),
  localBody: z.string().nullable().meta({
    description: 'Installed `SKILL.md` body, or `null` if no update is available.',
  }),
  upstreamBody: z.string().nullable().meta({
    description: 'Upstream `SKILL.md` body, or `null` if no update is available.',
  }),
});

export const getSkillUpstream = procedure(
  {
    method: 'GET',
    path: `${importedSkillPath}/upstream`,
    operationId: 'brains_skills_upstream_get',
    summary: 'Check an imported skill against its source',
    description:
      'Checks the original source for changes without modifying the skill. Use `brains_skills_reimport` to apply the update.',
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'stable',
    effect: 'read',
    reachesOutside: ['skills.sh', 'github'],
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...causes(
      'BRAIN_BUSY',
      'STORAGE_ERROR',
      'REGISTRY_UNREACHABLE',
      'URL_NOT_ALLOWED',
      'CONCURRENT_OPERATION',
      'DOCUMENT_ALREADY_EXISTS',
    ),
  })
  .input(z.strictObject({ ...importedSkillRef, folderId: skillCopyField }))
  .output(SkillUpstreamSchema);

const SkillRevertedSchema = BrainSkillMetadataSchema.extend({
  restoredFiles: z.array(z.string()).meta({
    description: 'All restored file paths relative to the skill folder.',
  }),
}).meta({
  id: 'SkillReverted',
  description:
    'The skill afterward, as reading it returns it, and the files restored from its import.',
});

export const SkillRevertSuccessSchema = carryingMeta(
  SkillRevertedSchema,
  SkillRevertedSchema.extend({ warnings: warningsField }),
);

export const revertSkill = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${importedSkillPath}/revert`,
    operationId: 'brains_skills_revert',
    summary: 'Revert an imported skill to its installed version',
    description:
      'Restores all files from the last import or update and discards local edits. Changes the copy `brains_skills_get` shows, unless `folderId` names another.',
  },
  {
    credentials: 'api-client',
    permission: skillFilesAction,
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .errors({
    ...skillCommitErrors,
    ...causes('ASSET_UPLOADING', 'NOT_IMPLEMENTED', 'OUTSIDE_BRAIN', 'BRAIN_BUSY'),
  })
  .input(importedSkillChangeInput)
  .output(SkillRevertSuccessSchema);

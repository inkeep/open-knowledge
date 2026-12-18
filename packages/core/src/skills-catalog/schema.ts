import * as z from 'zod';
import { MANAGED_ARTIFACT_SCOPES } from '../constants/cc1.ts';
import { responseEnum } from '../public-api/response-enum.ts';

export const OK_PACK_SCHEMA_VERSION = 1;

export const SkillManifestSchema = z.looseObject({
  name: z.string(),
  description: z.string(),
  files: z.looseObject({
    skillMd: z.string(),
    scripts: z.array(z.string()),
    references: z.array(z.string()),
  }),
});
export type SkillManifest = z.infer<typeof SkillManifestSchema>;

export const SkillProvenanceSchema = z.looseObject({
  pluginProvider: z.string().optional(),
  plugin: z.string().optional(),
  marketplace: z.string().optional(),
  repositoryUrl: z.string().optional(),
  version: z.string().optional(),
  gitCommitSha: z.string().optional(),
  scope: z.string().optional(),
  projectPath: z.string().optional(),
});
export type SkillProvenance = z.infer<typeof SkillProvenanceSchema>;

export const SkillInertSchema = z.looseObject({
  commands: z.boolean(),
  hooks: z.boolean(),
  mcp: z.boolean(),
});
export type SkillInert = z.infer<typeof SkillInertSchema>;

export const CatalogSkillSchema = z.looseObject({
  ...SkillManifestSchema.shape,
  sourceHarness: z.string(),
  sourceHarnesses: z.array(z.string()),
  home: z.string(),
  provenance: SkillProvenanceSchema,
  inert: SkillInertSchema,
  outsideProject: z.boolean().optional(),
});
export type CatalogSkill = z.infer<typeof CatalogSkillSchema>;

export const OkPackSchema = z.looseObject({
  schema: z.literal(OK_PACK_SCHEMA_VERSION),
  name: z.string(),
  version: z.string(),
  description: z.string().optional(),
  author: z.looseObject({ name: z.string() }).optional(),
  skills: z.array(z.string()),
  hostCompatibility: z.array(z.string()).optional(),
  capabilities: z
    .looseObject({ scripts: z.string(), network: z.string(), inert: z.array(z.string()) })
    .optional(),
  provenance: z
    .looseObject({ source: z.string(), ref: z.string(), contentHash: z.string() })
    .optional(),
});
export type OkPack = z.infer<typeof OkPackSchema>;

export const SkillsInstalledSuccessSchema = z
  .object({
    skills: z.array(CatalogSkillSchema),
    packs: z.array(OkPackSchema),
  })
  .loose();
export type SkillsInstalledSuccess = z.infer<typeof SkillsInstalledSuccessSchema>;

export const SkillSearchResultSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    source: z.string().min(1),
    description: z.string(),
    installs: z.number().int().nonnegative().nullable(),
    publisher: z.string().nullable(),
  })
  .loose();
export type SkillSearchResult = z.infer<typeof SkillSearchResultSchema>;

export const SkillsSearchSuccessSchema = z
  .object({
    items: z.array(SkillSearchResultSchema).meta({ description: 'The skill listings found.' }),
    backend: responseEnum(['skills.sh', 'github_fallback'], {
      description:
        'Where the results came from: `skills.sh`, or `github_fallback` when skills.sh search failed and a GitHub topic search answered instead.',
    }),
    degraded: z.boolean().meta({
      description:
        'True when the results may be incomplete: the GitHub fallback answered, or skills.sh returned no listings.',
    }),
  })
  .loose();
export type SkillsSearchSuccess = z.infer<typeof SkillsSearchSuccessSchema>;

export const SkillDetailSchema = z
  .object({
    title: z.string().meta({
      description: 'Title of the skills.sh page, or the skill name when the page gives none.',
    }),
    description: z.string().meta({
      description: 'Description from the skills.sh page, or an empty string when it gives none.',
    }),
    image: z.string().nullable().meta({
      description: 'URL of the preview image of the skills.sh page, or null when it has none.',
    }),
    listingUrl: z.string().nullable().meta({
      description:
        'URL of the skills.sh page of the skill, or null when the page could not be read.',
    }),
    sourceKind: responseEnum(['github', 'site'], {
      description: '`github` for a GitHub repository source, `site` for a website catalog.',
    }),
    sourceUrl: z.string().meta({
      description: 'URL of the source: the GitHub repository or the website.',
    }),
  })
  .loose();
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

const DiscoveredSkillSchema = z
  .object({
    name: z.string(),
    description: z.string().nullable(),
  })
  .loose();

export const SkillDiscoverSchema = z
  .object({
    skills: z.array(DiscoveredSkillSchema).meta({
      description: 'Skills found in the source, each with its name and description.',
    }),
  })
  .loose();
export type SkillDiscover = z.infer<typeof SkillDiscoverSchema>;

export const SkillRefResolutionSchema = z
  .object({
    kind: z.enum(['local', 'import', 'none']),
    scope: z.enum(MANAGED_ARTIFACT_SCOPES).optional(),
    name: z.string().optional(),
    dir: z.string().optional(),
    source: z.string().optional(),
    ref: z.string().optional(),
    via: z.enum(['source', 'publisher']).optional(),
  })
  .loose();
export type SkillRefResolution = z.infer<typeof SkillRefResolutionSchema>;

export const RegistrySkillSchema = z
  .object({
    name: z.string().min(1).meta({ description: 'Skill name within its source.' }),
    source: z.string().min(1).meta({
      description:
        'Source of the skill. Pass it with the skill name as `name` to `skillRegistry_get`, or as `skill` to an import.',
    }),
    description: z.string().nullable().meta({
      description: 'Listing description, or `null` if missing.',
    }),
    installs: z.number().int().nonnegative().nullable().meta({
      description: 'Install count, or `null` if the registry has no count.',
    }),
  })
  .loose()
  .meta({ id: 'RegistrySkill', description: 'A skill in the skill registry or a skill source.' });
export type RegistrySkill = z.infer<typeof RegistrySkillSchema>;

export const RegistrySearchSchema = z
  .object({
    items: z.array(RegistrySkillSchema).meta({
      description: 'All matching skills, best match first. The registry returns a single page.',
    }),
    degraded: z.boolean().meta({
      description:
        'If `true`, the registry was unavailable. Results come from GitHub topic search, may be incomplete and omit install counts.',
    }),
  })
  .loose();
export type RegistrySearch = z.infer<typeof RegistrySearchSchema>;

export const RegistryLeaderboardSchema = z
  .object({
    items: z.array(RegistrySkillSchema).meta({
      description: 'Popular skills, sorted by install count from highest to lowest.',
    }),
  })
  .loose();
export type RegistryLeaderboard = z.infer<typeof RegistryLeaderboardSchema>;

export const RegistryDiscoverSchema = z
  .object({
    items: z.array(RegistrySkillSchema).meta({
      description:
        'All skills in the source. A subpath limits results to the named skill. An empty list means the source exists but has no matching skills.',
    }),
  })
  .loose();
export type RegistryDiscover = z.infer<typeof RegistryDiscoverSchema>;

const RegistrySkillFileSchema = z
  .object({
    path: z.string().meta({ description: 'Path inside the skill folder.' }),
    text: z.string().nullable().meta({
      description:
        'File contents, `""` for an empty file, or `null` for a binary or control-dense file.',
    }),
  })
  .meta({ id: 'RegistrySkillFile', description: 'One file of a skill from its source.' });

export const RegistrySkillListingSchema = z
  .object({
    title: z.string().meta({
      description: 'Listing title, or the skill name if there is no listing.',
    }),
    description: z.string().nullable().meta({
      description: 'Listing description, or `null` if missing.',
    }),
    image: z.string().nullable().meta({
      description: 'Preview image URL, or `null` if missing.',
    }),
    listingUrl: z.string().nullable().meta({
      description:
        'Registry URL, or `null` for unlisted skills. If the skills.sh listing lookup fails, successful previews with `includeContent=true` use the skill name as `title` and return `null` for `listingUrl`, `description`, and `image`.',
    }),
    files: z.array(RegistrySkillFileSchema).optional().meta({
      description:
        'Files from the source, starting with `SKILL.md`. Returned only with `includeContent`.',
    }),
  })
  .loose()
  .meta({
    id: 'RegistrySkillListing',
    description: 'A skill’s registry listing, with its files when requested.',
  });
export type RegistrySkillListing = z.infer<typeof RegistrySkillListingSchema>;

const SkillPreviewFileSchema = z
  .object({
    relPath: z.string(),
    content: z.string().nullable(),
  })
  .loose();

export const PluginSourceMetadataSchema = z
  .object({
    provider: z.string(),
    plugin: z.string(),
    version: z.string().nullable(),
    marketplace: z.string().nullable(),
    repositoryUrl: z.string().nullable(),
  })
  .loose();
export type PluginSourceMetadata = z.infer<typeof PluginSourceMetadataSchema>;

export const PluginBundleMetadataSchema = z
  .object({
    provider: z.string(),
    plugin: z.string(),
    version: z.string().nullable(),
    description: z.string().nullable(),
    repositoryUrl: z.string().nullable(),
    bundledSkills: z.array(z.string()),
    capabilities: z.object({
      commands: z.boolean(),
      hooks: z.boolean(),
      mcp: z.boolean(),
      agents: z.boolean(),
    }),
    setupSupported: z.boolean(),
  })
  .loose();
export type PluginBundleMetadata = z.infer<typeof PluginBundleMetadataSchema>;

export const SkillPreviewSchema = z
  .object({
    name: z.string().meta({
      description: 'Skill name from the SKILL.md `name` frontmatter, or the skill folder name.',
    }),
    description: z.string().nullable().meta({
      description: 'The SKILL.md `description` frontmatter, or null when it is not set.',
    }),
    skillMd: z.string().meta({ description: 'Full text of the SKILL.md, frontmatter included.' }),
    files: z.array(SkillPreviewFileSchema).meta({
      description:
        "The skill's other files, each with its path inside the skill folder and its text, or null for a binary file.",
    }),
    plugin: PluginSourceMetadataSchema.optional().meta({
      description:
        'Present when the source names a plugin of a known agent plugin provider: the provider, plugin name and repository.',
    }),
    pluginBundle: PluginBundleMetadataSchema.optional().meta({
      description:
        'Present when the fetched source is a plugin bundle that holds skills: the plugin, its bundled skills and its capabilities.',
    }),
  })
  .loose();
export type SkillPreview = z.infer<typeof SkillPreviewSchema>;

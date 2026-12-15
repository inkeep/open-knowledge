import { z } from 'zod';

export const SKILL_STATE_FILENAME = 'skill-state.yml';

export const SKILL_STATE_TARGETS = ['cli-hosts'] as const;
export type SkillStateTarget = (typeof SKILL_STATE_TARGETS)[number];

export type SkillStateSurface = 'cli-npx-skills-add' | 'desktop-direct' | 'cli-start';

export const SKILL_STATE_SURFACES: ReadonlyArray<SkillStateSurface> = [
  'cli-npx-skills-add',
  'desktop-direct',
  'cli-start',
];

export const SKILL_STATE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

export const SKILL_STATE_SCHEMA_VERSION = 1;

const TargetEntrySchema = z.looseObject({
  version: z
    .string()
    .regex(SKILL_STATE_VERSION_RE, 'version must match /^\\d+\\.\\d+\\.\\d+(?:[-+][\\w.-]+)?$/')
    .describe('Recorded skill version for this target.'),
  recordedAt: z.iso
    .datetime()
    .describe(
      'ISO 8601 timestamp of the most recent successful write. Updated on every write, including reinstalls of the same version.',
    ),
  surface: z
    .enum(SKILL_STATE_SURFACES as readonly [SkillStateSurface, ...SkillStateSurface[]])
    .describe('Install-source surface that recorded this entry.')
    .optional(),
});

const BundleDecisionEntrySchema = z.looseObject({
  enabled: z.boolean().describe('Whether this user-global skill bundle is opted in.'),
  decidedAt: z.iso.datetime().describe('ISO 8601 timestamp of the opt-in / opt-out decision.'),
});

export const SkillStateSchema = z.looseObject({
  schema: z
    .literal(SKILL_STATE_SCHEMA_VERSION)
    .describe('Schema major version. Bumped only on breaking shape changes.'),
  targets: z
    .looseObject({
      'cli-hosts': TargetEntrySchema.optional(),
    })
    .describe('Per-target install-state entries. Absent target = no recorded install.')
    .default({}),
  bundles: z
    .record(z.string(), BundleDecisionEntrySchema)
    .describe(
      'Per-bundle opt-in decisions keyed by install name. Absent key = no recorded decision.',
    )
    .optional(),
});

export type SkillState = z.infer<typeof SkillStateSchema>;
export type SkillStateTargetEntry = z.infer<typeof TargetEntrySchema>;
export type SkillStateBundleEntry = z.infer<typeof BundleDecisionEntrySchema>;

export function resolveBundleEnabled(
  decision: boolean | null,
  opts: { installedOnDisk: boolean },
): boolean {
  return decision ?? opts.installedOnDisk;
}

export function emptySkillState(): SkillState {
  return {
    schema: SKILL_STATE_SCHEMA_VERSION,
    targets: {},
  };
}

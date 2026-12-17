import { z } from 'zod';
import { parseAppVersion } from './constants/app-version.ts';
import { INSTALLED_DESKTOP_PRODUCT_NAMES } from './constants/product.ts';
import { parseCloudServer } from './names/references.ts';

export const DESKTOP_VARIANT_NAMES = ['stable', 'beta', 'legacy-beta', 'cloud'] as const;
export const EXPECTED_DESKTOP_VARIANTS = new Intl.ListFormat('en', { type: 'disjunction' }).format(
  DESKTOP_VARIANT_NAMES,
);
const namedVariant = z.enum(DESKTOP_VARIANT_NAMES);
export const cloudOriginSchema = z
  .string()
  .refine((value) => parseCloudServer(value) === value)
  .brand<'cloud-server'>();
const versionSchema = z
  .string()
  .refine((value) => value === value.trim() && parseAppVersion(value) !== null);
const manifestSchema = z.strictObject({
  format: z.literal(1),
  intent: z.enum(['official', 'self']),
  slot: z.enum(INSTALLED_DESKTOP_PRODUCT_NAMES),
  command: z.enum(['serve', 'build']),
  rawVariant: namedVariant.nullable(),
  embeddedOrigin: cloudOriginSchema.nullable(),
  updates: z.enum(['vendor', 'self-managed']),
  purpose: z.enum(['local', 'distribution', 'isolated-qa', 'local-dev']),
  catalog: z.enum(['terminal-fallback', 'selected-only']),
  version: versionSchema,
  buildSha: z.string().min(1).nullable(),
  buildId: z.string().regex(/^[a-f0-9]{64}$/),
  simulateOffline: z.boolean(),
});
export type DesktopBuild = Readonly<z.infer<typeof manifestSchema>>;
type Recipe = DesktopBuild['intent'];
interface BuildInputs {
  readonly command: DesktopBuild['command'];
  readonly purpose: DesktopBuild['purpose'];
  readonly entry?: 'dev' | 'build:desktop' | 'build:dir' | 'build:mac:unsigned' | undefined;
  readonly sourceVersion: string;
  readonly releaseVersion?: string | undefined;
  readonly buildId: string;
  readonly buildSha?: string | undefined;
  readonly rawVariant?: string | undefined;
  readonly embeddedOrigin?: string | undefined;
  readonly offlineFlag?: string | undefined;
}
type CheckedBuild =
  | { readonly kind: 'checked'; readonly manifest: DesktopBuild; readonly bytes: string }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'intent'
        | 'variant'
        | 'version'
        | 'embedded-origin'
        | 'missing-origin'
        | 'identity';
      readonly message: string;
    };

export function betaBuildVersion(sourceVersion: string): string {
  const base = /^\d+\.\d+\.\d+/.exec(sourceVersion)?.[0];
  if (!base) throw new Error('Desktop package version is invalid.');
  return /-beta\.\d+(?:\+.*)?$/.test(sourceVersion) ? sourceVersion : base + '-beta.0';
}

function effectiveSlot(
  intent: Recipe,
  command: DesktopBuild['command'],
  raw: DesktopBuild['rawVariant'],
) {
  if (intent === 'self') return 'oss';
  if (raw === 'legacy-beta') return 'stable';
  return raw ?? (command === 'serve' ? 'cloud' : 'stable');
}

function validRecipe(build: DesktopBuild) {
  if (build.slot !== effectiveSlot(build.intent, build.command, build.rawVariant)) return false;
  if (build.intent === 'self')
    return (
      build.rawVariant === null &&
      build.purpose === 'local' &&
      build.catalog === 'selected-only' &&
      build.updates === 'self-managed'
    );
  if (build.catalog !== 'terminal-fallback' || build.updates !== 'vendor') return false;
  if (build.command === 'serve') return build.purpose === 'local-dev';
  return (
    build.purpose === 'isolated-qa' ||
    (build.purpose === 'distribution' && build.embeddedOrigin !== null)
  );
}

export function decodeDesktopBuild(raw: unknown): DesktopBuild {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success || !validRecipe(parsed.data))
    throw new Error('Invalid desktop-build.json. Recompile the desktop app.');
  return parsed.data;
}

export function requireMatchingBuild(raw: unknown, expected: DesktopBuild): DesktopBuild {
  const actual = decodeDesktopBuild(raw);
  for (const field of manifestSchema.keyof().options) {
    if (actual[field] !== expected[field])
      throw new Error(
        'Mismatched desktop-build.json field ' + field + '. Recompile the desktop app.',
      );
  }
  return actual;
}

export function compile(recipe: Recipe, inputs: BuildInputs): CheckedBuild {
  const { command, purpose, buildId } = inputs;
  const named = inputs.rawVariant?.trim().toLowerCase() || null;
  if (recipe === 'self' && named !== null) {
    const entry = inputs.entry ?? (command === 'serve' ? 'dev' : 'build:desktop');
    return {
      kind: 'refused',
      reason: 'variant',
      message:
        'Unset OK_DESKTOP_VARIANT to build OpenKnowledge-OSS or run pnpm run ' +
        entry +
        ':official for a named variant.',
    };
  }
  const parsed = namedVariant.nullable().safeParse(named);
  if (!parsed.success)
    return {
      kind: 'refused',
      reason: 'variant',
      message: `Unsupported OK_DESKTOP_VARIANT. Expected ${EXPECTED_DESKTOP_VARIANTS}.`,
    };
  const rawVariant = parsed.data;
  const origin = inputs.embeddedOrigin?.trim();
  const embeddedOrigin = origin ? parseCloudServer(origin) : null;
  if (embeddedOrigin === undefined)
    return {
      kind: 'refused',
      reason: 'embedded-origin',
      message: 'OK_CLOUD_ORIGIN must be an HTTP or HTTPS URL.',
    };
  if (purpose === 'distribution' && embeddedOrigin === null)
    return {
      kind: 'refused',
      reason: 'missing-origin',
      message: 'Set OK_CLOUD_ORIGIN before building a distribution.',
    };
  const stamp = inputs.releaseVersion?.trim();
  if (
    !versionSchema.safeParse(inputs.sourceVersion).success ||
    (stamp &&
      (!versionSchema.safeParse(stamp).success ||
        stamp === '0.0.0-unknown' ||
        purpose !== 'distribution'))
  ) {
    return {
      kind: 'refused',
      reason: 'version',
      message: 'Invalid desktop package version or BUILD_VERSION for this purpose.',
    };
  }
  const beta = rawVariant === 'beta' || rawVariant === 'legacy-beta';
  const version =
    stamp ||
    (command === 'build' && beta ? betaBuildVersion(inputs.sourceVersion) : inputs.sourceVersion);
  const manifest = manifestSchema.safeParse({
    format: 1,
    intent: recipe,
    command,
    slot: effectiveSlot(recipe, command, rawVariant),
    rawVariant,
    embeddedOrigin,
    updates: recipe === 'self' ? 'self-managed' : 'vendor',
    purpose,
    catalog: recipe === 'self' ? 'selected-only' : 'terminal-fallback',
    version,
    buildId,
    buildSha: inputs.buildSha?.trim() || null,
    simulateOffline: inputs.offlineFlag === '1',
  });
  if (!manifest.success || !validRecipe(manifest.data))
    return {
      kind: 'refused',
      reason: 'intent',
      message: 'Invalid desktop build purpose or identity.',
    };
  return { kind: 'checked', manifest: manifest.data, bytes: JSON.stringify(manifest.data) + '\n' };
}

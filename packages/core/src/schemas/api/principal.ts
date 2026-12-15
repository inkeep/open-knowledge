import * as z from 'zod';
import { BrainCapabilitiesSchema } from '../../public-api/capabilities.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import { httpsImageUrl } from '../../public-api/schemas.ts';
import { readingHyphenatedSpellings } from './earlier-spellings.ts';

const PRINCIPAL_SOURCES = ['git_config', 'authenticated', 'synthesized'] as const;

const principalSourceAnswer = responseEnum(PRINCIPAL_SOURCES, {
  description:
    '`authenticated` for a signed-in account, `git_config` for a local identity taken from Git, `synthesized` for a generated local identity.',
});

const storedPrincipalSource = readingHyphenatedSpellings(
  z.enum(PRINCIPAL_SOURCES),
  PRINCIPAL_SOURCES,
);

const principalFields = {
  capabilities: BrainCapabilitiesSchema.meta({
    description:
      "What you could do on the brain when this response was built, with your role and the workspace's state both applied, the same as reading the brain reports; on a local server every action is allowed. Each action checks the permission again.",
  }),
  id: z.string().min(1).meta({ description: 'Your identifier in this brain.' }),
  displayName: z.string().min(1).meta({ description: 'Your display name.' }),
  displayEmail: z
    .string()
    .meta({ description: 'Your display email address, or an empty string when none is known.' }),
  displayImage: httpsImageUrl.nullable().meta({
    description:
      'Absolute `https:` URL of the profile picture you show, when a signed-in account has one. Null when there is none, you hid it, or the identity is local.',
  }),
  display_name: z.string().min(1).meta({
    description: 'Your display name; read `displayName` instead.',
    deprecated: true,
  }),
  display_email: z.string().meta({
    description: 'Your display email address; read `displayEmail` instead.',
    deprecated: true,
  }),
  source: principalSourceAnswer,
  createdAt: z.iso.datetime().meta({
    description:
      'When a local identity was first recorded; for a signed-in account, the time of the request. A recorded time that cannot be read as a UTC instant reads as `1970-01-01T00:00:00.000Z`. Do not rely on it.',
    deprecated: true,
  }),
};

export const PrincipalResponseSchema = z.object(principalFields).loose();

export const PrincipalSuccessSchema = PrincipalResponseSchema.extend({
  displayImage: httpsImageUrl.optional().catch(undefined),
});

export type PrincipalSuccess = z.infer<typeof PrincipalSuccessSchema>;

export const PrincipalIdentitySchema = PrincipalSuccessSchema.omit({
  capabilities: true,
});

export type PrincipalIdentity = z.infer<typeof PrincipalIdentitySchema>;

export const LocalIdentitySchema = z
  .object({
    id: principalFields.id.meta({
      description: 'The identifier this computer gave the local identity.',
    }),
    displayName: principalFields.displayName,
    displayEmail: principalFields.displayEmail,
    source: principalFields.source,
  })
  .meta({
    id: 'LocalIdentity',
    description: 'Who a local server acts as: the identity this computer records for its person.',
  });

export type LocalIdentity = z.infer<typeof LocalIdentitySchema>;

export const StoredPrincipalIdentitySchema = /* @__PURE__ */ PrincipalIdentitySchema.omit({
  createdAt: true,
}).extend({
  source: storedPrincipalSource,
  created_at: z.string(),
});

const UNREADABLE_PRINCIPAL_CREATED_AT = '1970-01-01T00:00:00.000Z';

const ZONED_TIME = /(?:Z|[+-]\d{2}:?\d{2}|\bGMT|\bUTC)$/i;

export function principalCreatedAtOf(recorded: string): string {
  const time = recorded.trim();
  const at = ZONED_TIME.test(time) ? Date.parse(time) : Number.NaN;
  if (!Number.isFinite(at)) return UNREADABLE_PRINCIPAL_CREATED_AT;
  const iso = new Date(at).toISOString();
  return /^\d{4}-/.test(iso) ? iso : UNREADABLE_PRINCIPAL_CREATED_AT;
}

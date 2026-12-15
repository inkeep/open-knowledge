import type * as z from 'zod';
import { CONTROL_PLANE_PRINCIPAL_ID_SOURCE } from './principal-id.ts';
import { RESOURCE_ID_MINTING } from './resource-id-minting.ts';
import {
  dashedUuidOfHex,
  decodeResourceIdSuffix,
  encodeResourceIdSuffix,
  mintResourceIdSuffix,
  RESOURCE_ID_SUFFIX_PATTERN,
  UUID_PATTERN,
} from './resource-id-suffix.ts';

export const RESOURCE_ID_PREFIXES = {
  user: 'usr_',
  workspace: 'wsp_',
  membership: 'mbr_',
  invitation: 'inv_',
  fileInvitation: 'finv_',
  brain: 'brn_',
  document: 'doc_',
  folder: 'fld_',
  asset: 'ast_',
  assetVersion: 'aver_',
  symlink: 'sym_',
  commentThread: 'thr_',
  commentMessage: 'cmt_',
  upload: 'upl_',
  trashEntry: 'trs_',
  catalogEvent: 'evt_',
  historyCapture: 'cap_',
  folderSyncBinding: 'bnd_',
  folderSyncBatch: 'bat_',
  site: 'site_',
  publishedPage: 'page_',
  siteSnapshot: 'snap_',
  publishJob: 'job_',
  brainOperation: 'op_',
  grant: 'grant_',
  plan: 'plan_',
  trialOffer: 'offer_',
  trial: 'trial_',
  accessChange: 'achg_',
  notification: 'ntf_',
} as const;

export type ResourceIdKind = keyof typeof RESOURCE_ID_PREFIXES;

export type UuidBackedResourceIdKind = Exclude<ResourceIdKind, 'user'>;

export type ResourceId<K extends ResourceIdKind = ResourceIdKind> = K extends ResourceIdKind
  ? string & z.$brand<`resource-id:${K}`>
  : never;

type LegacyShape = 'none' | 'authRecord' | 'uuid' | 'hex';

const LEGACY_SHAPES = {
  user: 'none',
  workspace: 'authRecord',
  membership: 'authRecord',
  invitation: 'authRecord',
  fileInvitation: 'authRecord',
  brain: 'uuid',
  document: 'uuid',
  folder: 'uuid',
  asset: 'uuid',
  assetVersion: 'hex',
  symlink: 'uuid',
  commentThread: 'uuid',
  commentMessage: 'uuid',
  upload: 'uuid',
  trashEntry: 'uuid',
  catalogEvent: 'uuid',
  historyCapture: 'uuid',
  folderSyncBinding: 'uuid',
  folderSyncBatch: 'uuid',
  site: 'uuid',
  publishedPage: 'uuid',
  siteSnapshot: 'uuid',
  publishJob: 'uuid',
  brainOperation: 'uuid',
  grant: 'uuid',
  plan: 'none',
  trialOffer: 'uuid',
  trial: 'uuid',
  accessChange: 'none',
  notification: 'none',
} as const satisfies Record<ResourceIdKind, LegacyShape>;

export type BareUuidResourceIdKind = {
  [K in ResourceIdKind]: (typeof LEGACY_SHAPES)[K] extends 'uuid' ? K : never;
}[ResourceIdKind];

export const RESOURCE_ID_KINDS = Object.keys(RESOURCE_ID_PREFIXES) as readonly ResourceIdKind[];

const AUTH_RECORD_LENGTH = 200;
const AUTH_RECORD_CHARACTER = '[A-Za-z0-9-]';

export function mapResourceIdKinds<T>(build: (kind: ResourceIdKind) => T): {
  readonly [K in ResourceIdKind]: T;
} {
  return Object.fromEntries(RESOURCE_ID_KINDS.map((kind) => [kind, build(kind)])) as {
    readonly [K in ResourceIdKind]: T;
  };
}

function prefixedPattern(kind: ResourceIdKind): string {
  return kind === 'user'
    ? CONTROL_PLANE_PRINCIPAL_ID_SOURCE
    : `${RESOURCE_ID_PREFIXES[kind]}${RESOURCE_ID_SUFFIX_PATTERN}`;
}

function legacyPatterns(kind: ResourceIdKind): readonly string[] {
  const shape: LegacyShape = LEGACY_SHAPES[kind];
  switch (shape) {
    case 'none':
      return [];
    case 'uuid':
      return [UUID_PATTERN];
    case 'hex':
      return ['[0-9a-f]{32}'];
    case 'authRecord': {
      const prefix = RESOURCE_ID_PREFIXES[kind];
      return [
        `${AUTH_RECORD_CHARACTER}{1,${AUTH_RECORD_LENGTH}}`,
        `${prefix}${AUTH_RECORD_CHARACTER}{1,${AUTH_RECORD_LENGTH - prefix.length}}`,
      ];
    }
  }
}

function anchored(patterns: readonly string[]): RegExp | undefined {
  return patterns.length === 0 ? undefined : new RegExp(`^(?:${patterns.join('|')})$`);
}

const PREFIXED = mapResourceIdKinds((kind) => new RegExp(`^${prefixedPattern(kind)}$`));
const LEGACY = mapResourceIdKinds((kind) => anchored(legacyPatterns(kind)));

export const ACCEPTED_RESOURCE_ID_PATTERNS = mapResourceIdKinds(
  (kind) => new RegExp(`^(?:${[prefixedPattern(kind), ...legacyPatterns(kind)].join('|')})$`),
);

function asResourceId<K extends ResourceIdKind>(value: string): ResourceId<K> {
  return value as ResourceId<K>;
}

export function isSafePathSegment(value: string): boolean {
  return (
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    value.isWellFormed()
  );
}

export function isResourceId<K extends ResourceIdKind>(
  kind: K,
  value: string,
): value is ResourceId<K> {
  return ACCEPTED_RESOURCE_ID_PATTERNS[kind].test(value);
}

export type ParsedResourceId =
  | { readonly form: 'prefixed'; readonly kind: ResourceIdKind }
  | { readonly form: 'legacy'; readonly kinds: readonly ResourceIdKind[] };

export function parseResourceId(value: string): ParsedResourceId | undefined {
  const kind = RESOURCE_ID_KINDS.find((candidate) => PREFIXED[candidate].test(value));
  if (kind !== undefined) return { form: 'prefixed', kind };
  const kinds = RESOURCE_ID_KINDS.filter((candidate) => LEGACY[candidate]?.test(value) ?? false);
  return kinds.length === 0 ? undefined : { form: 'legacy', kinds };
}

export function resourceIdFromUuid<K extends UuidBackedResourceIdKind>(
  kind: K,
  uuid: string,
): ResourceId<K> {
  return asResourceId<K>(`${RESOURCE_ID_PREFIXES[kind]}${encodeResourceIdSuffix(uuid)}`);
}

export function prefixedResourceIdOfLegacyId<K extends UuidBackedResourceIdKind>(
  kind: K,
  legacyId: string,
): ResourceId<K> | undefined {
  if (!(LEGACY[kind]?.test(legacyId) ?? false)) return undefined;
  const shape: LegacyShape = LEGACY_SHAPES[kind];
  switch (shape) {
    case 'uuid':
      return resourceIdFromUuid(kind, legacyId.toLowerCase());
    case 'hex':
      return resourceIdFromUuid(kind, dashedUuidOfHex(legacyId.toLowerCase()));
    case 'authRecord':
    case 'none':
      return undefined;
  }
}

export function uuidFromResourceId(kind: UuidBackedResourceIdKind, id: string): string {
  if (!PREFIXED[kind].test(id)) throw new TypeError(`Expected a prefixed ${kind} ID.`);
  return decodeResourceIdSuffix(id.slice(RESOURCE_ID_PREFIXES[kind].length));
}

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function mintLegacyResourceId(kind: UuidBackedResourceIdKind): string {
  const shape = LEGACY_SHAPES[kind];
  switch (shape) {
    case 'none':
      return mintPrefixedResourceId(kind);
    case 'authRecord':
      return `${RESOURCE_ID_PREFIXES[kind]}${crypto.randomUUID()}`;
    case 'uuid':
      return crypto.randomUUID();
    case 'hex':
      return randomHex32();
  }
}

function mintPrefixedResourceId(kind: UuidBackedResourceIdKind): string {
  return `${RESOURCE_ID_PREFIXES[kind]}${mintResourceIdSuffix()}`;
}

export function generateResourceId<K extends UuidBackedResourceIdKind>(kind: K): ResourceId<K> {
  const id =
    RESOURCE_ID_MINTING === 'prefixed' ? mintPrefixedResourceId(kind) : mintLegacyResourceId(kind);
  return asResourceId<K>(id);
}

export function mintedResourceIdFromUuid<K extends BareUuidResourceIdKind>(
  kind: K,
  uuid: string,
): ResourceId<K> {
  return RESOURCE_ID_MINTING === 'prefixed'
    ? resourceIdFromUuid(kind, uuid)
    : asResourceId<K>(uuid);
}

export function resourceIdFormsOfUuid<K extends BareUuidResourceIdKind>(
  kind: K,
  uuid: string,
): readonly [ResourceId<K>, ResourceId<K>] {
  return [asResourceId<K>(uuid), resourceIdFromUuid(kind, uuid)];
}

const BARE_UUID = new RegExp(`^${UUID_PATTERN}$`);

export function isResourceIdOfUuid(
  kind: BareUuidResourceIdKind,
  id: string,
  uuid: string,
): boolean {
  return BARE_UUID.test(uuid) && uuidOfResourceId(kind, id) === uuid.toLowerCase();
}

function uuidOfResourceId(kind: BareUuidResourceIdKind, id: string): string | undefined {
  if (PREFIXED[kind].test(id)) return uuidFromResourceId(kind, id);
  return BARE_UUID.test(id) ? id.toLowerCase() : undefined;
}

export function isSameResourceId(
  kind: BareUuidResourceIdKind,
  left: string,
  right: string,
): boolean {
  if (left === right) return true;
  const uuid = uuidOfResourceId(kind, left);
  return uuid !== undefined && uuid === uuidOfResourceId(kind, right);
}

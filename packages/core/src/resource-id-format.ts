import type * as z from 'zod';
import { CONTROL_PLANE_PRINCIPAL_ID_SOURCE } from './principal-id.ts';
import {
  decodeResourceIdSuffix,
  encodeResourceIdSuffix,
  mintResourceIdSuffix,
  RESOURCE_ID_SUFFIX_PATTERN,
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

export const RESOURCE_ID_KINDS = Object.keys(RESOURCE_ID_PREFIXES) as readonly ResourceIdKind[];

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

export const ACCEPTED_RESOURCE_ID_PATTERNS = mapResourceIdKinds(
  (kind) => new RegExp(`^${prefixedPattern(kind)}$`),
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

export function parseResourceId(value: string): ResourceIdKind | undefined {
  return RESOURCE_ID_KINDS.find((kind) => ACCEPTED_RESOURCE_ID_PATTERNS[kind].test(value));
}

export function resourceIdFromUuid<K extends UuidBackedResourceIdKind>(
  kind: K,
  uuid: string,
): ResourceId<K> {
  return asResourceId<K>(`${RESOURCE_ID_PREFIXES[kind]}${encodeResourceIdSuffix(uuid)}`);
}

export function uuidFromResourceId(kind: UuidBackedResourceIdKind, id: string): string {
  if (!isResourceId(kind, id)) throw new TypeError(`Expected a prefixed ${kind} ID.`);
  return decodeResourceIdSuffix(id.slice(RESOURCE_ID_PREFIXES[kind].length));
}

export function generateResourceId<K extends UuidBackedResourceIdKind>(kind: K): ResourceId<K> {
  return asResourceId<K>(`${RESOURCE_ID_PREFIXES[kind]}${mintResourceIdSuffix()}`);
}

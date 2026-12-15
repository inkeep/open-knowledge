import * as z from 'zod';
import { mapResourceIdKinds, type ResourceIdKind } from './resource-id-format.ts';

export {
  ACCEPTED_RESOURCE_ID_PATTERNS,
  type BareUuidResourceIdKind,
  generateResourceId,
  isResourceId,
  isResourceIdOfUuid,
  isSafePathSegment,
  isSameResourceId,
  mintedResourceIdFromUuid,
  type ParsedResourceId,
  parseResourceId,
  prefixedResourceIdOfLegacyId,
  RESOURCE_ID_KINDS,
  RESOURCE_ID_PREFIXES,
  type ResourceId,
  type ResourceIdKind,
  resourceIdFormsOfUuid,
  resourceIdFromUuid,
  type UuidBackedResourceIdKind,
  uuidFromResourceId,
} from './resource-id-format.ts';

export const ResourceIdSchemas = mapResourceIdKinds(() => z.string());

type BrandedResourceIdSchema<K extends ResourceIdKind> = K extends ResourceIdKind
  ? z.core.$ZodBranded<(typeof ResourceIdSchemas)[K], `resource-id:${K}`>
  : never;

export function brandedResourceIdSchema<K extends ResourceIdKind>(
  kind: K,
): BrandedResourceIdSchema<K> {
  return ResourceIdSchemas[kind].brand<`resource-id:${K}`>() as BrandedResourceIdSchema<K>;
}

export const WorkspaceIdSchema = z.string().min(1).max(200).meta({ description: 'Workspace ID.' });
export const InvitationIdSchema = z
  .string()
  .min(1)
  .max(200)
  .meta({ description: 'Invitation identifier.' });

export const RequestIdSchema = z.uuid();
export const IdempotencyKeySchema = z.uuid();
export const ImportAttemptIdSchema = z.uuid();
export const CommentOperationIdSchema = z.uuid();
export const BugReportIdSchema = z.uuid();
export const DocumentEpochSchema = z.guid();
export const FolderSyncIncarnationIdSchema = z.guid();

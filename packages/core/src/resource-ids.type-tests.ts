import type * as z from 'zod';
import {
  brandedResourceIdSchema,
  generateResourceId,
  isResourceIdOfUuid,
  mintedResourceIdFromUuid,
  type ResourceId,
  type ResourceIdKind,
  type ResourceIdSchemas,
  resourceIdFromUuid,
} from './resource-ids.ts';

const _plainOutput: z.output<typeof ResourceIdSchemas.brain> = 'any plain string';
void _plainOutput;

const _plainInput: z.input<typeof ResourceIdSchemas.document> = 'any plain string';
void _plainInput;

const _branded: ResourceId<'brain'> = brandedResourceIdSchema('brain').parse('');
void _branded;

const _mintedIsString: string = generateResourceId('workspace');
void _mintedIsString;

const _mintedIsBranded: ResourceId<'workspace'> = generateResourceId('workspace');
void _mintedIsBranded;

const _eitherKind: ResourceId<'brain' | 'document'> = resourceIdFromUuid('document', '');
void _eitherKind;

declare const anyKind: ResourceIdKind;

const _anyKindParsed: ResourceId = brandedResourceIdSchema(anyKind).parse('');
void _anyKindParsed;

// @ts-expect-error -- an ID parsed for a kind only known at runtime is not proof of a brain ID.
const _anyKindAsBrain: ResourceId<'brain'> = brandedResourceIdSchema(anyKind).parse('');
void _anyKindAsBrain;

// @ts-expect-error -- a plain string is not a branded brain ID; it has to be parsed first.
const _unparsed: ResourceId<'brain'> = 'plain';
void _unparsed;

// @ts-expect-error -- a document ID cannot stand in for a brain ID.
const _swapped: ResourceId<'brain'> = generateResourceId('document');
void _swapped;

// @ts-expect-error -- user IDs are not backed by a UUID, so there is nothing to convert from.
const _userFromUuid = resourceIdFromUuid('user', '');
void _userFromUuid;

// @ts-expect-error -- user IDs are minted by the control plane's auth layer, not by core.
const _mintedUser = generateResourceId('user');
void _mintedUser;

// @ts-expect-error -- a branded brain ID is not a document ID.
const _brandedAsOther: ResourceId<'document'> = brandedResourceIdSchema('brain').parse('');
void _brandedAsOther;

const _mintedFromUuid: ResourceId<'commentThread'> = mintedResourceIdFromUuid('commentThread', '');
void _mintedFromUuid;

// @ts-expect-error -- a workspace ID was never a bare UUID, so a UUID alone does not name one.
const _workspaceFromUuid = mintedResourceIdFromUuid('workspace', '');
void _workspaceFromUuid;

// @ts-expect-error -- asset version IDs were 32 hex digits, not a UUID.
const _assetVersionFromUuid = mintedResourceIdFromUuid('assetVersion', '');
void _assetVersionFromUuid;

declare const storedThreadId: ResourceId<'commentThread'>;
if (!isResourceIdOfUuid('commentThread', storedThreadId, '')) {
  const _stillAThreadId: number = storedThreadId.length;
  void _stillAThreadId;
}

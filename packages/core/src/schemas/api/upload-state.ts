import * as z from 'zod';
import { readSnakeCaseEnumValue } from '../../public-api/response-enum.ts';
import { type Hyphenated, hyphenated } from './earlier-spellings.ts';

export const UploadStateSchema = z.enum(['uploading', 'incomplete', 'complete', 'discarded']);
export type UploadState = z.infer<typeof UploadStateSchema>;

export const StoredUploadStateSchema = z.enum(['uploading', 'unfinished', 'complete', 'discarded']);
export type StoredUploadState = z.infer<typeof StoredUploadStateSchema>;

const PUBLISHED_UPLOAD_STATES = {
  uploading: 'uploading',
  unfinished: 'incomplete',
  complete: 'complete',
  discarded: 'discarded',
} as const satisfies Record<StoredUploadState, UploadState>;

export function publishedUploadState<const State extends StoredUploadState>(
  state: State,
): (typeof PUBLISHED_UPLOAD_STATES)[State] {
  return PUBLISHED_UPLOAD_STATES[state];
}

export const UploadEndReasonSchema = z.enum(['failed', 'expired', 'abandoned', 'discarded']);
export type UploadEndReason = z.infer<typeof UploadEndReasonSchema>;

export const BRAIN_BUSY_REASONS = ['request_limit', 'overloaded'] as const;

export const UPLOAD_DISCARD_CAUSES = [
  'uploader_discard',
  'member_delete',
  'folder_delete',
  'upload_refused',
  'replace_target_gone',
  'folder_sync_release',
  'skill_scope_lost',
] as const;

export const UploadDiscardCauseSchema = z.enum(UPLOAD_DISCARD_CAUSES);
export type UploadDiscardCause = z.infer<typeof UploadDiscardCauseSchema>;

export const UPLOAD_NAME_REASONS = [
  'reserved_path',
  'secret_path',
  'ignored_path',
  'invalid_name',
  'case_clash',
  'name_taken',
  'collision_exhausted',
  'reserved_device_name',
  'trailing_space',
] as const;
export const UPLOAD_NAME_REASON_DESCRIPTION =
  'Why the name was refused: `reserved_path` (e.g. `.git`), `secret_path` (e.g. `.env`), `ignored_path`, `invalid_name`, `case_clash` (see `clashesWith`), `name_taken`, `collision_exhausted`, or (local only) `reserved_device_name` and `trailing_space`. For unknown values, choose another name or folder.';
export type PublishedNameReason = (typeof UPLOAD_NAME_REASONS)[number];

const INTERNAL_NAME_REASONS = [
  'reserved-path',
  'secret-path',
  'ignored-path',
  'invalid-name',
  'case-clash',
  'name-taken',
  'collision-exhausted',
  'reserved-name',
  'trailing-space',
  'too-large',
] as const;
export type InternalNameReason = (typeof INTERNAL_NAME_REASONS)[number];

const PUBLISHED_NAME_REASONS = {
  'reserved-path': 'reserved_path',
  'secret-path': 'secret_path',
  'ignored-path': 'ignored_path',
  'invalid-name': 'invalid_name',
  'case-clash': 'case_clash',
  'name-taken': 'name_taken',
  'collision-exhausted': 'collision_exhausted',
  'reserved-name': 'reserved_device_name',
  'trailing-space': 'trailing_space',
  'too-large': undefined,
} as const satisfies Record<InternalNameReason, PublishedNameReason | undefined>;

const NAME_REASONS_READ: ReadonlyMap<PublishedNameReason, InternalNameReason> = new Map(
  INTERNAL_NAME_REASONS.flatMap((internal) => {
    const published = PUBLISHED_NAME_REASONS[internal];
    return published === undefined ? [] : [[published, internal] as const];
  }),
);

export function publishedNameReason<const Reason extends InternalNameReason>(
  reason: Reason,
): (typeof PUBLISHED_NAME_REASONS)[Reason] {
  return PUBLISHED_NAME_REASONS[reason];
}

export function internalNameReason(published: unknown): InternalNameReason | undefined {
  const known = UPLOAD_NAME_REASONS.find((reason) => reason === published);
  return known === undefined ? undefined : NAME_REASONS_READ.get(known);
}

export function withPublishedNameReason<
  Refusal extends { readonly nameReason?: InternalNameReason },
>(refusal: Refusal): Omit<Refusal, 'nameReason'> & { readonly nameReason?: PublishedNameReason } {
  const { nameReason, ...rest } = refusal;
  const published = nameReason === undefined ? undefined : publishedNameReason(nameReason);
  return published === undefined ? rest : { ...rest, nameReason: published };
}

export const UploadChannelSchema = z.enum([
  'web',
  'upload_page',
  'desktop_renderer',
  'desktop_daemon',
  'desktop_staging',
  'cli',
  'local_path',
  'mcp_inline',
  'agent_shell',
  'api',
]);
export type UploadChannel = z.infer<typeof UploadChannelSchema>;

export const UploadPlacementSchema = z.enum(['configured_attachments', 'parent_dir']);
export type UploadPlacement = z.infer<typeof UploadPlacementSchema>;

export const UploadIntakeSchema = z.enum(['clipboard_paste', 'folder_sync']);
export type UploadIntake = z.infer<typeof UploadIntakeSchema>;

export function hashedUploadCreate<
  const Request extends {
    readonly channel?: UploadChannel;
    readonly intake?: UploadIntake;
    readonly placement?: UploadPlacement;
  },
>(request: Request) {
  return {
    ...request,
    ...(request.channel === undefined ? {} : { channel: hyphenated(request.channel) }),
    ...(request.intake === undefined ? {} : { intake: hyphenated(request.intake) }),
    ...(request.placement === undefined ? {} : { placement: hyphenated(request.placement) }),
  };
}

export function storedUploadChannel(channel: UploadChannel): Hyphenated<UploadChannel> {
  return hyphenated(channel);
}

export function hashedPlacement(placement: UploadPlacement): Hyphenated<UploadPlacement> {
  return hyphenated(placement);
}

export function knownUploadChannel(channel: string): UploadChannel | undefined {
  return readSnakeCaseEnumValue(UploadChannelSchema.options, channel);
}

export const UPLOAD_LISTING_STATES = ['uploading', 'incomplete'] as const;
export const UploadListingStateSchema = UploadStateSchema.extract(UPLOAD_LISTING_STATES);
export type UploadListingState = z.infer<typeof UploadListingStateSchema>;

const STORED_UPLOAD_LISTING_STATES = ['uploading', 'unfinished'] as const;
export const StoredUploadListingStateSchema = StoredUploadStateSchema.extract(
  STORED_UPLOAD_LISTING_STATES,
);
export type StoredUploadListingState = z.infer<typeof StoredUploadListingStateSchema>;

export function listedUploadState(state: string): UploadListingState;
export function listedUploadState(state: string | undefined): UploadListingState | undefined;
export function listedUploadState(state: string | undefined): UploadListingState | undefined {
  if (state === undefined) return undefined;
  const stored = STORED_UPLOAD_LISTING_STATES.find((known) => known === state);
  if (stored !== undefined) return publishedUploadState(stored);
  return UPLOAD_LISTING_STATES.find((known) => known === state) ?? 'uploading';
}

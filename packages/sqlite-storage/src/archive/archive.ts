export type ArchiveMetadata = Readonly<Record<string, string>>;

export interface ArchiveRange {
  readonly offset: number;
  readonly length: number;
}

export interface ArchiveUnavailable {
  readonly ok: false;
  readonly reason: 'unavailable';
}

export interface ArchiveObjectHead {
  readonly size: number;
  readonly metadata: ArchiveMetadata;
  readonly sha256: string | null;
}

export interface ArchivePutOptions {
  readonly sha256?: string;
}

export type ArchivePutResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'already-exists' | 'lock-refused' | 'checksum-mismatch';
    }
  | ArchiveUnavailable;

export type ArchiveHeadResult =
  | ({ readonly ok: true } & ArchiveObjectHead)
  | { readonly ok: false; readonly reason: 'not-found' }
  | ArchiveUnavailable;

export type ArchiveGetResult =
  | ({ readonly ok: true; readonly bytes: Uint8Array } & ArchiveObjectHead)
  | { readonly ok: false; readonly reason: 'not-found' }
  | ArchiveUnavailable;

export type ArchiveDeletePrefixResult =
  | { readonly ok: true; readonly deleted: number; readonly more: boolean }
  | ArchiveUnavailable;

export interface ArchiveStore {
  readonly state: 'on';
  put(
    key: string,
    bytes: Uint8Array,
    metadata: ArchiveMetadata,
    options?: ArchivePutOptions,
  ): Promise<ArchivePutResult>;
  head(key: string): Promise<ArchiveHeadResult>;
  get(key: string, range?: ArchiveRange): Promise<ArchiveGetResult>;
}

export interface ArchivePrefixDelete {
  deletePrefix(prefix: string, limit: number, delimiter?: '/'): Promise<ArchiveDeletePrefixResult>;
}

export interface ArchiveOff {
  readonly state: 'off';
}

export type Archive = ArchiveOff | ArchiveStore;

export const NULL_ARCHIVE: ArchiveOff = Object.freeze({ state: 'off' });

export const ARCHIVE_UNAVAILABLE: ArchiveUnavailable = Object.freeze({
  ok: false,
  reason: 'unavailable',
});

export function ownedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', ownedBytes(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export type ShellListLoad<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'retrying' }
  | { readonly kind: 'ready'; readonly data: T; readonly refreshing: boolean };

export interface ShellListRead<T> {
  readonly data: T | undefined;
  readonly status: 'pending' | 'error' | 'success';
  readonly errorUpdatedAt: number;
  readonly isFetching: boolean;
}

export function deriveShellListLoad<T>(read: ShellListRead<T>): ShellListLoad<T> {
  if (read.data !== undefined)
    return { kind: 'ready', data: read.data, refreshing: read.isFetching };
  if (read.status === 'error') return { kind: 'failed' };
  if (read.errorUpdatedAt > 0) return { kind: 'retrying' };
  return { kind: 'loading' };
}

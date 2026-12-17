export const REFUSAL_ERRNO = {
  'outside-brain': 'EACCES',
  'reserved-path': 'EACCES',
  'secret-path': 'EACCES',
  'ignored-path': 'EINVAL',
  'invalid-name': 'EINVAL',
  'binary-unsupported': 'EINVAL',
  'invalid-markdown-content': 'EINVAL',
  'symlink-unsupported': 'ENOTSUP',
  'symlink-loop': 'ELOOP',
  'symlink-kind-mismatch': 'EINVAL',
  'document-too-large': 'EFBIG',
  'staged-too-large': 'EFBIG',
  'too-many-files': 'E2BIG',
  'name-collision': 'EEXIST',
  'same-file': 'EINVAL',
  'read-failed': 'EIO',
  'base-unavailable': 'EAGAIN',
  'base-unreadable': 'ESTALE',
  'output-too-large': 'EFBIG',
  'exec-budget-exceeded': 'EDQUOT',
  'asset-rename-too-many-references': 'E2BIG',
  'document-in-conflict': 'EBUSY',
  'links-not-ready': 'EAGAIN',
  'asset-uploading': 'EBUSY',
  'case-clash': 'EEXIST',
  'page-extension': 'EINVAL',
  'brain-changed': 'ESTALE',
  'document-busy': 'EAGAIN',
  'cwd-not-found': 'ENOENT',
  'overwrite-unread': 'ESTALE',
  'storage-quota-exceeded': 'EDQUOT',
} as const satisfies Record<string, `E${string}`>;

export type RefusalCode = keyof typeof REFUSAL_ERRNO;

const RETRYABLE_REFUSALS: ReadonlySet<RefusalCode> = new Set([
  'read-failed',
  'base-unavailable',
  'asset-uploading',
  'links-not-ready',
  'brain-changed',
  'document-busy',
]);

export const EXEC_REFUSAL_CODES: readonly {
  readonly code: RefusalCode;
  readonly retryable: boolean;
}[] = (Object.keys(REFUSAL_ERRNO) as RefusalCode[]).map((code) => ({
  code,
  retryable: RETRYABLE_REFUSALS.has(code),
}));

export function isRetryableRefusal(code: RefusalCode): boolean {
  return RETRYABLE_REFUSALS.has(code);
}

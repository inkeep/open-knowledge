const CONTENT_SCOPE_REFUSALS: ReadonlySet<string> = new Set([
  'NestedProjectScopeError',
  'ContentScopeAdmissionError',
]);

const LINK_ESCAPES: ReadonlySet<string> = new Set([
  'SymlinkEscapeError',
  'SymlinkLoopError',
  'PrivateStateSymlinkError',
]);

export const SYMLINK_ESCAPE_REFUSAL =
  'Path resolves outside the content directory or contains a symlink cycle.';

export function isContentScopeRefusal(error: unknown): error is Error {
  return error instanceof Error && CONTENT_SCOPE_REFUSALS.has(error.name);
}

export function isLinkEscape(error: unknown): error is Error {
  return error instanceof Error && LINK_ESCAPES.has(error.name);
}

export function isLinkLoop(error: unknown): error is Error {
  return error instanceof Error && error.name === 'SymlinkLoopError';
}

export function nestedBrainPathOf(error: Error): string | undefined {
  if (error.name !== 'NestedProjectScopeError' || !('contentPath' in error)) return undefined;
  return typeof error.contentPath === 'string' ? error.contentPath : undefined;
}

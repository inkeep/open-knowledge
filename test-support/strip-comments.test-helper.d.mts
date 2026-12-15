export function stripComments(source: string, options?: { readonly path?: string }): string;

export const COMMENT_STATES: readonly ['as authored', 'comments stripped', 'comment injected'];

export function commentStates(
  source: string,
  options?: { readonly path?: string; readonly anchorTokens?: readonly string[] },
): readonly (readonly [string, string])[];

export const NEW_DOC_HASH = '#new-doc';

interface StoredNewDocumentIntent {
  readonly brainHref: string;
  readonly fileName: string | undefined;
}

export interface NewDocumentIntent {
  readonly fileName: string | undefined;
}

// precedent #project-scope-as-one-unit app-wide: a new file asked for on Home or in New brain, kept through the switch into that brain and taken once there.
let pending: StoredNewDocumentIntent | null = null;

export function newDocumentHref(brainHref: string): string {
  return `${brainHref}${NEW_DOC_HASH}`;
}

export function rememberNewDocumentIntent(brainHref: string, fileName?: string): void {
  pending = { brainHref, fileName };
}

export function takeNewDocumentIntent(pathname: string): NewDocumentIntent | null {
  const intended = pending;
  pending = null;
  return intended?.brainHref === pathname ? { fileName: intended.fileName } : null;
}

export function forgetNewDocumentIntent(brainHref: string): void {
  if (pending?.brainHref === brainHref) pending = null;
}

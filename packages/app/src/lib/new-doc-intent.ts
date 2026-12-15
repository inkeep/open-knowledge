export const NEW_DOC_HASH = '#new-doc';

const NEW_DOC_INTENT_KEY = 'ok-new-doc-intent';

export function newDocumentHref(brainHref: string): string {
  return `${brainHref}${NEW_DOC_HASH}`;
}

export function rememberNewDocumentIntent(brainHref: string): void {
  try {
    window.sessionStorage.setItem(NEW_DOC_INTENT_KEY, brainHref);
  } catch {}
}

export function takeNewDocumentIntent(pathname: string): boolean {
  try {
    const intended = window.sessionStorage.getItem(NEW_DOC_INTENT_KEY);
    window.sessionStorage.removeItem(NEW_DOC_INTENT_KEY);
    return intended === pathname;
  } catch {
    return false;
  }
}

export function forgetNewDocumentIntent(brainHref: string): void {
  try {
    if (window.sessionStorage.getItem(NEW_DOC_INTENT_KEY) === brainHref)
      window.sessionStorage.removeItem(NEW_DOC_INTENT_KEY);
  } catch {}
}
